import { getStore, listTopOf, type StoreKind, type TextStore } from "./store";
import { SUPABASE_STORE_GUIDE } from "./storage-info";
import {
  addDays,
  buildReport,
  DAYS_PREFIX,
  ERRORS_PREFIX,
  EVENTS_PREFIX,
  eventPath,
  foldDay,
  newEventId,
  parseEventPath,
  utcDay,
  weekStart,
  WEEKS_SHOWN,
  type DayAgg,
  type Range,
  type StatsData,
  type StatsEvent,
} from "./stats";

/**
 * Store side of the visit counter. Each counted view is one tiny write, `stats/events/<day>/<id>~...` (the per-entry
 * pattern of the audit log, so concurrent views never race on a shared file). Closed days are compacted into
 * `stats/days/<day>.json` with createIfAbsent: every run lists the same final set of a closed day and folds it
 * deterministically, the first create wins, and events are deleted only after the aggregate exists, so overlapping
 * runs can neither double count nor lose events. The open day is folded live from its listing.
 */

/** A day is closed this long after UTC midnight; a view's write finishes within its request, long before that. */
export const SEAL_GRACE_MS = 30 * 60_000;
/** Daily aggregates kept; older ones are pruned during compaction. */
export const RETAIN_DAYS = 400;
export const ERRORS_RETAIN_DAYS = 30;
const CONCURRENCY = 16;

/** On Vercel Blob every write is a metered operation with a small free quota, so the counter is off there. */
export function statsEnabled(kind: StoreKind): boolean {
  return kind === "supabase" || kind === "memory";
}

export const STATS_OFF_REASON =
  "Visit counting is off because the store is Vercel Blob, where every recorded view would use one of the few free monthly operations. Move the store to a free Supabase project to turn it on.";

async function inWaves<T>(items: T[], fn: (t: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += CONCURRENCY) await Promise.all(items.slice(i, i + CONCURRENCY).map(fn));
}

/** Failures seen by this instance (the store markers below are what /stats reports across instances). */
let failuresHere = 0;
export function recordFailuresHere(): number {
  return failuresHere;
}

/** At most this many events are recorded per UTC day; past it views are silently not counted (junk traffic cannot grow the store). */
export const DAILY_EVENT_CAP = 20_000;
/** Each instance claims the day's capacity in slots of this many views (`stats/events/<day>/quota-<n>`, createIfAbsent). */
export const QUOTA_SLOT = 100;

interface QuotaHere {
  day: string;
  used: number;
  nextSlot: number;
  capped: boolean;
}
const quotaHere = new WeakMap<TextStore, QuotaHere>();

/**
 * True when one more event may be written today. Costs one createIfAbsent per QUOTA_SLOT views of this instance (more
 * when other instances took the next slots first); the markers sit in the day's events folder, so compaction removes
 * them with the day and they never parse as events. Instances overshoot by less than one slot each.
 */
export async function claimEventQuota(store: TextStore, day: string, cap = DAILY_EVENT_CAP, fresh = false): Promise<boolean> {
  let q = fresh ? undefined : quotaHere.get(store);
  if (!q || q.day !== day) {
    q = { day, used: 0, nextSlot: 0, capped: false };
    quotaHere.set(store, q);
  }
  if (q.capped) return false;
  if (q.used % QUOTA_SLOT === 0) {
    const slots = Math.ceil(cap / QUOTA_SLOT);
    let got = false;
    while (q.nextSlot < slots && !got) {
      got = await createOnce(store, `${EVENTS_PREFIX}${day}/quota-${String(q.nextSlot).padStart(5, "0")}`, "");
      q.nextSlot++;
    }
    if (!got) {
      q.capped = true;
      return false;
    }
  }
  q.used++;
  return true;
}

export async function writeEvent(e: Omit<StatsEvent, "id">, now = new Date(), store: TextStore = getStore()): Promise<void> {
  const day = utcDay(now);
  await store.write(eventPath(day, { id: newEventId(now), ...e }), "");
}

/** Best effort: never throws. Counts the failure here and, if the store still answers, as a marker for /stats. */
export async function noteRecordFailure(kind: string, now = new Date(), store?: TextStore): Promise<void> {
  failuresHere++;
  try {
    const s = store ?? getStore();
    await s.write(`${ERRORS_PREFIX}${utcDay(now)}/${newEventId(now)}~${kind.replace(/[^a-z-]/g, "").slice(0, 24) || "error"}`, "");
  } catch {
    /* the store is what failed */
  }
}

function dayOfFolder(folder: string): string | null {
  return /^stats\/events\/(\d{4}-\d{2}-\d{2})\/$/.exec(folder)?.[1] ?? null;
}

function eventsOf(paths: string[]): StatsEvent[] {
  return paths.flatMap((p) => {
    const parsed = parseEventPath(p);
    return parsed ? [parsed.event] : [];
  });
}

async function createOnce(store: TextStore, path: string, text: string): Promise<boolean> {
  if (store.createIfAbsent) return store.createIfAbsent(path, text);
  if ((await store.read(path)) !== null) return false;
  await store.write(path, text);
  return true;
}

export interface CompactResult {
  sealed: string[];
  deletedEvents: number;
  prunedDays: number;
  /** Events left for the next run because of `maxDeletes`. */
  pendingDeletes: number;
  /** Days with an aggregate after this run (from the listing, for the report). */
  sealedDays: string[];
  /** Open days that still have events (today, and yesterday during the grace period). */
  openDays: string[];
}

/**
 * Idempotent compaction. Safe to run concurrently and repeatedly (the daily cron, every /stats view). Removing event
 * markers, old aggregates and old error markers is allowed: they are Crossdrive's own bookkeeping rows, never a user's
 * file or message.
 */
export async function compactStats(opts: { now?: Date; store?: TextStore; maxDeletes?: number } = {}): Promise<CompactResult> {
  const now = opts.now ?? new Date();
  const store = opts.store ?? getStore();
  let budget = opts.maxDeletes ?? Infinity;
  const closedBefore = utcDay(new Date(now.getTime() - SEAL_GRACE_MS));
  const result: CompactResult = { sealed: [], deletedEvents: 0, prunedDays: 0, pendingDeletes: 0, sealedDays: [], openDays: [] };

  const sealed = new Set((await store.listPaths(DAYS_PREFIX)).flatMap((p) => /^stats\/days\/(\d{4}-\d{2}-\d{2})\.json$/.exec(p)?.[1] ?? []));
  const { folders } = await listTopOf(store, EVENTS_PREFIX);
  for (const folder of folders) {
    const day = dayOfFolder(folder);
    if (!day) continue;
    if (day >= closedBefore) {
      result.openDays.push(day);
      continue;
    }
    const paths = await store.listPaths(folder);
    if (!sealed.has(day)) {
      if (await createOnce(store, `${DAYS_PREFIX}${day}.json`, JSON.stringify(foldDay(day, eventsOf(paths))))) result.sealed.push(day);
      sealed.add(day);
    }
    // The aggregate exists, so every event of this closed day is in it: delete them (bounded per run).
    if (!store.remove) continue;
    const batch = paths.slice(0, Math.max(0, Math.min(paths.length, budget)));
    budget -= batch.length;
    result.pendingDeletes += paths.length - batch.length;
    await inWaves(batch, (p) => store.remove!(p));
    result.deletedEvents += batch.filter((p) => parseEventPath(p)).length;
  }

  if (store.remove) {
    const oldestKept = addDays(utcDay(now), -(RETAIN_DAYS - 1));
    const old = [...sealed].filter((d) => d < oldestKept);
    await inWaves(old, (d) => store.remove!(`${DAYS_PREFIX}${d}.json`));
    for (const d of old) sealed.delete(d);
    result.prunedDays = old.length;
    const errCutoff = addDays(utcDay(now), -(ERRORS_RETAIN_DAYS - 1));
    const oldErrors = (await store.listPaths(ERRORS_PREFIX)).filter((p) => p.slice(ERRORS_PREFIX.length, ERRORS_PREFIX.length + 10) < errCutoff);
    await inWaves(oldErrors, (p) => store.remove!(p));
  }
  result.sealedDays = [...sealed].sort();
  result.openDays.sort();
  return result;
}

export interface StatsReport {
  enabled: boolean;
  storage: StoreKind;
  reason?: string;
  guide?: string;
  generatedAt: string;
  data?: StatsData;
  health?: { recordErrors30d: number; recordErrorsThisInstance: number; openDays: string[]; pendingDeletes: number };
}

/** Everything /stats and /api/stats show. Compacts first (deletes bounded so the view stays quick). */
export async function loadStats(range: Range, opts: { now?: Date; store?: TextStore } = {}): Promise<StatsReport> {
  const now = opts.now ?? new Date();
  const store = opts.store ?? getStore();
  const base = { storage: store.kind, generatedAt: now.toISOString() };
  if (!statsEnabled(store.kind)) return { ...base, enabled: false, reason: STATS_OFF_REASON, guide: SUPABASE_STORE_GUIDE };

  const c = await compactStats({ now, store, maxDeletes: 200 });
  const today = utcDay(now);
  const from = [addDays(today, -(range - 1)), addDays(weekStart(today), -7 * (WEEKS_SHOWN - 1)), addDays(today, -29)].sort()[0]!;
  const days = new Map<string, DayAgg>();
  const wanted = c.sealedDays.filter((d) => d >= from && d <= today);
  await inWaves(wanted, async (d) => {
    const text = await store.read(`${DAYS_PREFIX}${d}.json`);
    if (!text) return;
    try {
      days.set(d, JSON.parse(text) as DayAgg);
    } catch {
      /* a damaged aggregate reads as an empty day */
    }
  });
  for (const d of c.openDays) {
    if (d < from || days.has(d)) continue;
    days.set(d, foldDay(d, eventsOf(await store.listPaths(`${EVENTS_PREFIX}${d}/`))));
  }
  const errCutoff = addDays(today, -(ERRORS_RETAIN_DAYS - 1));
  const errors = (await store.listPaths(ERRORS_PREFIX)).filter((p) => p.slice(ERRORS_PREFIX.length, ERRORS_PREFIX.length + 10) >= errCutoff);
  return {
    ...base,
    enabled: true,
    data: buildReport(days, today, range),
    health: { recordErrors30d: errors.length, recordErrorsThisInstance: failuresHere, openDays: c.openDays, pendingDeletes: c.pendingDeletes },
  };
}
