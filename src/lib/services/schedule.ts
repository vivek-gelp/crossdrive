/**
 * Scheduled sending for the kit's publishing tools: "approve now, post at a set time".
 *
 * A publishing write tool (publishes: true, without nativeSchedule) takes `sendAt`, an ISO 8601 date-time with an
 * explicit offset. plan() runs at call time; the item is stored in the outbox (outbox.ts) with its time: on an "Ask me
 * first" account it waits for the owner's approval, and approving moves it to "scheduled" without sending; on a "Can
 * act directly" account it is stored as scheduled at once. Nothing on Vercel runs by itself, so an outside timer (n8n,
 * Supabase pg_cron, a crontab line; docs/scheduling.md) calls the dispatcher, POST /api/cron/dispatch with
 * `Authorization: Bearer <CRON_SECRET>`, every few minutes; each tick sends the items whose time has come
 * (dispatchDue in outbox.ts).
 *
 * Never accept a schedule nothing will fire: without CRON_SECRET the dispatcher answers 404 and sendAt is refused at
 * call time. On Vercel Blob every tick would use metered operations, so, like visit stats, scheduling is offered only
 * when the store is Supabase (or memory, in tests and local runs).
 */
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { docsUrl } from "../brand";
import { env } from "../config";
import { getStore, type StoreKind } from "../store";
import { SUPABASE_STORE_GUIDE } from "../storage-info";

export const SCHEDULE_MIN_LEAD_MS = 2 * 60_000;
export const SCHEDULE_MAX_LEAD_MS = 60 * 86_400_000;
export const DEFAULT_GRACE_HOURS = 6;
/** A tick older than this while items wait means the timer has stopped. */
export const STALLED_AFTER_MS = 20 * 60_000;
/** A tick stops taking new items after this long (the route's maxDuration is 60 s). */
export const TICK_BUDGET_MS = 40_000;
export const SCHEDULING_GUIDE = docsUrl("scheduling.md");
const HEARTBEAT_PATH = "scheduler/last-tick";

/** How late a scheduled item may still be sent (CROSSDRIVE_SCHEDULE_GRACE_HOURS, default 6, between 0.1 and 72). */
export function scheduleGraceMs(src: Record<string, string | undefined> = process.env): number {
  const raw = Number(env("SCHEDULE_GRACE_HOURS", src));
  const h = Number.isFinite(raw) && raw > 0 ? Math.min(72, Math.max(0.1, raw)) : DEFAULT_GRACE_HOURS;
  return Math.round(h * 3_600_000);
}

export function cronSecret(src: Record<string, string | undefined> = process.env): string | undefined {
  const s = src.CRON_SECRET?.trim();
  return s ? s : undefined;
}

/** `Authorization: Bearer <CRON_SECRET>`, compared in constant time. */
export function cronAuthorised(req: Request, secret: string): boolean {
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function storeSupportsScheduling(kind: StoreKind): boolean {
  return kind === "supabase" || kind === "memory";
}

/** Why scheduled sending is unavailable on this deployment, in words with the way out; null when it works. */
export function schedulingProblem(kind: StoreKind = getStore().kind, src: Record<string, string | undefined> = process.env): string | null {
  if (!storeSupportsScheduling(kind)) {
    return `Scheduled sending is off because the store is Vercel Blob, where every dispatcher tick would use the few free monthly operations. Move the store to a free Supabase project (${SUPABASE_STORE_GUIDE}) to turn it on.`;
  }
  if (!cronSecret(src)) {
    return `Scheduled sending is not set up on this server: CRON_SECRET is not set, so nothing would send the item at its time. The owner sets CRON_SECRET and a timer that calls /api/cron/dispatch (see /setup and ${SCHEDULING_GUIDE}).`;
  }
  return null;
}

export const SEND_AT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

export const sendAtArg = z
  .string()
  .max(40)
  .describe(
    "Send later instead of now: an ISO 8601 date-time WITH its offset, e.g. 2026-12-01T09:30:00+05:30 or 2026-12-01T04:00:00Z (a time without an offset is refused). At least 2 minutes and at most 60 days ahead. The call is checked now and stored; it goes out on the first dispatcher tick at or after that time (with a 5-minute timer, up to about 5 minutes late). On an Ask me first account the owner still approves it first on /outbox.",
  );

export interface SendAt {
  /** The time in UTC (ISO 8601 with Z). */
  at: string;
  /** As the caller gave it, with its offset. */
  given: string;
  offset: string;
}

/** Validate a sendAt value. Throws with plain words; nothing has been checked or stored yet. */
export function parseSendAt(value: string, now = new Date()): SendAt {
  const v = value.trim();
  const m = SEND_AT_RE.exec(v);
  if (!m) {
    throw new Error(
      `sendAt "${v.slice(0, 40)}" is not an ISO 8601 date-time with an offset. Give the offset explicitly, e.g. 2026-12-01T09:30:00+05:30 or 2026-12-01T04:00:00Z; a time without one is refused because it is ambiguous. Nothing was done.`,
    );
  }
  const offset = m[7]!;
  if (offset !== "Z") {
    const [hh, mm] = offset.slice(1).split(":").map(Number) as [number, number];
    if (hh > 14 || mm > 59) throw new Error(`sendAt has an impossible offset ${offset}. Nothing was done.`);
  }
  const ms = Date.parse(v);
  const [mo, d, h, mi, s] = [Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (!Number.isFinite(ms) || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) throw new Error(`sendAt "${v}" is not a valid date and time. Nothing was done.`);
  const lead = ms - now.getTime();
  if (lead < SCHEDULE_MIN_LEAD_MS) throw new Error(`sendAt ${new Date(ms).toISOString()} is less than 2 minutes ahead (now ${now.toISOString()}). Send it now without sendAt, or pick a later time. Nothing was done.`);
  if (lead > SCHEDULE_MAX_LEAD_MS) throw new Error(`sendAt ${new Date(ms).toISOString()} is more than 60 days ahead. Pick a time within 60 days. Nothing was done.`);
  return { at: new Date(ms).toISOString(), given: v, offset };
}

/** "2026-12-01 04:00 UTC (given as 2026-12-01T09:30:00+05:30)" */
export function describeSendAt(s: { at: string; given?: string }): string {
  const utc = `${s.at.slice(0, 10)} ${s.at.slice(11, 16)} UTC`;
  return s.given && !s.given.endsWith("Z") ? `${utc} (given as ${s.given})` : utc;
}

// ---- timer health ------------------------------------------------------------------

export interface Heartbeat {
  at: string;
  sent: number;
  failed: number;
  missed: number;
}

/** One small row, written once per successful tick. */
export async function recordTick(h: Heartbeat): Promise<void> {
  await getStore().write(HEARTBEAT_PATH, JSON.stringify(h));
}

export async function lastTick(): Promise<Heartbeat | undefined> {
  const text = await getStore().read(HEARTBEAT_PATH);
  if (!text) return undefined;
  try {
    const h = JSON.parse(text) as Heartbeat;
    return typeof h.at === "string" && Number.isFinite(Date.parse(h.at)) ? h : undefined;
  } catch {
    return undefined;
  }
}

export type SchedulerState = "off" | "ok" | "stalled";

export interface SchedulerHealth {
  state: SchedulerState;
  /** Off: why, in words. */
  reason?: string;
  lastTickAt?: string;
  /** Approved items waiting for their time. */
  scheduled: number;
  /** Items whose time passed without being sent. */
  missed: number;
}

/**
 * Off (no CRON_SECRET, or Blob), stalled (items are scheduled but no tick for 20 minutes or more) or ok. Store cost:
 * one read (the heartbeat) and one listing of outbox/.
 */
export async function schedulerHealth(now = new Date(), counts?: () => Promise<{ scheduled: number; missed: number }>): Promise<SchedulerHealth> {
  const problem = schedulingProblem();
  if (problem) return { state: "off", reason: problem, scheduled: 0, missed: 0 };
  const [tick, c] = await Promise.all([lastTick(), counts ? counts() : scheduledCounts()]);
  const fresh = tick !== undefined && now.getTime() - Date.parse(tick.at) < STALLED_AFTER_MS;
  const state: SchedulerState = c.scheduled > 0 && !fresh ? "stalled" : "ok";
  return { state, scheduled: c.scheduled, missed: c.missed, ...(tick ? { lastTickAt: tick.at } : {}) };
}

async function scheduledCounts(): Promise<{ scheduled: number; missed: number }> {
  const [{ listOutbox }, { mailScheduleCounts }] = await Promise.all([import("./outbox"), import("../mail-schedule")]);
  const [rows, mail] = await Promise.all([listOutbox(), mailScheduleCounts()]);
  return { scheduled: rows.filter((r) => r.state === "scheduled").length + mail.scheduled, missed: rows.filter((r) => r.state === "missed").length + mail.missed };
}
