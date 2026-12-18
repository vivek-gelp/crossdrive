/**
 * The approval queue ("outbox") of the service kit. On an account at level "approve" a write tool's call is checked
 * (plan() runs, every refusal happens then) and stored here instead of being run; nothing reaches the service until
 * the owner approves the item on /outbox. Approving re-reads the account, re-runs plan() and then run() (execute.ts);
 * the audit entry names the admin as actor, who requested it and the approval id.
 *
 * Scheduled sending (schedule.ts): a publishing call with `sendAt` is stored with its time. On an approve-level account
 * it is `pending` until the owner approves; approving re-checks it (plan() again) and moves it to `scheduled` without
 * sending. On a write-level account it is stored as `scheduled` at once. The dispatcher (dispatchDue, called by the
 * timer through /api/cron/dispatch) sends scheduled items whose time has come, oldest first. An item more than the
 * grace period past its time when first picked up, or one still waiting for approval when its time passes, becomes
 * `missed`: nothing is sent, and the owner chooses Send now or Cancel on /outbox. Scheduled items do not expire.
 *
 * Storage: one row per item in the TextStore,
 *   outbox/<label>/<id>~<service>~<tool>~<expires, Unix seconds>~<state>[~<sendAt, Unix seconds>]
 * with state pending, failed, unknown, scheduled or missed. The path holds only metadata (the id starts with the
 * creation time), so the dispatcher finds due items with one listing and decrypts only those. The row itself holds the
 * tool arguments, which include message and post text, so unlike the audit log it holds content: the whole item is
 * encrypted with the accounts key (AES-256-GCM, crypto.ts).
 *
 * Single-use markers, created with createIfAbsent: `outbox-used/<id>` before an item is sent, rejected, cancelled or
 * marked missed (a double click, a second tab or two overlapping dispatcher ticks cannot send twice; a failure
 * releases it), and `outbox-used/<id>~sched` when an approval moves it to scheduled.
 *
 * A failed send keeps the row. When it failed before any write request left the server (a refusal in plan(), an
 * expired token, a connection that never opened) the row is `failed` and may simply be approved again. When it failed
 * during or after a write request (a timeout after the service accepted the message) the row is `unknown`: the service
 * may have acted, so a plain approve is refused and only an explicit second confirmation sends it again.
 *
 * Sent, rejected, cancelled and expired rows are removed: they are Crossdrive's own bookkeeping rows, never a user's
 * file or message, so removing them is not a delete in the sense of the "trash is the only delete" rule. The audit log
 * keeps the record (the executed write, outbox_reject, outbox_cancel, outbox_expired, outbox_scheduled, outbox_missed,
 * each with approvalId).
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { appendAudit, readAudit } from "../audit";
import { encKey, isValidLabel } from "../config";
import { decryptJson, encryptJson } from "../crypto";
import { accountMode, accountProvider, getAccount, getStore, listTopOf, type Account } from "../store";
import { planWrite, runWrite, SUMMARY_MAX, WriteFailure, type PlanText, type WriteDef } from "./execute";
import { redact } from "./http";
import { serviceById } from "./index";
import { describeSendAt, scheduleGraceMs, TICK_BUDGET_MS, type SendAt } from "./schedule";
import type { ServiceDef } from "./types";

export const OUTBOX_PREFIX = "outbox/";
export const OUTBOX_MARKER_PREFIX = "outbox-used/";
/** Largest stored item (the JSON of arguments, plan and metadata, before encryption). */
export const OUTBOX_MAX_ITEM_BYTES = 200_000;
/** Items waiting for the owner per account (pending, failed, unknown, missed); the next call is refused until the owner decides some. */
export const OUTBOX_MAX_PENDING = 50;
/** Approved items waiting for their time, per account. */
export const OUTBOX_MAX_SCHEDULED = 200;
export const OUTBOX_TTL_MS = 7 * 86_400_000;

export type OutboxRowState = "pending" | "failed" | "unknown" | "scheduled" | "missed";
/** What the outbox tool reports: rows in the store, and decided items from the audit log. */
export type OutboxState = OutboxRowState | "approved" | "rejected" | "cancelled" | "expired";

export interface OutboxItem {
  id: string;
  label: string;
  service: string;
  tool: string;
  /** The tool's arguments as validated at queueing time (without account, dryRun and sendAt). Content: encrypted at rest. */
  args: Record<string, unknown>;
  /** plan() at queueing time. */
  summary: string;
  details?: Record<string, unknown>;
  /** The MCP actor (e-mail or client id) that called the tool. */
  requestedBy: string;
  /** The MCP client id, when known. */
  client?: string;
  createdAt: string;
  expiresAt: string;
  /** Scheduled sending: the planned time (UTC) and the value as given, with its offset. */
  sendAt?: string;
  sendAtGiven?: string;
  /** Scheduled items: who approved it for its time (the owner, or the requester on a "Can act directly" account) and when. */
  approvedBy?: string;
  approvedAt?: string;
  /** true: scheduled on a "Can act directly" account without the owner, sent only while the account stays there; false: the owner approved it. */
  preApproved?: boolean;
  /** Missed items: when Crossdrive gave up sending it at its time, and why. */
  missedAt?: string;
  missedWhy?: string;
  /** The last attempt failed: what went wrong (credentials redacted), when, by whom. */
  error?: string;
  triedAt?: string;
  triedBy?: string;
  /** The last attempt failed during or after a write request: it may have been sent (row state "unknown"). */
  uncertain?: boolean;
}

/** What the path tells without decrypting. */
export interface OutboxIndex {
  path: string;
  id: string;
  label: string;
  service: string;
  tool: string;
  createdAt: string;
  expiresAt: string;
  state: OutboxRowState;
  /** Scheduled sending: the planned time (UTC). */
  sendAt?: string;
}

const ID_RE = /^(\d{8}T\d{9}Z)-[0-9a-f]{8}$/;
const ROW_RE =
  /^outbox\/([a-z][a-z0-9-]{0,23})\/(\d{8}T\d{9}Z-[0-9a-f]{8})~([a-z][a-z0-9]{1,19})~([a-z][a-z0-9_]{1,63})~(\d{1,12})~(pending|failed|unknown|scheduled|missed)(?:~(\d{1,12}))?$/;

/** States the owner has to act on (they count towards OUTBOX_MAX_PENDING and the /connect tile). */
export const NEEDS_OWNER: readonly OutboxRowState[] = ["pending", "failed", "unknown", "missed"];

export function newOutboxId(at = new Date()): string {
  return `${at.toISOString().replace(/[-:.]/g, "")}-${randomBytes(4).toString("hex")}`;
}

export function isOutboxId(id: string): boolean {
  return ID_RE.test(id);
}

function createdFromId(id: string): string {
  const c = ID_RE.exec(id)?.[1] ?? "";
  return `${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}T${c.slice(9, 11)}:${c.slice(11, 13)}:${c.slice(13, 15)}.${c.slice(15, 18)}Z`;
}

const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);

export function outboxPath(i: Pick<OutboxItem, "id" | "label" | "service" | "tool" | "expiresAt" | "sendAt">, state: OutboxRowState): string {
  return `${OUTBOX_PREFIX}${i.label}/${i.id}~${i.service}~${i.tool}~${secs(i.expiresAt)}~${state}${i.sendAt ? `~${secs(i.sendAt)}` : ""}`;
}

export function parseOutboxPath(path: string): OutboxIndex | undefined {
  const m = ROW_RE.exec(path);
  if (!m) return undefined;
  return {
    path,
    label: m[1]!,
    id: m[2]!,
    service: m[3]!,
    tool: m[4]!,
    expiresAt: new Date(Number(m[5]) * 1000).toISOString(),
    state: m[6] as OutboxRowState,
    createdAt: createdFromId(m[2]!),
    ...(m[7] ? { sendAt: new Date(Number(m[7]) * 1000).toISOString() } : {}),
  };
}

/** Scheduled items never expire: they are removed when sent or cancelled. */
export function isExpired(i: Pick<OutboxIndex, "expiresAt"> & { state?: OutboxRowState }, now = new Date()): boolean {
  if (i.state === "scheduled") return false;
  return Date.parse(i.expiresAt) <= now.getTime();
}

/** Rows under outbox/ (one listing), oldest first. With a label, only that account's folder. */
export async function listOutbox(label?: string): Promise<OutboxIndex[]> {
  const store = getStore();
  const paths = label ? (await listTopOf(store, `${OUTBOX_PREFIX}${label}/`)).files : await store.listPaths(OUTBOX_PREFIX);
  return paths.map(parseOutboxPath).filter((x): x is OutboxIndex => x !== undefined && (!label || x.label === label)).sort((a, b) => a.id.localeCompare(b.id));
}

export async function readOutboxItem(i: OutboxIndex): Promise<OutboxItem | undefined> {
  const text = await getStore().read(i.path);
  return text ? decryptJson<OutboxItem>(text, encKey()) : undefined;
}

async function removeRow(path: string): Promise<void> {
  const store = getStore();
  if (store.remove) await store.remove(path);
  else await store.write(path, "");
}

async function writeRow(item: OutboxItem, state: OutboxRowState, replaces?: string): Promise<string> {
  const next = outboxPath(item, state);
  await getStore().write(next, encryptJson(item, encKey()));
  if (replaces && replaces !== next) await removeRow(replaces);
  return next;
}

/** Remove expired rows of `rows` and audit each. Returns the rows still live. */
export async function sweepExpired(rows: OutboxIndex[], now = new Date()): Promise<OutboxIndex[]> {
  const live: OutboxIndex[] = [];
  for (const r of rows) {
    if (!isExpired(r, now)) {
      live.push(r);
      continue;
    }
    await removeRow(r.path);
    await appendAudit({ tool: "outbox_expired", account: r.label, actor: "crossdrive", service: r.service, target: r.tool, summary: "expired without a decision; nothing was sent", approvalId: r.id });
  }
  return live;
}

/** Is this scheduled or pending-with-a-time row past what can still be sent? */
function isLate(r: OutboxIndex, now: Date, graceMs: number): boolean {
  if (!r.sendAt) return false;
  const t = Date.parse(r.sendAt);
  if (r.state === "pending") return t <= now.getTime();
  if (r.state === "scheduled") return now.getTime() - t > graceMs;
  return false;
}

/**
 * Turn rows whose time has gone into `missed` (an approve-level item still waiting for approval at its time; a
 * scheduled item more than the grace period late). Nothing is sent. Returns the rows as they are now.
 */
export async function sweepMissed(rows: OutboxIndex[], now = new Date(), graceMs = scheduleGraceMs()): Promise<OutboxIndex[]> {
  const out: OutboxIndex[] = [];
  for (const r of rows) {
    if (!isLate(r, now, graceMs)) {
      out.push(r);
      continue;
    }
    const marker = r.state === "pending" ? `${r.id}~sched` : r.id;
    if (!(await claim(marker, "missed", "crossdrive"))) {
      out.push(r);
      continue;
    }
    try {
      const why = r.state === "pending" ? "it was still waiting for approval when its time came" : `the timer did not run within ${Math.round(graceMs / 360_000) / 10} hours of its time`;
      const next = await markMissed(r, now, why);
      if (next) out.push(next);
    } finally {
      await release(marker);
    }
  }
  return out;
}

async function markMissed(r: OutboxIndex, now: Date, why: string): Promise<OutboxIndex | undefined> {
  const item = await readOutboxItem(r);
  if (!item) return undefined;
  const missed: OutboxItem = { ...item, missedAt: now.toISOString(), missedWhy: why, expiresAt: new Date(Math.floor((now.getTime() + OUTBOX_TTL_MS) / 1000) * 1000).toISOString() };
  const path = await writeRow(missed, "missed", r.path);
  await appendAudit({ tool: "outbox_missed", account: r.label, actor: "crossdrive", service: r.service, target: r.tool, summary: `missed its time ${describeSendAt({ at: item.sendAt ?? r.sendAt ?? "" })}: ${why}; nothing was sent`, approvalId: r.id, ...(item.sendAt ? { scheduledFor: item.sendAt } : {}) });
  return parseOutboxPath(path);
}

export interface QueueInput {
  def: ServiceDef;
  tool: WriteDef;
  label: string;
  args: Record<string, unknown>;
  plan: PlanText;
  requestedBy: string;
  client?: string;
  /** Scheduled sending: the time. */
  sendAt?: SendAt;
  /** A "Can act directly" account: the item is stored as scheduled, approved by the requester. */
  preApproved?: boolean;
}

export interface Queued {
  queued: true;
  approvalId: string;
  account: string;
  service: string;
  wouldDo: string;
  details?: Record<string, unknown>;
  expiresAt: string;
  /** Scheduled sending: the time in UTC, and whether it still waits for the owner's approval. */
  scheduledFor?: string;
  state?: "pending" | "scheduled";
  note: string;
}

/** Store one checked call for approval or for its time. Store cost: one listing of the account's folder and one write. */
export async function enqueue(q: QueueInput, now = new Date()): Promise<Queued> {
  const live = await sweepExpired(await listOutbox(q.label), now);
  const waiting = live.filter((r) => NEEDS_OWNER.includes(r.state)).length;
  const scheduled = live.filter((r) => r.state === "scheduled").length;
  if (q.preApproved ? scheduled >= OUTBOX_MAX_SCHEDULED : waiting >= OUTBOX_MAX_PENDING) {
    const [n, max, what] = q.preApproved ? [scheduled, OUTBOX_MAX_SCHEDULED, "scheduled items"] : [waiting, OUTBOX_MAX_PENDING, "items waiting for approval"];
    throw new Error(`${q.label} already has ${n} ${what} (the limit is ${max}). Nothing was queued. Ask the owner to decide or cancel some on the Crossdrive outbox page (/outbox).`);
  }
  const id = newOutboxId(now);
  // A pending item with a time becomes missed at that time, so it needs no earlier expiry.
  const expires = q.sendAt && !q.preApproved ? Date.parse(q.sendAt.at) + OUTBOX_TTL_MS : now.getTime() + OUTBOX_TTL_MS;
  const item: OutboxItem = {
    id,
    label: q.label,
    service: q.def.id,
    tool: q.tool.name,
    args: q.args,
    summary: q.plan.summary.slice(0, 1000),
    ...(q.plan.details ? { details: q.plan.details } : {}),
    requestedBy: q.requestedBy,
    ...(q.client ? { client: q.client } : {}),
    createdAt: now.toISOString(),
    expiresAt: new Date(Math.floor(expires / 1000) * 1000).toISOString(),
    ...(q.sendAt ? { sendAt: q.sendAt.at, sendAtGiven: q.sendAt.given } : {}),
    ...(q.preApproved ? { approvedBy: q.requestedBy, approvedAt: now.toISOString(), preApproved: true } : {}),
  };
  const bytes = Buffer.byteLength(JSON.stringify(item));
  if (bytes > OUTBOX_MAX_ITEM_BYTES) {
    throw new Error(`This call is too large to queue (${Math.ceil(bytes / 1000)} KB; the limit is ${OUTBOX_MAX_ITEM_BYTES / 1000} KB). Nothing was queued. Shorten the text or split it.`);
  }
  const state = q.preApproved ? "scheduled" : "pending";
  await writeRow(item, state);
  if (q.preApproved) {
    await appendAudit({ tool: "outbox_scheduled", account: q.label, actor: q.requestedBy, service: q.def.id, target: q.tool.name, summary: `scheduled for ${describeSendAt({ at: item.sendAt!, given: item.sendAtGiven })} (account set to Can act directly); nothing was sent yet`, approvalId: id, scheduledFor: item.sendAt! });
  }
  const when = item.sendAt ? describeSendAt({ at: item.sendAt, given: item.sendAtGiven }) : "";
  const note = q.preApproved
    ? `Nothing was sent yet. Scheduled for ${when}: it goes out on the first dispatcher tick at or after that time. The owner can cancel it on the Crossdrive outbox page (/outbox) until then; the outbox tool shows its state.`
    : item.sendAt
      ? `Nothing was sent yet. ${q.label} is set to "Ask me first": tell the user to approve it on the Crossdrive outbox page (/outbox) before ${when}. Approving does not send it; it is sent at that time. If it is not approved by then, it is not sent (state missed).`
      : `Nothing was sent yet. ${q.label} is set to "Ask me first": tell the user that this is waiting for their approval on the Crossdrive outbox page (/outbox). It expires unapproved at ${item.expiresAt}. The outbox tool shows its state.`;
  return {
    queued: true,
    approvalId: id,
    account: q.label,
    service: q.def.id,
    wouldDo: item.summary,
    ...(item.details ? { details: item.details } : {}),
    expiresAt: item.expiresAt,
    ...(item.sendAt ? { scheduledFor: item.sendAt, state } : {}),
    note,
  };
}

async function findRow(label: string, id: string): Promise<OutboxIndex | undefined> {
  if (!isValidLabel(label) || !isOutboxId(id)) return undefined;
  return (await listOutbox(label)).find((r) => r.id === id);
}

/** Create a single-use marker. False when another approve, reject, cancel or tick got there first. */
async function claim(marker: string, action: string, by: string): Promise<boolean> {
  const store = getStore();
  const path = `${OUTBOX_MARKER_PREFIX}${marker}`;
  const text = JSON.stringify({ action, by, at: new Date().toISOString() });
  if (store.createIfAbsent) return store.createIfAbsent(path, text);
  if ((await store.read(path)) !== null) return false;
  await store.write(path, text);
  return true;
}

async function release(marker: string): Promise<void> {
  const store = getStore();
  if (store.remove) await store.remove(`${OUTBOX_MARKER_PREFIX}${marker}`);
}

export class OutboxError extends Error {}

const GONE = "This item is no longer waiting: it was approved, rejected, cancelled, sent or expired already (another tab, a double click, or the dispatcher). Nothing more was sent.";

export interface Approved {
  id: string;
  label: string;
  tool: string;
  summary: string;
  auditId: string;
  /** Approved for later: nothing was sent; it goes out at this time (UTC). */
  scheduledFor?: string;
}

export const UNKNOWN_OUTCOME =
  "may have been sent: the request reached the service, but Crossdrive did not get a clear answer. Check the service before retrying; sending again could send it twice.";

/** Fresh account checks shared by approval, scheduling and dispatch. Throws with plain words; nothing was sent. */
async function checkedTarget(item: OutboxItem): Promise<{ def: ServiceDef; tool: WriteDef; account: Account; args: Record<string, unknown> }> {
  const label = item.label;
  const def = serviceById(item.service);
  const tool = def?.tools.find((t): t is WriteDef => t.name === item.tool && t.level === "write");
  if (!def || !tool) throw new Error(`${item.tool} is no longer offered by this server; reject the item.`);
  const account = await getAccount(label, { fresh: true }).catch(() => {
    throw new Error(`"${label}" is no longer connected; nothing was sent. Reject the item.`);
  });
  if (accountProvider(account) !== item.service) throw new Error(`"${label}" is now a different service's account; nothing was sent. Reject the item.`);
  if (accountMode(account) === "read") throw new Error(`"${label}" is back at Read only, so nothing can be sent from it. Raise it to "Ask me first" on /connect to approve, or reject the item.`);
  const args = z.object(tool.input).parse(item.args) as Record<string, unknown>;
  return { def, tool, account, args };
}

const secretsOf = (a: Account | undefined) => (a ? [...Object.values(a.secrets ?? {}), a.refresh_token].filter(Boolean) : []);

/**
 * Send one item now (the marker `outbox-used/<id>` is already claimed by the caller): re-check, plan, run, audit,
 * remove the row. A failure keeps the row with the error (failed: nothing was sent; unknown: a write request had
 * left) and releases the marker.
 */
async function sendClaimed(row: OutboxIndex, item: OutboxItem, actor: string, extra: { scheduledFor?: string } = {}): Promise<Approved> {
  let account: Account | undefined;
  try {
    const t = await checkedTarget(item);
    account = t.account;
    const done = await runWrite(t.def, t.tool, t.account, t.args, { actor, requestedBy: item.requestedBy, approvalId: item.id, ...extra });
    await removeRow(row.path);
    return { id: item.id, label: item.label, tool: item.tool, summary: done.plan.summary, auditId: done.auditId };
  } catch (e) {
    const msg = redact(e instanceof Error ? e.message : String(e), secretsOf(account)).slice(0, 600);
    // Once uncertain, always uncertain: an earlier try may have been sent even if this one failed before writing.
    const uncertain = (e instanceof WriteFailure && e.writeAttempted) || row.state === "unknown";
    const { uncertain: _was, ...rest } = item;
    void _was;
    // A failed scheduled item waits for the owner like any failed approval (7 days).
    const expiresAt = row.state === "scheduled" ? new Date(Math.floor((Date.now() + OUTBOX_TTL_MS) / 1000) * 1000).toISOString() : item.expiresAt;
    const failed: OutboxItem = { ...rest, expiresAt, error: msg, triedAt: new Date().toISOString(), triedBy: actor, ...(uncertain ? { uncertain: true } : {}) };
    await writeRow(failed, uncertain ? "unknown" : "failed", row.path);
    await release(item.id);
    throw new OutboxError(uncertain ? `This ${UNKNOWN_OUTCOME} (${msg})` : `Not sent: ${msg}`);
  }
}

/**
 * Approve one item. A plain item (or a failed, unknown or missed one, with `sendNow`) is sent now. A pending item
 * with a time is checked again and moved to `scheduled`; nothing is sent until its time. Store cost of a send: one
 * listing, two reads (row, account), the marker, the audit entry and the removal.
 */
export async function approveItem(label: string, id: string, admin: string, opts: { now?: Date; confirmUnknown?: boolean; sendNow?: boolean } = {}): Promise<Approved> {
  const now = opts.now ?? new Date();
  const row = await findRow(label, id);
  if (!row) throw new OutboxError(GONE);
  if (row.state === "scheduled") throw new OutboxError(`This item is already approved and waits for its time (${describeSendAt({ at: row.sendAt ?? "" })}). Cancel it if it should not go out. Nothing was sent now.`);
  if (isExpired(row, now)) {
    await sweepExpired([row], now);
    throw new OutboxError("This item expired before it was approved; nothing was sent. Ask the AI client to prepare it again if it is still wanted.");
  }
  const item = await readOutboxItem(row);
  if (!item) throw new OutboxError(GONE);
  if (row.state === "unknown" && !opts.confirmUnknown) {
    throw new OutboxError("The last try of this item may have been sent already. Check the service before you send it again, then use \"Send again anyway\"; or reject it. Nothing was sent now.");
  }
  if (row.state === "missed" && !opts.sendNow) throw new OutboxError(`This item missed its time (${describeSendAt({ at: item.sendAt ?? "" })}); nothing was sent. Use Send now to send it, or Cancel. Nothing was sent now.`);
  if (row.state === "pending" && item.sendAt && !opts.sendNow) {
    if (Date.parse(item.sendAt) <= now.getTime()) {
      await sweepMissed([row], now);
      throw new OutboxError(`This item's time (${describeSendAt({ at: item.sendAt })}) passed before it was approved, so it was not sent and is now marked missed. Use Send now if it is still wanted, or Cancel.`);
    }
    return scheduleApproved(row, item, admin, now);
  }
  if (!(await claim(id, "approve", admin))) throw new OutboxError(GONE);
  return sendClaimed(row, item, admin);
}

/** Approve a pending item with a time: check it again (plan()), then store it as scheduled. Nothing is sent. */
async function scheduleApproved(row: OutboxIndex, item: OutboxItem, admin: string, now: Date): Promise<Approved> {
  const marker = `${item.id}~sched`;
  if (!(await claim(marker, "schedule", admin))) throw new OutboxError(GONE);
  let account: Account | undefined;
  try {
    const t = await checkedTarget(item);
    account = t.account;
    const plan = await planWrite(t.def, t.tool, t.account, t.args);
    const { error: _e, triedAt: _t, triedBy: _b, ...rest } = item;
    void [_e, _t, _b];
    const scheduled: OutboxItem = { ...rest, summary: plan.summary.slice(0, 1000), ...(plan.details ? { details: plan.details } : {}), approvedBy: admin, approvedAt: now.toISOString(), preApproved: false };
    await writeRow(scheduled, "scheduled", row.path);
    const entry = await appendAudit({ tool: "outbox_scheduled", account: item.label, actor: admin, service: item.service, target: item.tool, summary: `approved for ${describeSendAt({ at: item.sendAt!, given: item.sendAtGiven })}; nothing was sent yet`, approvalId: item.id, requestedBy: item.requestedBy, scheduledFor: item.sendAt! });
    return { id: item.id, label: item.label, tool: item.tool, summary: plan.summary, auditId: entry.id, scheduledFor: item.sendAt! };
  } catch (e) {
    const msg = redact(e instanceof Error ? e.message : String(e), secretsOf(account)).slice(0, 600);
    await writeRow({ ...item, error: msg, triedAt: now.toISOString(), triedBy: admin }, "pending", row.path);
    await release(marker);
    throw new OutboxError(`Not scheduled: ${msg}`);
  }
}

/** Reject (or cancel a scheduled or missed) item: nothing is sent; the row is removed and the decision audited. */
export async function rejectItem(label: string, id: string, admin: string): Promise<{ tool: string; cancelled: boolean }> {
  const row = await findRow(label, id);
  if (!row) throw new OutboxError(GONE);
  if (!(await claim(id, "reject", admin))) throw new OutboxError(GONE);
  const cancelled = row.sendAt !== undefined;
  await removeRow(row.path);
  await appendAudit({
    tool: cancelled ? "outbox_cancel" : "outbox_reject",
    account: row.label,
    actor: admin,
    service: row.service,
    target: row.tool,
    summary: cancelled ? `cancelled (${row.state}, planned for ${describeSendAt({ at: row.sendAt! })}); nothing was sent` : "rejected; nothing was sent",
    approvalId: row.id,
    ...(row.sendAt ? { scheduledFor: row.sendAt } : {}),
  });
  return { tool: row.tool, cancelled };
}

/** Reject every item of one account that waits for the owner (scheduled ones stay: the owner already approved them). */
export async function rejectAll(label: string, admin: string): Promise<number> {
  if (!isValidLabel(label)) throw new OutboxError(`Invalid label "${label}".`);
  let n = 0;
  for (const row of await listOutbox(label)) {
    if (row.state === "scheduled") continue;
    if (!(await claim(row.id, "reject", admin))) continue;
    await removeRow(row.path);
    await appendAudit({ tool: "outbox_reject", account: row.label, actor: admin, service: row.service, target: row.tool, summary: "rejected (all for this account); nothing was sent", approvalId: row.id });
    n++;
  }
  return n;
}

export interface PendingView extends OutboxIndex {
  item: OutboxItem;
}

/** Everything in the outbox, decrypted, for the admin page. Expired rows are swept and late ones marked missed first. */
export async function pendingForAdmin(now = new Date()): Promise<PendingView[]> {
  const live = await sweepMissed(await sweepExpired(await listOutbox(), now), now);
  const out: PendingView[] = [];
  for (const r of live) {
    const item = await readOutboxItem(r);
    if (item) out.push({ ...r, item });
  }
  return out;
}

/** Count of rows that wait for the owner (one listing), for the /connect tile. Expired and scheduled rows are not counted. */
export async function pendingCount(now = new Date()): Promise<number> {
  return (await listOutbox()).filter((r) => NEEDS_OWNER.includes(r.state) && !isExpired(r, now)).length;
}

export interface OutboxEntry {
  approvalId: string;
  account: string;
  service: string;
  tool: string;
  /** What it would do or did (the plan's summary or the audit summary): never the arguments or the text. */
  summary: string;
  state: OutboxState;
  createdAt?: string;
  expiresAt?: string;
  /** Scheduled sending: the planned time (UTC). */
  scheduledFor?: string;
  decidedAt?: string;
  requestedBy?: string;
  error?: string;
  auditId?: string;
}

const DECIDED: Record<string, OutboxState> = { outbox_reject: "rejected", outbox_cancel: "cancelled", outbox_expired: "expired" };
/** Bookkeeping entries the overview does not list as decisions (the row itself is listed). */
const NOT_DECISIONS = new Set(["outbox_scheduled", "outbox_missed", "outbox_held"]);

/**
 * The outbox tool's view: rows still in the store (pending, failed, unknown, scheduled, missed; expired ones reported
 * as expired, late ones as missed) and items decided recently (from the last `recent` audit entries). Never the
 * arguments of an item.
 */
export async function outboxOverview(opts: { account?: string; recent?: number } = {}, now = new Date()): Promise<OutboxEntry[]> {
  const rows = await listOutbox(opts.account);
  const graceMs = scheduleGraceMs();
  const out: OutboxEntry[] = [];
  for (const r of rows) {
    const item = await readOutboxItem(r).catch(() => undefined);
    out.push({
      approvalId: r.id,
      account: r.label,
      service: r.service,
      tool: r.tool,
      summary: (item?.summary ?? r.tool).slice(0, SUMMARY_MAX),
      state: isExpired(r, now) ? "expired" : isLate(r, now, graceMs) ? "missed" : r.state,
      createdAt: r.createdAt,
      ...(r.state === "scheduled" ? {} : { expiresAt: r.expiresAt }),
      ...(r.sendAt ? { scheduledFor: r.sendAt } : {}),
      ...(item?.requestedBy ? { requestedBy: item.requestedBy } : {}),
      ...(r.state !== "pending" && r.state !== "scheduled" && item?.error ? { error: item.error.slice(0, SUMMARY_MAX) } : {}),
    });
  }
  for (const e of await readAudit(opts.recent ?? 30, undefined, undefined, "exclude")) {
    if (e.failed || !e.approvalId || (opts.account && e.account !== opts.account) || NOT_DECISIONS.has(e.tool)) continue;
    const state: OutboxState = DECIDED[e.tool] ?? "approved";
    out.push({
      approvalId: e.approvalId,
      account: e.account,
      service: e.service ?? "",
      tool: state === "approved" ? e.tool : (e.target ?? ""),
      summary: (e.summary ?? "").slice(0, SUMMARY_MAX),
      state,
      decidedAt: e.ts,
      ...(e.scheduledFor ? { scheduledFor: e.scheduledFor } : {}),
      ...(e.requestedBy ? { requestedBy: e.requestedBy } : {}),
      ...(state === "approved" ? { auditId: e.id } : {}),
    });
  }
  return out;
}

// ---- the dispatcher -----------------------------------------------------------------

/** Scheduled by the requester on a write-level account, not approved by the owner on /outbox. Older rows have no flag. */
function selfApproved(item: OutboxItem): boolean {
  if (item.preApproved !== undefined) return item.preApproved;
  return item.approvedBy !== undefined && item.approvedBy === item.requestedBy && item.approvedAt === item.createdAt;
}

/**
 * A self-approved item whose account was lowered to "Ask me first" since: nothing is sent, and the item goes back to
 * pending without its time, so the owner approves (sends now) or rejects it on /outbox. The dispatch claim is
 * released for that decision. True when it was held. A read-only or gone account is left to sendClaimed (failed).
 */
async function heldForOwner(row: OutboxIndex, item: OutboxItem): Promise<boolean> {
  const account = await getAccount(item.label, { fresh: true }).catch(() => undefined);
  if (!account || accountProvider(account) !== item.service || accountMode(account) !== "approve") return false;
  const { sendAt, sendAtGiven: _g, approvedBy: _b, approvedAt: _a, preApproved: _p, ...rest } = item;
  void [_g, _b, _a, _p];
  const now = Date.now();
  const why = `Scheduled for ${describeSendAt({ at: sendAt! })} while ${item.label} could act directly; it is now set to "Ask me first", so it was not sent. Approve to send it now, or reject it.`;
  const held: OutboxItem = { ...rest, expiresAt: new Date(Math.floor((now + OUTBOX_TTL_MS) / 1000) * 1000).toISOString(), error: why, triedAt: new Date(now).toISOString(), triedBy: "crossdrive" };
  await writeRow(held, "pending", row.path);
  await release(item.id);
  await appendAudit({ tool: "outbox_held", account: item.label, actor: "crossdrive", service: item.service, target: item.tool, summary: "held for the owner's approval: the account was lowered to Ask me first; nothing was sent", approvalId: item.id, scheduledFor: sendAt! });
  return true;
}

export interface DispatchResult {
  sent: { id: string; label: string; tool: string; auditId: string }[];
  failed: { id: string; label: string; tool: string; error: string }[];
  missed: { id: string; label: string; tool: string }[];
  /** Scheduled without the owner on a "Can act directly" account that is no longer there: moved back to pending. */
  held: { id: string; label: string; tool: string }[];
  /** Claimed by another tick, or already gone. */
  skipped: number;
  /** Due items left for the next tick (the time budget ran out). */
  remaining: number;
}

/**
 * One tick: list outbox/ once, mark late items missed, then send the scheduled items whose time has come, oldest
 * first, each claimed with its single-use marker so overlapping ticks cannot send twice. Stops taking new items after
 * `budgetMs`. The actor of each send is whoever approved it for its time.
 */
export async function dispatchDue(opts: { now?: Date; budgetMs?: number; clock?: () => number } = {}): Promise<DispatchResult> {
  const now = opts.now ?? new Date();
  const clock = opts.clock ?? Date.now;
  const started = clock();
  const budget = opts.budgetMs ?? TICK_BUDGET_MS;
  const graceMs = scheduleGraceMs();
  const result: DispatchResult = { sent: [], failed: [], missed: [], held: [], skipped: 0, remaining: 0 };
  const rows = await listOutbox();
  const late = rows.filter((r) => isLate(r, now, graceMs));
  const after = await sweepMissed(late, now, graceMs);
  for (const r of late) if (!after.some((a) => a.id === r.id && a.state !== "missed")) result.missed.push({ id: r.id, label: r.label, tool: r.tool });
  const due = rows
    .filter((r) => r.state === "scheduled" && r.sendAt && Date.parse(r.sendAt) <= now.getTime() && !isLate(r, now, graceMs))
    .sort((a, b) => a.sendAt!.localeCompare(b.sendAt!) || a.id.localeCompare(b.id));
  for (let i = 0; i < due.length; i++) {
    if (clock() - started > budget) {
      result.remaining = due.length - i;
      break;
    }
    const r = due[i]!;
    if (!(await claim(r.id, "dispatch", "crossdrive"))) {
      result.skipped++;
      continue;
    }
    // Re-read after the claim: another tick may have sent it (marker kept) or failed it (row moved) meanwhile.
    const item = (await getStore().read(r.path)) ? await readOutboxItem(r) : undefined;
    if (!item) {
      await release(r.id);
      result.skipped++;
      continue;
    }
    if (selfApproved(item) && (await heldForOwner(r, item))) {
      result.held.push({ id: r.id, label: r.label, tool: r.tool });
      continue;
    }
    try {
      const done = await sendClaimed(r, item, item.approvedBy ?? item.requestedBy, { scheduledFor: item.sendAt! });
      result.sent.push({ id: r.id, label: r.label, tool: r.tool, auditId: done.auditId });
    } catch (e) {
      result.failed.push({ id: r.id, label: r.label, tool: r.tool, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  }
  return result;
}
