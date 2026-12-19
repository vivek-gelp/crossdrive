/**
 * `mail_followups`: threads awaiting a reply. Per account (all mail-enabled Gmail, Outlook and Hostinger accounts in parallel, or
 * one): threads with mail sent in the last `withinDays` days whose newest message is from the account itself (its
 * address or a send-as alias), sent at least `olderThanDays` ago, so nobody has answered since. Gmail: one
 * `in:sent newer_than:Nd` thread search, then each thread's headers (format=metadata). Outlook: Sent Items since
 * that day, then each conversation's headers. Hostinger: the Sent folder since that day, then the conversation around
 * each sent message (looked up by Message-ID / References; several calls each, so a long withinDays is slow). At most MAX_THREADS_PER_ACCOUNT threads are examined per account
 * (examinedCapped=true when the cap was reached), each account has FOLLOWUP_TIMEOUT_MS, and a failing account is
 * reported in errors with partial=true. Read-only; subjects are content and the tool wraps them as untrusted.
 */
import { extractEmail, header, parseAddressList, type GmailMessage, type GmailThread } from "./gmail";
import { withTimeout } from "./find";
import { HostingerMailClient } from "./hostinger";
import { mailCtxFor, mailWebLink, sendAsList, type MailCtx } from "./mail";
import { OutlookClient } from "./outlook";
import { accountMail, accountProvider, loadAccounts, mailGranted } from "./store";

export const FOLLOWUP_TIMEOUT_MS = 20_000;
export const MAX_THREADS_PER_ACCOUNT = 100;
export const FOLLOWUP_MAX_OLDER_THAN = 60;
export const FOLLOWUP_MAX_WITHIN = 90;
/** Recipients shown per thread. */
const TO_SHOWN = 3;
const DAY_MS = 86_400_000;
/** Labels of messages that do not count as part of the conversation. */
const IGNORED_LABELS = ["DRAFT", "TRASH", "SPAM"];
/** Mailboxes that never answer: noreply, no-reply, donotreply, notifications, mailer-daemon, bounces. */
const AUTOMATED_RE = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|notify|mailer-daemon|postmaster|bounces?)(?:[-+_.].*)?@/i;

export interface FollowupArgs {
  account?: string;
  olderThanDays: number;
  withinDays: number;
  query?: string;
  excludeAutomated: boolean;
  limit: number;
}

export interface Followup {
  account: string;
  threadId: string;
  subject: string;
  /** First recipients (To, then Cc) of the last message. */
  to: string[];
  toCount: number;
  lastSentAt: string;
  daysWaiting: number;
  messageCount: number;
  webLink: string;
}

export interface FollowupResult {
  followups: Followup[];
  accounts: { account: string; examined: number; found: number; examinedCapped?: boolean }[];
  errors: { account: string; error: string }[];
  skipped: { account: string; reason: string }[];
  partial: boolean;
  /** More matches than limit; the oldest-waiting ones are returned. */
  truncated?: boolean;
}

export function isAutomatedAddress(addr: string): boolean {
  return AUTOMATED_RE.test(extractEmail(addr));
}

function msgTime(m: GmailMessage): number {
  const n = Number(m.internalDate);
  if (Number.isFinite(n) && n > 0) return n;
  const d = Date.parse(header(m.payload, "Date") ?? "");
  return Number.isFinite(d) ? d : 0;
}

/**
 * Pure: the thread as a follow-up, or undefined. `me` holds the account's lower-cased addresses (address and aliases).
 * The newest message that is not a draft, in Trash or Spam must be from `me`, sent within [now - withinDays,
 * now - olderThanDays], and (with excludeAutomated) have at least one recipient that is neither automated nor `me`.
 */
export function followupOf(
  t: GmailThread,
  me: ReadonlySet<string>,
  opts: { olderThanDays: number; withinDays: number; excludeAutomated: boolean; now: number },
): Omit<Followup, "account" | "webLink"> | undefined {
  const ms = (t.messages ?? []).filter((m) => !(m.labelIds ?? []).some((l) => IGNORED_LABELS.includes(l))).sort((a, b) => msgTime(a) - msgTime(b));
  const last = ms.at(-1);
  if (!last) return undefined;
  const from = extractEmail(header(last.payload, "From") ?? "");
  if (!me.has(from)) return undefined;
  const at = msgTime(last);
  if (!at) return undefined;
  if (at > opts.now - opts.olderThanDays * DAY_MS || at < opts.now - opts.withinDays * DAY_MS) return undefined;
  const recipients = [...parseAddressList(header(last.payload, "To")), ...parseAddressList(header(last.payload, "Cc"))];
  const others = recipients.filter((r) => !me.has(extractEmail(r)));
  // A note to oneself awaits nobody.
  if (others.length === 0) return undefined;
  if (opts.excludeAutomated && others.every(isAutomatedAddress)) return undefined;
  return {
    threadId: t.id,
    subject: header(last.payload, "Subject") ?? "",
    to: others.slice(0, TO_SHOWN),
    toCount: others.length,
    lastSentAt: new Date(at).toISOString(),
    daysWaiting: Math.floor((opts.now - at) / DAY_MS),
    messageCount: ms.length,
  };
}

/** The account's own addresses: its address plus accepted send-as aliases (Gmail); a failed alias lookup keeps the address alone. */
async function myAddresses(c: MailCtx): Promise<Set<string>> {
  const me = new Set([c.email]);
  try {
    for (const s of await sendAsList(c)) if (s.isPrimary || s.verificationStatus === "accepted") me.add(s.sendAsEmail.toLowerCase());
  } catch {
    /* the address alone */
  }
  return me;
}

async function threadIds(c: MailCtx, a: FollowupArgs, now: number): Promise<string[]> {
  if (c.client instanceof OutlookClient) {
    return c.client.listSentConversations({ since: new Date(now - a.withinDays * DAY_MS), max: MAX_THREADS_PER_ACCOUNT, query: a.query });
  }
  if (c.client instanceof HostingerMailClient) {
    return c.client.listSentMessages({ since: new Date(now - a.withinDays * DAY_MS), max: MAX_THREADS_PER_ACCOUNT, query: a.query });
  }
  const q = `in:sent newer_than:${a.withinDays}d${a.query ? ` ${a.query}` : ""}`;
  const page = await c.client.listThreads({ q, maxResults: MAX_THREADS_PER_ACCOUNT });
  return (page.threads ?? []).map((t) => t.id).slice(0, MAX_THREADS_PER_ACCOUNT);
}

async function forAccount(label: string, a: FollowupArgs, now: number) {
  const c = await mailCtxFor(label);
  const [me, ids] = await Promise.all([myAddresses(c), threadIds(c, a, now)]);
  const found: Followup[] = [];
  // Hostinger lists sent messages, not threads: two of one conversation give the same thread, reported once.
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i += 10) {
    const chunk = await Promise.all(ids.slice(i, i + 10).map((id) => c.client.getThread(id, "metadata")));
    for (const t of chunk) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      const f = followupOf(t, me, { ...a, now });
      if (f) found.push({ account: label, ...f, webLink: mailWebLink(c, t.id) });
    }
  }
  return { found, examined: ids.length, capped: ids.length >= MAX_THREADS_PER_ACCOUNT };
}

export async function findFollowups(a: FollowupArgs, opts: { now?: number; timeoutMs?: number } = {}): Promise<FollowupResult> {
  const now = opts.now ?? Date.now();
  const skipped: FollowupResult["skipped"] = [];
  let labels: string[];
  if (a.account) labels = [a.account];
  else {
    labels = [];
    for (const acc of await loadAccounts()) {
      const p = accountProvider(acc);
      if (p !== "google" && p !== "microsoft" && p !== "hostinger") continue;
      if (accountMail(acc) === "off") skipped.push({ account: acc.label, reason: "mail is turned off for this account" });
      else if (!mailGranted(acc)) skipped.push({ account: acc.label, reason: p === "microsoft" ? "Outlook mail not granted" : "Gmail not granted" });
      else labels.push(acc.label);
    }
  }
  const settled = await Promise.allSettled(labels.map((l) => withTimeout(forAccount(l, a, now), opts.timeoutMs ?? FOLLOWUP_TIMEOUT_MS, `${l}`)));
  const followups: Followup[] = [];
  const accounts: FollowupResult["accounts"] = [];
  const errors: FollowupResult["errors"] = [];
  settled.forEach((s, i) => {
    const account = labels[i]!;
    if (s.status === "rejected") {
      errors.push({ account, error: s.reason instanceof Error ? s.reason.message : String(s.reason) });
      return;
    }
    followups.push(...s.value.found);
    accounts.push({ account, examined: s.value.examined, found: s.value.found.length, ...(s.value.capped ? { examinedCapped: true } : {}) });
  });
  followups.sort((x, y) => y.daysWaiting - x.daysWaiting || x.lastSentAt.localeCompare(y.lastSentAt));
  const truncated = followups.length > a.limit;
  // A single named account that fails is an error, not an empty answer.
  if (a.account && errors.length) throw new Error(errors[0]!.error);
  return { followups: followups.slice(0, a.limit), accounts, errors, skipped, partial: errors.length > 0, ...(truncated ? { truncated: true } : {}) };
}
