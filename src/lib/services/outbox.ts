/**
 * The approval queue ("outbox") of the service kit. On an account at level "approve" a write tool's call is checked
 * (plan() runs, every refusal happens then) and stored here instead of being run; nothing reaches the service until
 * the owner approves the item on /outbox. Approving re-reads the account, re-runs plan() and then run() (execute.ts);
 * the audit entry names the admin as actor, who requested it and the approval id.
 *
 * Storage: one row per item in the TextStore,
 *   outbox/<label>/<id>~<service>~<tool>~<expires, Unix seconds>~<pending|failed|unknown>
 * The path holds only metadata (the id starts with the creation time). The row itself holds the tool arguments, which
 * include message and post text, so unlike the audit log it holds content: the whole item is encrypted with the
 * accounts key (AES-256-GCM, crypto.ts). A decision marker `outbox-used/<id>` is created with createIfAbsent before an
 * item is approved or rejected, so a double click or a second tab cannot send twice.
 *
 * A failed approval keeps the row. When it failed before any write request left the server (a refusal in plan(), an
 * expired token, a connection that never opened) the row is `failed` and may simply be approved again. When it failed
 * during or after a write request (a timeout after the service accepted the message) the row is `unknown`: the service
 * may have acted, so a plain approve is refused and only an explicit second confirmation sends it again.
 *
 * Approved, rejected and expired rows are removed: they are Crossdrive's own bookkeeping rows, never a user's file or
 * message, so removing them is not a delete in the sense of the "trash is the only delete" rule. The audit log keeps the
 * record (the executed write, outbox_reject, outbox_expired, each with approvalId).
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { appendAudit, readAudit } from "../audit";
import { encKey, isValidLabel } from "../config";
import { decryptJson, encryptJson } from "../crypto";
import { accountMode, accountProvider, getAccount, getStore, listTopOf } from "../store";
import { runWrite, SUMMARY_MAX, WriteFailure, type PlanText, type WriteDef } from "./execute";
import { redact } from "./http";
import { serviceById } from "./index";
import type { ServiceDef } from "./types";

export const OUTBOX_PREFIX = "outbox/";
export const OUTBOX_MARKER_PREFIX = "outbox-used/";
/** Largest stored item (the JSON of arguments, plan and metadata, before encryption). */
export const OUTBOX_MAX_ITEM_BYTES = 200_000;
/** Pending items per account; the next call is refused until the owner decides some. */
export const OUTBOX_MAX_PENDING = 50;
export const OUTBOX_TTL_MS = 7 * 86_400_000;

export type OutboxRowState = "pending" | "failed" | "unknown";
/** What the outbox tool reports: rows in the store are pending or failed; decided items come from the audit log. */
export type OutboxState = OutboxRowState | "approved" | "rejected" | "expired";

export interface OutboxItem {
  id: string;
  label: string;
  service: string;
  tool: string;
  /** The tool's arguments as validated at queueing time (without account and dryRun). Content: encrypted at rest. */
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
  /** The last approval attempt failed: what went wrong (credentials redacted), when, by whom. */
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
}

const ID_RE = /^(\d{8}T\d{9}Z)-[0-9a-f]{8}$/;
const ROW_RE = /^outbox\/([a-z][a-z0-9-]{0,23})\/(\d{8}T\d{9}Z-[0-9a-f]{8})~([a-z][a-z0-9]{1,19})~([a-z][a-z0-9_]{1,63})~(\d{1,12})~(pending|failed|unknown)$/;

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

export function outboxPath(i: Pick<OutboxItem, "id" | "label" | "service" | "tool" | "expiresAt">, state: OutboxRowState): string {
  return `${OUTBOX_PREFIX}${i.label}/${i.id}~${i.service}~${i.tool}~${Math.floor(Date.parse(i.expiresAt) / 1000)}~${state}`;
}

export function parseOutboxPath(path: string): OutboxIndex | undefined {
  const m = ROW_RE.exec(path);
  if (!m) return undefined;
  return { path, label: m[1]!, id: m[2]!, service: m[3]!, tool: m[4]!, expiresAt: new Date(Number(m[5]) * 1000).toISOString(), state: m[6] as OutboxRowState, createdAt: createdFromId(m[2]!) };
}

export function isExpired(i: Pick<OutboxIndex, "expiresAt">, now = new Date()): boolean {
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

export interface QueueInput {
  def: ServiceDef;
  tool: WriteDef;
  label: string;
  args: Record<string, unknown>;
  plan: PlanText;
  requestedBy: string;
  client?: string;
}

export interface Queued {
  queued: true;
  approvalId: string;
  account: string;
  service: string;
  wouldDo: string;
  details?: Record<string, unknown>;
  expiresAt: string;
  note: string;
}

/** Store one checked call for approval. Store cost: one listing of the account's folder and one write. */
export async function enqueue(q: QueueInput, now = new Date()): Promise<Queued> {
  const live = await sweepExpired(await listOutbox(q.label), now);
  if (live.length >= OUTBOX_MAX_PENDING) {
    throw new Error(`${q.label} already has ${live.length} items waiting for approval (the limit is ${OUTBOX_MAX_PENDING}). Nothing was queued. Ask the owner to approve or reject some on the Crossdrive outbox page (/outbox).`);
  }
  const id = newOutboxId(now);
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
    expiresAt: new Date(Math.floor((now.getTime() + OUTBOX_TTL_MS) / 1000) * 1000).toISOString(),
  };
  const bytes = Buffer.byteLength(JSON.stringify(item));
  if (bytes > OUTBOX_MAX_ITEM_BYTES) {
    throw new Error(`This call is too large to queue for approval (${Math.ceil(bytes / 1000)} KB; the limit is ${OUTBOX_MAX_ITEM_BYTES / 1000} KB). Nothing was queued. Shorten the text or split it.`);
  }
  await getStore().write(outboxPath(item, "pending"), encryptJson(item, encKey()));
  return {
    queued: true,
    approvalId: id,
    account: q.label,
    service: q.def.id,
    wouldDo: item.summary,
    ...(item.details ? { details: item.details } : {}),
    expiresAt: item.expiresAt,
    note: `Nothing was sent yet. ${q.label} is set to "Ask me first": tell the user that this is waiting for their approval on the Crossdrive outbox page (/outbox). It expires unapproved at ${item.expiresAt}. The outbox tool shows its state.`,
  };
}

async function findRow(label: string, id: string): Promise<OutboxIndex | undefined> {
  if (!isValidLabel(label) || !isOutboxId(id)) return undefined;
  return (await listOutbox(label)).find((r) => r.id === id);
}

/** Create the decision marker. False when another approve or reject got there first. */
async function claim(id: string, action: "approve" | "reject", admin: string): Promise<boolean> {
  const store = getStore();
  const path = `${OUTBOX_MARKER_PREFIX}${id}`;
  const text = JSON.stringify({ action, by: admin, at: new Date().toISOString() });
  if (store.createIfAbsent) return store.createIfAbsent(path, text);
  if ((await store.read(path)) !== null) return false;
  await store.write(path, text);
  return true;
}

async function release(id: string): Promise<void> {
  const store = getStore();
  if (store.remove) await store.remove(`${OUTBOX_MARKER_PREFIX}${id}`);
}

export class OutboxError extends Error {}

const GONE = "This item is no longer waiting: it was approved, rejected or expired already (another tab, or a double click). Nothing more was sent.";

export interface Approved {
  id: string;
  label: string;
  tool: string;
  summary: string;
  auditId: string;
}

export const UNKNOWN_OUTCOME =
  "may have been sent: the request reached the service, but Crossdrive did not get a clear answer. Check the service before retrying; sending again could send it twice.";

/**
 * Approve one item: claim it, re-read the account fresh, re-check, plan, run, audit, remove the row. A failure after
 * the claim releases it and keeps the row with the error: state failed (nothing was sent; approve again) or unknown
 * (a write request had left; approving again needs `confirmUnknown`). Store cost on success: one listing, two reads
 * (row, account), the marker, the audit entry and the removal.
 */
export async function approveItem(label: string, id: string, admin: string, opts: { now?: Date; confirmUnknown?: boolean } = {}): Promise<Approved> {
  const now = opts.now ?? new Date();
  const row = await findRow(label, id);
  if (!row) throw new OutboxError(GONE);
  if (isExpired(row, now)) {
    await sweepExpired([row], now);
    throw new OutboxError("This item expired before it was approved; nothing was sent. Ask the AI client to prepare it again if it is still wanted.");
  }
  const item = await readOutboxItem(row);
  if (!item) throw new OutboxError(GONE);
  if (row.state === "unknown" && !opts.confirmUnknown) {
    throw new OutboxError("The last try of this item may have been sent already. Check the service before you send it again, then use \"Send again anyway\"; or reject it. Nothing was sent now.");
  }
  if (!(await claim(id, "approve", admin))) throw new OutboxError(GONE);
  let secrets: string[] = [];
  try {
    const def = serviceById(item.service);
    const tool = def?.tools.find((t): t is WriteDef => t.name === item.tool && t.level === "write");
    if (!def || !tool) throw new Error(`${item.tool} is no longer offered by this server; reject the item.`);
    const account = await getAccount(label, { fresh: true }).catch(() => {
      throw new Error(`"${label}" is no longer connected; nothing was sent. Reject the item.`);
    });
    secrets = [...Object.values(account.secrets ?? {}), account.refresh_token].filter(Boolean);
    if (accountProvider(account) !== item.service) throw new Error(`"${label}" is now a different service's account; nothing was sent. Reject the item.`);
    if (accountMode(account) === "read") throw new Error(`"${label}" is back at Read only, so nothing can be sent from it. Raise it to "Ask me first" on /connect to approve, or reject the item.`);
    const args = z.object(tool.input).parse(item.args) as Record<string, unknown>;
    const done = await runWrite(def, tool, account, args, { actor: admin, requestedBy: item.requestedBy, approvalId: item.id });
    await removeRow(row.path);
    return { id, label, tool: item.tool, summary: done.plan.summary, auditId: done.auditId };
  } catch (e) {
    const msg = redact(e instanceof Error ? e.message : String(e), secrets).slice(0, 600);
    // Once uncertain, always uncertain: an earlier try may have been sent even if this one failed before writing.
    const uncertain = (e instanceof WriteFailure && e.writeAttempted) || row.state === "unknown";
    const { uncertain: _was, ...rest } = item;
    void _was;
    const failed: OutboxItem = { ...rest, error: msg, triedAt: new Date().toISOString(), triedBy: admin, ...(uncertain ? { uncertain: true } : {}) };
    const next = outboxPath(failed, uncertain ? "unknown" : "failed");
    await getStore().write(next, encryptJson(failed, encKey()));
    if (next !== row.path) await removeRow(row.path);
    await release(id);
    throw new OutboxError(uncertain ? `This ${UNKNOWN_OUTCOME} (${msg})` : `Not sent: ${msg}`);
  }
}

/** Reject one item: nothing is sent; the row is removed and the rejection audited. */
export async function rejectItem(label: string, id: string, admin: string): Promise<{ tool: string }> {
  const row = await findRow(label, id);
  if (!row) throw new OutboxError(GONE);
  if (!(await claim(id, "reject", admin))) throw new OutboxError(GONE);
  await removeRow(row.path);
  await appendAudit({ tool: "outbox_reject", account: row.label, actor: admin, service: row.service, target: row.tool, summary: "rejected; nothing was sent", approvalId: row.id });
  return { tool: row.tool };
}

/** Reject every item of one account. Returns how many were rejected. */
export async function rejectAll(label: string, admin: string): Promise<number> {
  if (!isValidLabel(label)) throw new OutboxError(`Invalid label "${label}".`);
  let n = 0;
  for (const row of await listOutbox(label)) {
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

/** Everything waiting, decrypted, for the admin page. Expired rows are swept first. */
export async function pendingForAdmin(now = new Date()): Promise<PendingView[]> {
  const live = await sweepExpired(await listOutbox(), now);
  const out: PendingView[] = [];
  for (const r of live) {
    const item = await readOutboxItem(r);
    if (item) out.push({ ...r, item });
  }
  return out;
}

/** Count of rows waiting (one listing), for the /connect tile. Expired rows are not counted. */
export async function pendingCount(now = new Date()): Promise<number> {
  return (await listOutbox()).filter((r) => !isExpired(r, now)).length;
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
  decidedAt?: string;
  requestedBy?: string;
  error?: string;
  auditId?: string;
}

/**
 * The outbox tool's view: rows still in the store (pending or failed, expired ones reported as expired) and items
 * decided recently (from the last `recent` audit entries). Never the arguments of an item.
 */
export async function outboxOverview(opts: { account?: string; recent?: number } = {}, now = new Date()): Promise<OutboxEntry[]> {
  const rows = await listOutbox(opts.account);
  const out: OutboxEntry[] = [];
  for (const r of rows) {
    const item = await readOutboxItem(r).catch(() => undefined);
    out.push({
      approvalId: r.id,
      account: r.label,
      service: r.service,
      tool: r.tool,
      summary: (item?.summary ?? r.tool).slice(0, SUMMARY_MAX),
      state: isExpired(r, now) ? "expired" : r.state,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      ...(item?.requestedBy ? { requestedBy: item.requestedBy } : {}),
      ...(r.state !== "pending" && item?.error ? { error: item.error.slice(0, SUMMARY_MAX) } : {}),
    });
  }
  for (const e of await readAudit(opts.recent ?? 30)) {
    if (!e.approvalId || (opts.account && e.account !== opts.account)) continue;
    const state: OutboxState = e.tool === "outbox_reject" ? "rejected" : e.tool === "outbox_expired" ? "expired" : "approved";
    out.push({
      approvalId: e.approvalId,
      account: e.account,
      service: e.service ?? "",
      tool: state === "approved" ? e.tool : (e.target ?? ""),
      summary: (e.summary ?? "").slice(0, SUMMARY_MAX),
      state,
      decidedAt: e.ts,
      ...(e.requestedBy ? { requestedBy: e.requestedBy } : {}),
      ...(state === "approved" ? { auditId: e.id } : {}),
    });
  }
  return out;
}
