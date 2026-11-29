import { createHmac, hkdfSync, randomBytes } from "node:crypto";

/**
 * First-party visit counter for the public pages: pure parts (what counts, normalisation, the daily-rotating visitor
 * register, HyperLogLog, the event path format, the deterministic fold and week maths). Store access lives in
 * stats-store.ts, the request side in stats-record.ts. See docs/stats.md.
 */

/** The only paths that are counted. `middleware.ts` matches exactly these. */
export const PUBLIC_PAGES = { "/": "home", "/setup": "setup", "/privacy": "privacy", "/terms": "terms" } as const;
export type PublicPath = keyof typeof PUBLIC_PAGES;
const PAGE_PATH: Record<string, PublicPath> = Object.fromEntries(Object.entries(PUBLIC_PAGES).map(([p, k]) => [k, p as PublicPath]));

/** The page key for a request path, or null when the path is not a counted public page. */
export function pageKey(pathname: string): string | null {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return Object.hasOwn(PUBLIC_PAGES, p) ? PUBLIC_PAGES[p as PublicPath] : null;
}

export function pagePath(key: string): string {
  return PAGE_PATH[key] ?? key;
}

// ---- who is not counted ---------------------------------------------------------------------------------------------

const BOT_RE =
  /bot\b|bot\/|crawl|spider|slurp|scrape|preview|fetcher|facebookexternalhit|meta-externalagent|embedly|quora link|whatsapp|telegram|discord|slack|skype|vkshare|pinterest|bitly|tumblr|flipboard|nuzzel|outbrain|mastodon|bluesky|headless|phantom|puppeteer|playwright|selenium|lighthouse|pagespeed|gtmetrix|chrome-lighthouse|curl|wget|httpie|python|aiohttp|httpx|go-http-client|axios|node-fetch|undici|java\/|okhttp|libwww|perl|ruby|php|scrapy|feed|rss|monitor|uptime|pingdom|statuscake|checkly|datadog|newrelic|vercel|cloudflare|validator|archive\.org|ia_archiver|semrush|ahrefs|mj12|dotbot|petal|yandex|baidu|bytespider|gptbot|chatgpt|oai-searchbot|claude|anthropic|perplexity|cohere|ccbot|google-extended|googleother|apis-google|mediapartners|adsbot|feedburner|zgrab|masscan|nmap|nikto|censys|expanse|leakix/i;

/** Obvious bots, link-preview fetchers, scripts and monitors. Real browsers all send a `Mozilla/` token. */
export function isBot(ua: string | null | undefined): boolean {
  if (!ua || ua.length < 20 || !ua.startsWith("Mozilla/")) return true;
  return BOT_RE.test(ua);
}

/** Speculative loads: browser prefetch/prerender and Next.js router prefetches. */
export function isPrefetch(h: Headers): boolean {
  const purpose = `${h.get("sec-purpose") ?? ""} ${h.get("purpose") ?? ""} ${h.get("x-purpose") ?? ""} ${h.get("x-moz") ?? ""}`.toLowerCase();
  if (/prefetch|prerender|preview/.test(purpose)) return true;
  return h.has("next-router-prefetch") || h.has("x-middleware-prefetch");
}

/** DNT: 1 or Sec-GPC: 1. Such views are counted as anonymous views, never in unique visitors. */
export function optedOut(h: Headers): boolean {
  return h.get("dnt") === "1" || h.get("sec-gpc") === "1";
}

// ---- referrer and campaign ------------------------------------------------------------------------------------------

export const DIRECT = "direct";
export const OTHER = "other";
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}\.)*[a-z0-9-]{1,63}$/;
const MAX_HOST = 64;

function bareHost(host: string): string {
  return host.toLowerCase().replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "");
}

/**
 * The traffic source of a view: the referrer's host (no path, query or port; `www.` dropped), "direct" when there is
 * no referrer, "other" for anything that is not a plain http(s) host, and null for same-site navigation (not a source).
 */
export function normalizeReferrer(referrer: string | null | undefined, ownHosts: string[]): string | null {
  if (!referrer) return DIRECT;
  let u: URL;
  try {
    u = new URL(referrer);
  } catch {
    return OTHER;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return OTHER;
  const host = bareHost(u.hostname);
  if (ownHosts.some((h) => bareHost(h) === host)) return null;
  if (host.length > MAX_HOST || !HOST_RE.test(host)) return OTHER;
  return host;
}

export const MAX_UTM = 40;

/** utm_* value: lower case, spaces to `-`, only [a-z0-9._-], at most 40 characters; null when nothing is left. */
export function normalizeUtm(v: string | null | undefined): string | null {
  if (!v) return null;
  const s = v
    .trim()
    .toLowerCase()
    .replace(/[\s+]+/g, "-")
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, MAX_UTM);
  return s && /[a-z0-9]/.test(s) ? s : null;
}

// ---- daily-rotating visitor register (HyperLogLog) ------------------------------------------------------------------

/** HyperLogLog precision: 2^10 registers, about 3% standard error, 1 KiB per counter as text. */
export const HLL_P = 10;
export const HLL_M = 1 << HLL_P;
const HLL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const MAX_RANK = 64 - HLL_P + 1;

/** Salt for one UTC day, derived from the server secret with HKDF. Never stored; it changes every day. */
export function daySalt(secret: string, day: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, `crossdrive-stats-${day}`, "visitor-salt-v1", 32));
}

/**
 * The visitor's HyperLogLog token for that day: register index and rank from HMAC(daySalt, ip + UA). Only these 16
 * bits are kept, never the IP, the UA or the hash; the same visitor gets a different token the next day.
 */
export function visitorToken(secret: string, day: string, ip: string, ua: string): { idx: number; rank: number } {
  const h = createHmac("sha256", daySalt(secret, day)).update(`${ip}\n${ua}`).digest();
  const w = h.readBigUInt64BE(0);
  const idx = Number(w >> BigInt(64 - HLL_P));
  const rest = (w << BigInt(HLL_P)) & 0xffffffffffffffffn;
  let rank = 1;
  for (let bit = 63n; bit >= 0n && rank < MAX_RANK && ((rest >> bit) & 1n) === 0n; bit--) rank++;
  return { idx, rank };
}

export function encodeToken(t: { idx: number; rank: number }): string {
  return (t.idx * 64 + t.rank).toString(36);
}

export function decodeToken(s: string): { idx: number; rank: number } | null {
  if (!/^[0-9a-z]{1,4}$/.test(s)) return null;
  const n = parseInt(s, 36);
  const idx = Math.floor(n / 64);
  const rank = n % 64;
  return idx < HLL_M && rank >= 1 && rank <= MAX_RANK ? { idx, rank } : null;
}

export type Registers = Uint8Array;

export function emptyRegisters(): Registers {
  return new Uint8Array(HLL_M);
}

export function addToken(r: Registers, t: { idx: number; rank: number }): void {
  if (t.rank > r[t.idx]!) r[t.idx] = t.rank;
}

export function encodeRegisters(r: Registers): string {
  let s = "";
  for (const v of r) s += HLL_ALPHABET[v] ?? "A";
  return s;
}

export function decodeRegisters(s: string | undefined): Registers {
  const r = emptyRegisters();
  if (!s || s.length !== HLL_M) return r;
  for (let i = 0; i < HLL_M; i++) r[i] = Math.max(0, HLL_ALPHABET.indexOf(s[i]!));
  return r;
}

/** HyperLogLog estimate with linear counting for small numbers (exact-ish below a few hundred). */
export function estimate(r: Registers): number {
  let sum = 0;
  let zeros = 0;
  for (const v of r) {
    sum += 2 ** -v;
    if (v === 0) zeros++;
  }
  const alpha = 0.7213 / (1 + 1.079 / HLL_M);
  const raw = (alpha * HLL_M * HLL_M) / sum;
  if (raw <= 2.5 * HLL_M && zeros > 0) return Math.round(HLL_M * Math.log(HLL_M / zeros));
  return Math.round(raw);
}

// ---- events ---------------------------------------------------------------------------------------------------------

/**
 * One counted view. Everything sits in the store path (`stats/events/<day>/<id>~<page>~<u>~<ref>~<src>~<med>~<camp>`),
 * so compaction folds a day from one listing without reading any file. `ref` "" means same-site navigation; `u` ""
 * means not in uniques (DNT/GPC, or no address).
 */
export interface StatsEvent {
  id: string;
  page: string;
  u: string;
  ref: string;
  src: string;
  med: string;
  camp: string;
}

export const EVENTS_PREFIX = "stats/events/";
export const DAYS_PREFIX = "stats/days/";
export const ERRORS_PREFIX = "stats/errors/";

const ID_RE = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;
const TOKEN_RE = /^[a-z0-9._-]{0,64}$/;

export function newEventId(at: Date): string {
  return `${at.toISOString().replace(/[-:.]/g, "")}-${randomBytes(4).toString("hex")}`;
}

export function eventPath(day: string, e: StatsEvent): string {
  return `${EVENTS_PREFIX}${day}/${[e.id, e.page, e.u, e.ref, e.src, e.med, e.camp].join("~")}`;
}

export function parseEventPath(path: string): { day: string; event: StatsEvent } | null {
  const m = /^stats\/events\/(\d{4}-\d{2}-\d{2})\/([^/]+)$/.exec(path);
  if (!m) return null;
  const parts = m[2]!.split("~");
  if (parts.length !== 7) return null;
  const [id, page, u, ref, src, med, camp] = parts as [string, string, string, string, string, string, string];
  if (!ID_RE.test(id) || !/^[a-z]{1,16}$/.test(page) || !parts.slice(2).every((p) => TOKEN_RE.test(p))) return null;
  return { day: m[1]!, event: { id, page, u, ref, src, med, camp } };
}

// ---- day aggregate --------------------------------------------------------------------------------------------------

/** Caps on what one day keeps; anything beyond is counted under "other". */
export const CAPS = { pages: 16, referrers: 100, sources: 50, mediums: 30, campaigns: 50 } as const;

export interface PageAgg {
  views: number;
  uniques: number;
  hll: string;
}

export interface DayAgg {
  v: 1;
  day: string;
  events: number;
  views: number;
  uniques: number;
  /** Views not in uniques (DNT / Sec-GPC, or no client address). */
  anonymous: number;
  hll: string;
  pages: Record<string, PageAgg>;
  referrers: Record<string, number>;
  sources: Record<string, number>;
  mediums: Record<string, number>;
  campaigns: Record<string, number>;
}

/** `key` if the map already has it or still has room under `cap`, else "other". */
function capped(map: Record<string, unknown>, key: string, cap: number): string {
  if (key === OTHER || Object.hasOwn(map, key)) return key;
  return Object.keys(map).filter((k) => k !== OTHER).length < cap ? key : OTHER;
}

function bump(map: Record<string, number>, key: string, cap: number): void {
  const k = capped(map, key, cap);
  map[k] = (map[k] ?? 0) + 1;
}

/** Folds events in id order, so the same set always gives the same aggregate (caps included). */
export function foldDay(day: string, events: StatsEvent[]): DayAgg {
  const sorted = [...events].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const total = emptyRegisters();
  const pageRegs = new Map<string, Registers>();
  const pageViews: Record<string, number> = {};
  const agg: DayAgg = { v: 1, day, events: sorted.length, views: 0, uniques: 0, anonymous: 0, hll: "", pages: {}, referrers: {}, sources: {}, mediums: {}, campaigns: {} };
  for (const e of sorted) {
    agg.views++;
    const page = capped(pageViews, e.page, CAPS.pages);
    pageViews[page] = (pageViews[page] ?? 0) + 1;
    const t = e.u ? decodeToken(e.u) : null;
    if (t) {
      addToken(total, t);
      const r = pageRegs.get(page) ?? pageRegs.set(page, emptyRegisters()).get(page)!;
      addToken(r, t);
    } else agg.anonymous++;
    if (e.ref) bump(agg.referrers, e.ref, CAPS.referrers);
    if (e.src) bump(agg.sources, e.src, CAPS.sources);
    if (e.med) bump(agg.mediums, e.med, CAPS.mediums);
    if (e.camp) bump(agg.campaigns, e.camp, CAPS.campaigns);
  }
  for (const [key, views] of Object.entries(pageViews)) {
    const r = pageRegs.get(key) ?? emptyRegisters();
    agg.pages[key] = { views, uniques: estimate(r), hll: encodeRegisters(r) };
  }
  agg.hll = encodeRegisters(total);
  agg.uniques = estimate(total);
  return agg;
}

// ---- dates and ISO weeks (UTC) --------------------------------------------------------------------------------------

export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return utcDay(d);
}

/** Monday of the ISO week holding `day`. */
export function weekStart(day: string): string {
  const dow = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(day, -dow);
}

/** ISO 8601 week label, e.g. 2026-W53 for 2027-01-01. */
export function isoWeek(day: string): string {
  const thursday = addDays(weekStart(day), 3);
  const year = thursday.slice(0, 4);
  const jan1 = new Date(`${year}-01-01T00:00:00Z`).getTime();
  const n = Math.floor((new Date(`${thursday}T00:00:00Z`).getTime() - jan1) / 86_400_000 / 7) + 1;
  return `${year}-W${String(n).padStart(2, "0")}`;
}

/** Days from `from` to `to` inclusive. */
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---- report ---------------------------------------------------------------------------------------------------------

export const RANGES = [7, 30, 90] as const;
export type Range = (typeof RANGES)[number];
export const WEEKS_SHOWN = 12;
export const SPARK_DAYS = 30;

export function parseRange(v: string | null | undefined): Range {
  const n = Number(v);
  return (RANGES as readonly number[]).includes(n) ? (n as Range) : 30;
}

export interface Counted {
  views: number;
  uniques: number;
}
export interface WeekRow extends Counted {
  week: string;
  start: string;
}
export interface Ranked {
  key: string;
  views: number;
  uniques?: number;
}

export interface StatsData {
  today: string;
  range: Range;
  thisWeek: WeekRow;
  lastWeek: WeekRow;
  /** Percent change this week vs last week; null when last week was zero. */
  change: { views: number | null; uniques: number | null };
  weeks: WeekRow[];
  daily: ({ day: string } & Counted)[];
  totals: Counted & { anonymous: number };
  pages: Ranked[];
  referrers: Ranked[];
  sources: Ranked[];
  mediums: Ranked[];
  campaigns: Ranked[];
}

function pct(now: number, before: number): number | null {
  return before === 0 ? null : Math.round(((now - before) / before) * 100);
}

function ranked(map: Map<string, Ranked>, limit = 20): Ranked[] {
  return [...map.values()].sort((a, b) => b.views - a.views || a.key.localeCompare(b.key)).slice(0, limit);
}

/**
 * Report from day aggregates. Weekly and range "unique visitors" are sums of daily uniques: the salt rotates daily,
 * so the same person on two days cannot be recognised (by design) and counts once per day.
 */
export function buildReport(days: Map<string, DayAgg>, today: string, range: Range): StatsData {
  const get = (d: string): Counted => {
    const a = days.get(d);
    return { views: a?.views ?? 0, uniques: a?.uniques ?? 0 };
  };
  const week = (start: string): WeekRow => {
    const row: WeekRow = { week: isoWeek(start), start, views: 0, uniques: 0 };
    for (const d of dayRange(start, addDays(start, 6))) {
      if (d > today) break;
      const c = get(d);
      row.views += c.views;
      row.uniques += c.uniques;
    }
    return row;
  };
  const thisStart = weekStart(today);
  const weeks = Array.from({ length: WEEKS_SHOWN }, (_, i) => week(addDays(thisStart, -7 * i)));
  const thisWeek = weeks[0]!;
  const lastWeek = weeks[1]!;
  const daily = dayRange(addDays(today, -(SPARK_DAYS - 1)), today).map((day) => ({ day, ...get(day) }));

  const totals = { views: 0, uniques: 0, anonymous: 0 };
  const pages = new Map<string, Ranked>();
  const maps = { referrers: new Map<string, Ranked>(), sources: new Map<string, Ranked>(), mediums: new Map<string, Ranked>(), campaigns: new Map<string, Ranked>() };
  for (const d of dayRange(addDays(today, -(range - 1)), today)) {
    const a = days.get(d);
    if (!a) continue;
    totals.views += a.views;
    totals.uniques += a.uniques;
    totals.anonymous += a.anonymous;
    for (const [k, p] of Object.entries(a.pages)) {
      const key = pagePath(k);
      const r = pages.get(key) ?? pages.set(key, { key, views: 0, uniques: 0 }).get(key)!;
      r.views += p.views;
      r.uniques = (r.uniques ?? 0) + p.uniques;
    }
    for (const name of ["referrers", "sources", "mediums", "campaigns"] as const) {
      for (const [key, n] of Object.entries(a[name])) {
        const r = maps[name].get(key) ?? maps[name].set(key, { key, views: 0 }).get(key)!;
        r.views += n;
      }
    }
  }
  return {
    today,
    range,
    thisWeek,
    lastWeek,
    change: { views: pct(thisWeek.views, lastWeek.views), uniques: pct(thisWeek.uniques, lastWeek.uniques) },
    weeks,
    daily,
    totals,
    pages: ranked(pages),
    referrers: ranked(maps.referrers),
    sources: ranked(maps.sources),
    mediums: ranked(maps.mediums),
    campaigns: ranked(maps.campaigns),
  };
}
