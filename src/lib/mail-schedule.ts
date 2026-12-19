/**
 * Scheduled mail: "send this at 09:30". A scheduled mail is a real provider draft first (Gmail, Outlook or Hostinger draft,
 * created through compose/createDraft, so the owner sees it in the Drafts folder and may edit, send or discard it), plus
 * one small encrypted row in the store that says which draft goes out when. The row never holds the body or the
 * subject; it holds the draft id, the time and the recipients (encrypted, for the record; the allow-list is checked
 * against the draft's current headers at send time).
 *
 * The same outside timer as the service kit (services/schedule.ts: CRON_SECRET, Supabase store, /api/cron/dispatch)
 * fires it: the route calls the kit's dispatchDue and then dispatchDueMail here, in the time left. At its time the
 * dispatcher re-reads the account (mail mode must still be `send`; read-only, `draft` or `off` fail the row), re-reads
 * the draft (gone, sent or discarded by the owner: the row becomes `gone`, nothing is sent), re-checks the recipient
 * allow-list, then sends the draft by id (Gmail drafts.send, Outlook messages/{id}/send) and audits it like mail_send.
 * A row more than the grace period late becomes `missed`; the draft stays where it is.
 *
 * Storage: `mailsched/<label>/<id>~<state>~<sendAt, Unix seconds>` (encrypted JSON, AES-256-GCM with the accounts key);
 * states scheduled, missed, failed, unknown (the send request left but the answer was unclear: check Sent) and gone.
 * Sent and cancelled rows are removed (Crossdrive's own bookkeeping, not mail: not a delete in the trash-only sense);
 * finished rows are pruned a week after their time. Single-use markers `mailsched-used/<id>` (createIfAbsent) make
 * sure a row is sent, marked missed or cancelled at most once, even with overlapping ticks.
 */
import { randomBytes } from "node:crypto";
import { assertRecipientsAllowed } from "./access";
import { appendAudit } from "./audit";
import { encKey } from "./config";
import { decryptJson, encryptJson } from "./crypto";
import { parseAddressList } from "./gmail";
import { hostingerWebLink } from "./hostinger";
import { gmailWebLink, mailCtxFor, type MailCtx } from "./mail";
import { outlookWebLink } from "./outlook";
import { parseSendAt, scheduleGraceMs, schedulingProblem, TICK_BUDGET_MS, type SendAt } from "./services/schedule";
import { accountProvider, getStore, listTopOf, loadAccounts } from "./store";

export const MAIL_SCHEDULE_PREFIX = "mailsched/";
export const MAIL_SCHEDULE_MARKER_PREFIX = "mailsched-used/";
/** Scheduled mails waiting per account. */
export const MAIL_SCHEDULE_MAX_PER_ACCOUNT = 1000;
/** Finished rows (missed, failed, unknown, gone) stay this long after their time for the owner to see, then go. */
export const MAIL_SCHEDULE_KEEP_MS = 7 * 86_400_000;

export type MailScheduleState = "scheduled" | "missed" | "failed" | "unknown" | "gone";

export interface MailScheduleItem {
  id: string;
  label: string;
  draftId: string;
  threadId?: string;
  /** UTC, and as given (with its offset). */
  sendAt: string;
  sendAtGiven?: string;
  /** To/Cc/Bcc when scheduled (encrypted at rest; the allow-list is re-checked on the draft's headers at send time). */
  recipients: string[];
  /** The tool that scheduled it (mail_send, mail_reply, mail_forward, mail_merge). */
  tool: string;
  mergeId?: string;
  requestedBy: string;
  createdAt: string;
  /** Not sent: when and why. */
  finishedAt?: string;
  why?: string;
}

export interface MailScheduleIndex {
  path: string;
  id: string;
  label: string;
  state: MailScheduleState;
  sendAt: string;
}

const ROW_RE = /^mailsched\/([a-z][a-z0-9-]{0,23})\/(\d{8}T\d{9}Z-[0-9a-f]{8})~(scheduled|missed|failed|unknown|gone)~(\d{1,12})$/;
const ID_RE = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;
const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);

export function newScheduleId(at = new Date()): string {
  return `${at.toISOString().replace(/[-:.]/g, "")}-${randomBytes(4).toString("hex")}`;
}

function idCreatedMs(id: string): number {
  const c = id.slice(0, 18);
  return Date.parse(`${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}T${c.slice(9, 11)}:${c.slice(11, 13)}:${c.slice(13, 15)}.${c.slice(15, 18)}Z`);
}

export function mailSchedulePath(i: Pick<MailScheduleItem, "label" | "id" | "sendAt">, state: MailScheduleState): string {
  return `${MAIL_SCHEDULE_PREFIX}${i.label}/${i.id}~${state}~${secs(i.sendAt)}`;
}

export function parseMailSchedulePath(path: string): MailScheduleIndex | undefined {
  const m = ROW_RE.exec(path);
  if (!m) return undefined;
  return { path, label: m[1]!, id: m[2]!, state: m[3] as MailScheduleState, sendAt: new Date(Number(m[4]) * 1000).toISOString() };
}

/** Rows under mailsched/ (one listing), earliest time first. */
export async function listMailSchedules(label?: string): Promise<MailScheduleIndex[]> {
  const store = getStore();
  const paths = label ? (await listTopOf(store, `${MAIL_SCHEDULE_PREFIX}${label}/`)).files : await store.listPaths(MAIL_SCHEDULE_PREFIX);
  return paths
    .map(parseMailSchedulePath)
    .filter((x): x is MailScheduleIndex => x !== undefined && (!label || x.label === label))
    .sort((a, b) => a.sendAt.localeCompare(b.sendAt) || a.id.localeCompare(b.id));
}

export async function readMailSchedule(i: MailScheduleIndex): Promise<MailScheduleItem | undefined> {
  const text = await getStore().read(i.path);
  return text ? decryptJson<MailScheduleItem>(text, encKey()) : undefined;
}

async function removeRow(path: string): Promise<void> {
  const store = getStore();
  if (store.remove) await store.remove(path);
  else await store.write(path, "");
}

async function writeRow(item: MailScheduleItem, state: MailScheduleState, replaces?: string): Promise<void> {
  const next = mailSchedulePath(item, state);
  await getStore().write(next, encryptJson(item, encKey()));
  if (replaces && replaces !== next) await removeRow(replaces);
}

async function claim(id: string, action: string): Promise<boolean> {
  const store = getStore();
  const path = `${MAIL_SCHEDULE_MARKER_PREFIX}${id}`;
  const text = JSON.stringify({ action, at: new Date().toISOString() });
  if (store.createIfAbsent) return store.createIfAbsent(path, text);
  if (await store.read(path)) return false;
  await store.write(path, text);
  return true;
}

/** Throws (in words, with the way out) when sendAt cannot be accepted here; else the parsed time. */
export function checkSendAt(value: string, now = new Date()): SendAt {
  const problem = schedulingProblem();
  if (problem) throw new Error(`${problem} Nothing was scheduled.`);
  return parseSendAt(value, now);
}

export interface ScheduleInput {
  draftId: string;
  threadId?: string;
  sendAt: SendAt;
  recipients: string[];
  tool: string;
  actor: string;
  /** For the audit entry only (never stored in the row). A merge passes its subject template. */
  subject: string;
  mergeId?: string;
  /** Rows already waiting for this account, when the caller counted them (a merge counts once, not per message). */
  waiting?: number;
}

export interface Scheduled {
  scheduleId: string;
  draftId: string;
  sendAt: string;
  sendAtGiven: string;
  auditId: string;
}

/** Store the schedule for a draft that already exists. Audited as mail_schedule (recipients, subject, ids, time). */
export async function scheduleDraft(c: MailCtx, s: ScheduleInput, now = new Date()): Promise<Scheduled> {
  const waiting = s.waiting ?? (await listMailSchedules(c.account.label)).filter((r) => r.state === "scheduled").length;
  if (waiting >= MAIL_SCHEDULE_MAX_PER_ACCOUNT) {
    throw new Error(`${c.account.label} already has ${waiting} scheduled mails (at most ${MAIL_SCHEDULE_MAX_PER_ACCOUNT}). Wait for some to go out or cancel some with mail_unschedule. The draft ${s.draftId} was kept.`);
  }
  const item: MailScheduleItem = {
    id: newScheduleId(now),
    label: c.account.label,
    draftId: s.draftId,
    ...(s.threadId ? { threadId: s.threadId } : {}),
    sendAt: s.sendAt.at,
    sendAtGiven: s.sendAt.given,
    recipients: s.recipients,
    tool: s.tool,
    ...(s.mergeId ? { mergeId: s.mergeId } : {}),
    requestedBy: s.actor,
    createdAt: now.toISOString(),
  };
  await writeRow(item, "scheduled");
  const entry = await appendAudit({
    tool: "mail_schedule",
    account: c.account.label,
    actor: s.actor,
    recipients: s.recipients,
    subject: s.subject,
    draftId: s.draftId,
    ...(s.threadId ? { threadId: s.threadId } : {}),
    scheduleId: item.id,
    scheduledFor: item.sendAt,
    note: `scheduled by ${s.tool}`,
    ...(s.mergeId ? { mergeId: s.mergeId } : {}),
  });
  return { scheduleId: item.id, draftId: s.draftId, sendAt: item.sendAt, sendAtGiven: s.sendAt.given, auditId: entry.id };
}

// ---- listing and cancelling ------------------------------------------------------

export interface MailScheduleView {
  scheduleId: string;
  account: string;
  draftId: string;
  sendAt: string;
  sendAtGiven?: string;
  state: MailScheduleState;
  recipients: number;
  tool: string;
  mergeId?: string;
  why?: string;
  webLink?: string;
}

function draftsLink(provider: string, email: string, threadId?: string): string | undefined {
  if (!email) return undefined;
  if (provider === "hostinger") return hostingerWebLink();
  return provider === "microsoft" ? outlookWebLink(email, "drafts") : gmailWebLink(email, threadId, "drafts");
}

/** Scheduled mails (and those that did not go out), earliest first; no subject or body (the row has none). */
export async function mailScheduleOverview(label?: string, limit = 200): Promise<{ items: MailScheduleView[]; total: number }> {
  const rows = await listMailSchedules(label);
  const accounts = new Map((await loadAccounts().catch(() => [])).map((a) => [a.label, a]));
  const items: MailScheduleView[] = [];
  for (const r of rows.slice(0, limit)) {
    const it = await readMailSchedule(r).catch(() => undefined);
    if (!it) continue;
    const a = accounts.get(r.label);
    const link = a ? draftsLink(accountProvider(a), a.email, it.threadId) : undefined;
    items.push({
      scheduleId: r.id,
      account: r.label,
      draftId: it.draftId,
      sendAt: it.sendAt,
      ...(it.sendAtGiven ? { sendAtGiven: it.sendAtGiven } : {}),
      state: r.state,
      recipients: it.recipients.length,
      tool: it.tool,
      ...(it.mergeId ? { mergeId: it.mergeId } : {}),
      ...(it.why ? { why: it.why } : {}),
      ...(link ? { webLink: link } : {}),
    });
  }
  return { items, total: rows.length };
}

/**
 * A replaced draft can have a new id (Outlook files a new draft, Hostinger gives a new UID): point the label's waiting
 * schedules for the old draft at the new one, with its current recipients. Returns the schedule ids changed.
 */
export async function repointMailSchedules(label: string, fromDraftId: string, toDraftId: string, recipients: string[]): Promise<string[]> {
  if (fromDraftId === toDraftId) return [];
  const moved: string[] = [];
  for (const row of await listMailSchedules(label)) {
    if (row.state !== "scheduled") continue;
    const item = await readMailSchedule(row);
    if (!item || item.draftId !== fromDraftId) continue;
    await writeRow({ ...item, draftId: toDraftId, recipients }, "scheduled", row.path);
    moved.push(item.id);
  }
  return moved;
}

export class MailScheduleError extends Error {}

/**
 * Remove a schedule; the draft stays a draft. A waiting row is claimed first so a tick cannot send it meanwhile; a row
 * that already did not go out (missed, failed, unknown, gone) is simply dismissed. Audited as mail_unschedule.
 */
export async function cancelMailSchedule(label: string, scheduleId: string, actor: string, dryRun = false) {
  if (!ID_RE.test(scheduleId)) throw new MailScheduleError(`"${scheduleId.slice(0, 40)}" is not a schedule id (see mail_scheduled).`);
  const row = (await listMailSchedules(label)).find((r) => r.id === scheduleId);
  if (!row) throw new MailScheduleError(`No schedule ${scheduleId} for ${label}: it was sent, cancelled or never existed (see mail_scheduled and the audit log). Nothing was changed.`);
  const item = await readMailSchedule(row);
  if (!item) throw new MailScheduleError(`Schedule ${scheduleId} for ${label} is gone. Nothing was changed.`);
  const base = { account: label, scheduleId, draftId: item.draftId, sendAt: item.sendAt, state: row.state };
  if (dryRun) return { dryRun: true, ...base, wouldRemove: true, draftKept: true };
  if (row.state === "scheduled" && !(await claim(scheduleId, "cancel"))) {
    throw new MailScheduleError(`Schedule ${scheduleId} is being sent or was just handled by another request; check mail_scheduled and the Sent folder. Nothing was changed.`);
  }
  await removeRow(row.path);
  const entry = await appendAudit({
    tool: "mail_unschedule",
    account: label,
    actor,
    draftId: item.draftId,
    scheduleId,
    scheduledFor: item.sendAt,
    recipients: item.recipients,
    summary: row.state === "scheduled" ? "schedule cancelled; the draft was kept" : `dismissed a ${row.state} schedule; the draft was kept`,
  });
  return { ...base, cancelled: true, draftKept: true, auditId: entry.id };
}

/** Scheduled and missed counts, for the scheduler health check. */
export async function mailScheduleCounts(): Promise<{ scheduled: number; missed: number }> {
  const rows = await listMailSchedules();
  return { scheduled: rows.filter((r) => r.state === "scheduled").length, missed: rows.filter((r) => r.state === "missed").length };
}

// ---- the dispatcher ----------------------------------------------------------------

export interface MailDispatchResult {
  sent: { scheduleId: string; account: string; draftId: string; messageId: string; auditId: string }[];
  failed: { scheduleId: string; account: string; error: string }[];
  unknown: { scheduleId: string; account: string; error: string }[];
  gone: { scheduleId: string; account: string }[];
  missed: { scheduleId: string; account: string }[];
  skipped: number;
  remaining: number;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const statusOf = (e: unknown) => (e && typeof e === "object" && "status" in e && typeof (e as { status: unknown }).status === "number" ? (e as { status: number }).status : undefined);
/** The draft no longer exists as a draft: sent or deleted by the owner (404), or (Outlook) now a sent message. */
const isGone = (e: unknown) => statusOf(e) === 404 || /is not a draft/.test(message(e));

async function finish(r: MailScheduleIndex, item: MailScheduleItem, state: Exclude<MailScheduleState, "scheduled">, why: string, now: Date): Promise<void> {
  await writeRow({ ...item, finishedAt: now.toISOString(), why }, state, r.path);
  await appendAudit({
    tool: `mail_schedule_${state}`,
    account: item.label,
    actor: "crossdrive",
    requestedBy: item.requestedBy,
    draftId: item.draftId,
    scheduleId: item.id,
    scheduledFor: item.sendAt,
    summary: why.slice(0, 300),
  });
}

async function sendOne(r: MailScheduleIndex, item: MailScheduleItem, now: Date, out: MailDispatchResult): Promise<void> {
  let c: MailCtx;
  try {
    c = await mailCtxFor(item.label, "send");
  } catch (e) {
    await finish(r, item, "failed", `not sent: ${message(e)}`, now);
    out.failed.push({ scheduleId: item.id, account: item.label, error: message(e) });
    return;
  }
  let recipients: string[];
  let subject: string;
  try {
    const d = await c.client.getDraft(item.draftId);
    if (d.message.labelIds?.includes("TRASH")) {
      await finish(r, item, "gone", "the draft was discarded (it is in Trash); nothing was sent", now);
      out.gone.push({ scheduleId: item.id, account: item.label });
      return;
    }
    const h = (n: string) => d.message.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value;
    recipients = ["to", "cc", "bcc"].flatMap((n) => parseAddressList(h(n)));
    subject = item.mergeId ? `(mail merge ${item.mergeId})` : (h("subject") ?? "");
  } catch (e) {
    if (isGone(e)) {
      await finish(r, item, "gone", "the draft no longer exists (sent or deleted in the mail app); nothing was sent", now);
      out.gone.push({ scheduleId: item.id, account: item.label });
    } else {
      await finish(r, item, "failed", `not sent: could not read the draft: ${message(e)}`, now);
      out.failed.push({ scheduleId: item.id, account: item.label, error: message(e) });
    }
    return;
  }
  try {
    if (recipients.length === 0) throw new Error("the draft has no recipients");
    assertRecipientsAllowed(recipients);
  } catch (e) {
    await finish(r, item, "failed", `not sent: ${message(e)}`, now);
    out.failed.push({ scheduleId: item.id, account: item.label, error: message(e) });
    return;
  }
  let sent: { id: string; threadId?: string };
  try {
    sent = await c.client.sendDraft(item.draftId);
  } catch (e) {
    const st = statusOf(e);
    if (isGone(e)) {
      await finish(r, item, "gone", "the draft no longer exists (sent or deleted in the mail app); nothing was sent", now);
      out.gone.push({ scheduleId: item.id, account: item.label });
    } else if (st !== undefined && st >= 400 && st < 500) {
      await finish(r, item, "failed", `not sent: ${message(e)}`, now);
      out.failed.push({ scheduleId: item.id, account: item.label, error: message(e) });
    } else {
      await finish(r, item, "unknown", `the send request left but the answer was unclear (${message(e)}); check the Sent folder before sending the draft yourself`, now);
      out.unknown.push({ scheduleId: item.id, account: item.label, error: message(e) });
    }
    return;
  }
  await removeRow(r.path);
  const entry = await appendAudit({
    tool: "mail_send",
    account: item.label,
    actor: "crossdrive",
    requestedBy: item.requestedBy,
    recipients,
    subject,
    attachments: [],
    draftId: item.draftId,
    messageId: sent.id,
    ...(sent.threadId ? { threadId: sent.threadId } : {}),
    scheduleId: item.id,
    scheduledFor: item.sendAt,
    ...(item.mergeId ? { mergeId: item.mergeId } : {}),
  });
  out.sent.push({ scheduleId: item.id, account: item.label, draftId: item.draftId, messageId: sent.id, auditId: entry.id });
}

/**
 * One tick for scheduled mail: one listing of mailsched/, late rows marked missed (draft left in place), due rows
 * sent oldest first, each claimed with its single-use marker. Stops taking rows after `budgetMs`. Finished rows a week
 * past their time and markers older than the longest schedule are pruned.
 */
export async function dispatchDueMail(opts: { now?: Date; budgetMs?: number; clock?: () => number } = {}): Promise<MailDispatchResult> {
  const now = opts.now ?? new Date();
  const clock = opts.clock ?? Date.now;
  const started = clock();
  const budget = opts.budgetMs ?? TICK_BUDGET_MS;
  const grace = scheduleGraceMs();
  const out: MailDispatchResult = { sent: [], failed: [], unknown: [], gone: [], missed: [], skipped: 0, remaining: 0 };
  const rows = await listMailSchedules();
  for (const r of rows) {
    if (r.state !== "scheduled" && now.getTime() - Date.parse(r.sendAt) > MAIL_SCHEDULE_KEEP_MS) await removeRow(r.path).catch(() => undefined);
  }
  const due = rows.filter((r) => r.state === "scheduled" && Date.parse(r.sendAt) <= now.getTime());
  for (let i = 0; i < due.length; i++) {
    if (clock() - started > budget) {
      out.remaining = due.length - i;
      break;
    }
    const r = due[i]!;
    const late = now.getTime() - Date.parse(r.sendAt) > grace;
    if (!(await claim(r.id, late ? "missed" : "dispatch"))) {
      out.skipped++;
      continue;
    }
    const item = (await getStore().read(r.path)) ? await readMailSchedule(r) : undefined;
    if (!item) {
      out.skipped++;
      continue;
    }
    if (late) {
      await finish(r, item, "missed", `the timer did not run within ${Math.round(grace / 360_000) / 10} hours of its time; nothing was sent and the draft was left in place`, now);
      out.missed.push({ scheduleId: r.id, account: r.label });
      continue;
    }
    await sendOne(r, item, now, out);
  }
  const store = getStore();
  if (store.remove) {
    const cutoff = now.getTime() - 62 * 86_400_000;
    for (const p of await store.listPaths(MAIL_SCHEDULE_MARKER_PREFIX)) {
      const id = p.slice(MAIL_SCHEDULE_MARKER_PREFIX.length);
      if (ID_RE.test(id) && idCreatedMs(id) < cutoff) await store.remove(p).catch(() => undefined);
    }
  }
  return out;
}

