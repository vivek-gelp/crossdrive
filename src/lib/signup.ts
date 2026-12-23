import { createHmac } from "node:crypto";
import { baseUrl, encKey, env, jwtEnv } from "./config";
import { decryptJson, encryptJson } from "./crypto";
import { issueUnsubToken, verifyUnsubToken } from "./jwt";
import { publicSiteOrigin } from "./public-site";
import { normalizeUtm } from "./stats";
import { getStore, type TextStore } from "./store";

/**
 * Opt-in "launch news" e-mail sign-up (docs/signup.md). Off unless CROSSDRIVE_SIGNUP=on, so a self-hosted instance
 * never shows the form or collects anything by default. One encrypted row per address under `signup/<hmac(email)>`;
 * an unsubscribe drops the address and keeps the row as a suppression record. Addresses are never logged or audited.
 */

export const CONSENT_VERSION = "2026-12-20";
export const CONSENT_TEXT = "Email me Crossdrive release news and occasional product updates. Unsubscribe any time.";

/**
 * The consent wording shown next to the box and stored with each row. When the operator has named themselves
 * (CROSSDRIVE_OPERATOR), the box also covers invitations to try their other tools, so an operator who builds more than
 * Crossdrive can invite the people on this list to try those, with consent that names it. Without a name the wording
 * stays Crossdrive-only, because "other tools" from an unnamed sender would not be informed consent.
 */
export function consentText(): string {
  const name = env("OPERATOR")?.trim();
  if (!name) return CONSENT_TEXT;
  return `Email me Crossdrive release news and occasional product updates, including invitations to try other tools from ${name}. Unsubscribe any time.`;
}
export const ROW_PREFIX = "signup/";
const RATE_PREFIX = "signup-rate/";
const CAP_PREFIX = "signup-cap/";
export const IP_LIMIT_PER_HOUR = 5;
export const DAILY_CAP = 500;
export const MAX_EMAIL = 254;
const EMAIL_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}$/;

export type SignupOutcome = "ok" | "invalid" | "limited" | "unavailable";
export const SIGNUP_MESSAGES: Record<SignupOutcome, { tone: "ok" | "err"; text: string }> = {
  ok: { tone: "ok", text: "Thanks. If the address is new, it is on the list. Every message has an unsubscribe link." },
  invalid: { tone: "err", text: "Enter a valid email address and tick the box to agree, then try again." },
  limited: { tone: "err", text: "Too many sign-ups right now. Try again in an hour." },
  unavailable: { tone: "err", text: "Sign-up is unavailable on this instance right now." },
};

export interface SignupRow {
  /** Absent once unsubscribed: the row is then only a suppression record. */
  email?: string;
  consentText: string;
  consentVersion: string;
  source?: string;
  createdAt: string;
  consentedAt: string;
  unsubscribedAt?: string;
}

export function signupEnabled(): boolean {
  return env("SIGNUP")?.trim().toLowerCase() === "on";
}

/** The in-memory store loses everything on restart, so it must never hold consent records. */
export function signupStoreReady(store: TextStore = getStore()): boolean {
  return store.kind !== "memory";
}

/** Trimmed, lower-cased address, or null when it is not a plain, conservative e-mail address. */
export function normalizeEmail(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || /[\r\n]/.test(raw)) return null;
  const e = raw.trim().toLowerCase();
  if (e.length === 0 || e.length > MAX_EMAIL || !EMAIL_RE.test(e) || e.includes("..")) return null;
  return e;
}

function hmac(domain: string, value: string): string {
  return createHmac("sha256", Buffer.from(encKey(), "base64")).update(`${domain}:${value}`).digest("base64url");
}

export const emailHash = (email: string) => hmac("signup-email", email);
export const ipHash = (ip: string) => hmac("signup-ip", ip);

const rowPath = (hash: string) => `${ROW_PREFIX}${hash}`;

async function readRow(store: TextStore, hash: string): Promise<SignupRow | null> {
  const text = await store.read(rowPath(hash));
  return text ? decryptJson<SignupRow>(text, encKey()) : null;
}

async function writeRow(store: TextStore, hash: string, row: SignupRow): Promise<void> {
  await store.write(rowPath(hash), encryptJson(row, encKey()));
}

async function readCount(store: TextStore, path: string): Promise<{ window?: string; n: number }> {
  const text = await store.read(path);
  if (!text) return { n: 0 };
  try {
    const v = JSON.parse(text) as { window?: unknown; n?: unknown };
    return { window: typeof v.window === "string" ? v.window : undefined, n: typeof v.n === "number" ? v.n : 0 };
  } catch {
    return { n: 0 };
  }
}

/** Counts this attempt against the client's hourly limit; false when the limit is already used up. */
async function takeIpSlot(store: TextStore, ip: string, now: Date): Promise<boolean> {
  const path = `${RATE_PREFIX}${ipHash(ip)}`;
  const hour = now.toISOString().slice(0, 13);
  const cur = await readCount(store, path);
  const n = cur.window === hour ? cur.n : 0;
  if (n >= IP_LIMIT_PER_HOUR) return false;
  await store.write(path, JSON.stringify({ window: hour, n: n + 1 }));
  return true;
}

async function takeDailySlot(store: TextStore, now: Date): Promise<boolean> {
  const path = `${CAP_PREFIX}${now.toISOString().slice(0, 10)}`;
  const cur = await readCount(store, path);
  if (cur.n >= DAILY_CAP) return false;
  await store.write(path, JSON.stringify({ n: cur.n + 1 }));
  return true;
}

/** First address in X-Forwarded-For (set by Vercel), else X-Real-IP. Only its HMAC is stored. */
export function clientAddress(h: Headers): string {
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip")?.trim() || "unknown";
}

/** The origins whose pages show the form: the base URL and, when set, the public site (CROSSDRIVE_PUBLIC_SITE). */
function formOrigins(): string[] {
  const out: string[] = [];
  try {
    out.push(new URL(baseUrl()).origin);
  } catch {
    /* an unparsable base URL accepts nothing */
  }
  const site = publicSiteOrigin();
  if (site) out.push(site);
  return out;
}

/** The allowed origin a form post came from, else null. A missing or opaque Origin, or a cross-site fetch, is null. */
export function formOrigin(h: Headers): string | null {
  if ((h.get("sec-fetch-site") ?? "").toLowerCase() === "cross-site") return null;
  const origin = h.get("origin");
  if (!origin) return null;
  let o: string;
  try {
    o = new URL(origin).origin;
  } catch {
    return null;
  }
  return formOrigins().includes(o) ? o : null;
}

/** Only this deployment's own origins (base URL, public site) may post the form. */
export function sameOrigin(h: Headers): boolean {
  return formOrigin(h) !== null;
}

/**
 * Handles one form submission after the route's on/origin checks. The answer is the same whether the address is new,
 * already on the list or unsubscribed (no enumeration). A filled honeypot pretends success and stores nothing.
 */
export async function submitSignup(form: URLSearchParams, h: Headers, opts: { now?: Date; store?: TextStore } = {}): Promise<SignupOutcome> {
  const store = opts.store ?? getStore();
  const now = opts.now ?? new Date();
  if (!signupStoreReady(store)) return "unavailable";
  if ((form.get("website") ?? "").trim() !== "") return "ok";
  if (!(await takeIpSlot(store, clientAddress(h), now))) return "limited";
  const email = normalizeEmail(form.get("email"));
  if (!email || form.get("consent") !== "yes") return "invalid";
  const hash = emailHash(email);
  const existing = await readRow(store, hash);
  if (existing && !existing.unsubscribedAt) return "ok";
  if (!(await takeDailySlot(store, now))) return "limited";
  const at = now.toISOString();
  const source = normalizeUtm(form.get("source")) ?? undefined;
  await writeRow(store, hash, {
    email,
    consentText: consentText(),
    consentVersion: CONSENT_VERSION,
    ...(source ? { source } : existing?.source ? { source: existing.source } : {}),
    createdAt: existing?.createdAt ?? at,
    consentedAt: at,
  });
  return "ok";
}

export type UnsubOutcome = "done" | "invalid";

/** Validates an unsubscribe link without changing anything (the GET confirm page). */
export async function unsubTokenValid(token: string | null): Promise<boolean> {
  if (!token) return false;
  try {
    await verifyUnsubToken(jwtEnv(), token);
    return true;
  } catch {
    return false;
  }
}

/** Marks the row unsubscribed and drops the address; idempotent, and "done" also when no row exists. */
export async function unsubscribe(token: string | null, opts: { now?: Date; store?: TextStore } = {}): Promise<UnsubOutcome> {
  if (!token) return "invalid";
  let hash: string;
  try {
    hash = (await verifyUnsubToken(jwtEnv(), token)).sub;
  } catch {
    return "invalid";
  }
  const store = opts.store ?? getStore();
  const row = await readRow(store, hash);
  if (!row || row.unsubscribedAt) return "done";
  const rest: SignupRow = { ...row };
  delete rest.email;
  await writeRow(store, hash, { ...rest, unsubscribedAt: (opts.now ?? new Date()).toISOString() });
  return "done";
}

export function unsubscribeUrl(token: string): string {
  return `${baseUrl()}/unsubscribe?t=${encodeURIComponent(token)}`;
}

export interface SignupEntry {
  hash: string;
  row: SignupRow;
}

export async function listSignups(store: TextStore = getStore()): Promise<SignupEntry[]> {
  const out: SignupEntry[] = [];
  for (const path of await store.listPaths(ROW_PREFIX)) {
    const hash = path.slice(ROW_PREFIX.length);
    const row = await readRow(store, hash);
    if (row) out.push({ hash, row });
  }
  return out;
}

export interface SignupCounts {
  active: number;
  unsubscribed: number;
  last7Days: number;
}

export function countSignups(entries: SignupEntry[], now: Date = new Date()): SignupCounts {
  const since = now.getTime() - 7 * 24 * 3600 * 1000;
  let active = 0;
  let unsubscribed = 0;
  let last7Days = 0;
  for (const { row } of entries) {
    if (row.unsubscribedAt) unsubscribed++;
    else {
      active++;
      if (Date.parse(row.consentedAt) >= since) last7Days++;
    }
  }
  return { active, unsubscribed, last7Days };
}

/** One CSV cell; a leading = + - @ (or tab/CR) gets a quote so spreadsheets never run it as a formula. */
export function csvCell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Active subscribers only, with each one's unsubscribe link (the `unsubscribeUrl` column for mail_merge). */
export async function exportCsv(store: TextStore = getStore()): Promise<string> {
  const lines = ["email,createdAt,source,unsubscribeUrl,consentVersion"];
  const active = (await listSignups(store)).filter((e) => e.row.email && !e.row.unsubscribedAt);
  active.sort((a, b) => a.row.createdAt.localeCompare(b.row.createdAt));
  for (const { hash, row } of active) {
    const url = unsubscribeUrl(await issueUnsubToken(jwtEnv(), hash));
    lines.push([row.email ?? "", row.createdAt, row.source ?? "", url, row.consentVersion].map(csvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}
