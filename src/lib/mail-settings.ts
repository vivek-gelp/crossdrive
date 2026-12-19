/**
 * Mail settings, behind the optional "Mail settings" grant (gmail.settings.basic on Google,
 * MailboxSettings.ReadWrite on Microsoft): Gmail filters (list, create, remove; never forwarding), the
 * out-of-office reply (Gmail vacation responder, Outlook automatic replies) and Outlook categories for
 * mail_label_create. Gates run before any provider call; every change is audited without reply bodies.
 */
import { createHash } from "node:crypto";
import { allowedRecipients } from "./access";
import { appendAudit } from "./audit";
import { baseUrl } from "./config";
import type { FetchLike, GmailLabel } from "./gmail";
import { createLabel, mailCtxFor, mailFetchFor, type MailCtx } from "./mail";
import { htmlToText, plainToHtml, sanitizeEmailHtml } from "./mime";
import { providerAccessToken } from "./providers/tokens";
import { fetchWithRetry, isIdempotentMethod } from "./retry";
import { accessTokenFor, mailSettingsGranted } from "./store";
import { GRAPH_BASE } from "./outlook";

export class MailSettingsError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export function mailSettingsNotGranted(label: string): Error {
  return new Error(`Mail settings are not granted for ${label}: nothing was read or changed. Open ${baseUrl()}/connect and use "Reconnect (grant Mail settings)" on its card.`);
}

export function filtersNotOnOutlook(label: string): Error {
  return new Error(`Mail filters are Gmail only; ${label} is an Outlook account and Crossdrive does not manage Outlook inbox rules. Manage them in Outlook on the web (Settings > Mail > Rules).`);
}

async function call(fetchImpl: FetchLike, url: string, token: string, init: RequestInit, what: string): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init.body) headers.set("Content-Type", "application/json");
  const res = await fetchWithRetry(fetchImpl as typeof fetch, url, { ...init, headers }, { idempotent: isIdempotentMethod(init.method) });
  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as { error?: { message?: string; code?: string } };
      detail = body.error?.message ?? body.error?.code ?? "";
    } catch {
      /* ignore */
    }
    const hint = res.status === 403 ? " (is Mail settings granted? use Reconnect (grant Mail settings) on /connect)" : "";
    throw new MailSettingsError(`${what} ${res.status}${detail ? `: ${detail}` : ""}${hint}`, res.status);
  }
  return res;
}

// ---- Gmail -----------------------------------------------------------------------

export interface GmailFilterCriteria {
  from?: string;
  to?: string;
  subject?: string;
  query?: string;
  negatedQuery?: string;
  hasAttachment?: boolean;
  excludeChats?: boolean;
  size?: number;
  sizeComparison?: string;
}

export interface GmailFilter {
  id: string;
  criteria?: GmailFilterCriteria;
  action?: { addLabelIds?: string[]; removeLabelIds?: string[]; forward?: string };
}

export interface GmailVacation {
  enableAutoReply?: boolean;
  responseSubject?: string;
  responseBodyPlainText?: string;
  responseBodyHtml?: string;
  restrictToContacts?: boolean;
  restrictToDomain?: boolean;
  /** Epoch ms, as a string. */
  startTime?: string;
  endTime?: string;
}

export class GmailSettingsClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly base = "https://gmail.googleapis.com/gmail/v1/users/me/settings",
  ) {}

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await call(this.fetchImpl, `${this.base}${path}`, this.token, init, "Gmail settings API");
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  async listFilters(): Promise<GmailFilter[]> {
    return (await this.json<{ filter?: GmailFilter[] }>("/filters")).filter ?? [];
  }

  getFilter(id: string): Promise<GmailFilter> {
    return this.json(`/filters/${encodeURIComponent(id)}`);
  }

  createFilter(f: Omit<GmailFilter, "id">): Promise<GmailFilter> {
    return this.json("/filters", { method: "POST", body: JSON.stringify(f) });
  }

  /** Removes a filter (a setting, not mail: no message is touched). */
  async removeFilter(id: string): Promise<void> {
    await this.json(`/filters/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  getVacation(): Promise<GmailVacation> {
    return this.json("/vacation");
  }

  updateVacation(v: GmailVacation): Promise<GmailVacation> {
    return this.json("/vacation", { method: "PUT", body: JSON.stringify(v) });
  }
}

// ---- Outlook ---------------------------------------------------------------------

export type OutlookAudience = "none" | "contactsOnly" | "all";

export interface OutlookAutoReplies {
  status?: "disabled" | "alwaysEnabled" | "scheduled";
  externalAudience?: OutlookAudience;
  scheduledStartDateTime?: { dateTime: string; timeZone: string };
  scheduledEndDateTime?: { dateTime: string; timeZone: string };
  internalReplyMessage?: string;
  externalReplyMessage?: string;
}

export interface OutlookCategory {
  id?: string;
  displayName: string;
  color?: string;
}

export class OutlookSettingsClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly base = `${GRAPH_BASE}/me`,
  ) {}

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await call(this.fetchImpl, `${this.base}${path}`, this.token, init, "Outlook API");
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  getAutoReplies(): Promise<OutlookAutoReplies> {
    return this.json("/mailboxSettings/automaticRepliesSetting");
  }

  async setAutoReplies(s: OutlookAutoReplies): Promise<void> {
    await this.json("/mailboxSettings", { method: "PATCH", body: JSON.stringify({ automaticRepliesSetting: s }) });
  }

  async listCategories(): Promise<OutlookCategory[]> {
    return (await this.json<{ value?: OutlookCategory[] }>("/outlook/masterCategories")).value ?? [];
  }

  createCategory(displayName: string, color?: string): Promise<OutlookCategory> {
    return this.json("/outlook/masterCategories", { method: "POST", body: JSON.stringify({ displayName, ...(color ? { color } : {}) }) });
  }
}

// ---- context ---------------------------------------------------------------------

export interface MailSettingsCtx {
  mail: MailCtx;
  gmail?: GmailSettingsClient;
  outlook?: OutlookSettingsClient;
}

/**
 * The mail context (mode and mail setting checked for `need`), then the Mail settings grant. `gmailOnly` refuses
 * Outlook accounts first (filters).
 */
export async function mailSettingsCtxFor(label: string, need: "read" | "modify" | "send", opts: { gmailOnly?: boolean } = {}): Promise<MailSettingsCtx> {
  const mail = await mailCtxFor(label, need);
  if (mail.provider === "hostinger") throw new Error(`"${label}" is a Hostinger mailbox: filters and automatic replies are set in Hostinger webmail or hPanel, not through Crossdrive.`);
  if (opts.gmailOnly && mail.provider === "microsoft") throw filtersNotOnOutlook(label);
  if (!mailSettingsGranted(mail.account)) throw mailSettingsNotGranted(label);
  if (mail.provider === "microsoft") return { mail, outlook: new OutlookSettingsClient(await providerAccessToken(mail.account), mailFetchFor("microsoft")) };
  return { mail, gmail: new GmailSettingsClient(await accessTokenFor(mail.account), mailFetchFor("google")) };
}

const CONTROL = /[\u0000-\u001f\u007f]/;

function cleanText(v: string | undefined, name: string, max: number): string | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  if (!t) return undefined;
  if (CONTROL.test(t)) throw new Error(`${name} may not contain control characters`);
  if (t.length > max) throw new Error(`${name} is longer than ${max} characters`);
  return t;
}

// ---- filters -----------------------------------------------------------------------

export interface FilterArgs {
  from?: string;
  to?: string;
  subject?: string;
  query?: string;
  hasAttachment?: boolean;
  addLabels?: string[];
  archive?: boolean;
  markRead?: boolean;
  star?: boolean;
}

function describeFilter(f: GmailFilter, names: Map<string, string>) {
  const add = f.action?.addLabelIds ?? [];
  const remove = f.action?.removeLabelIds ?? [];
  const known = new Set(["STARRED", "TRASH"]);
  const c = f.criteria ?? {};
  return {
    filterId: f.id,
    criteria: {
      ...(c.from ? { from: c.from } : {}),
      ...(c.to ? { to: c.to } : {}),
      ...(c.subject ? { subject: c.subject } : {}),
      ...(c.query ? { query: c.query } : {}),
      ...(c.negatedQuery ? { negatedQuery: c.negatedQuery } : {}),
      ...(c.hasAttachment ? { hasAttachment: true } : {}),
      ...(c.size ? { size: c.size, sizeComparison: c.sizeComparison } : {}),
    },
    actions: {
      addLabels: add.filter((id) => !known.has(id)).map((id) => names.get(id) ?? id),
      archive: remove.includes("INBOX"),
      markRead: remove.includes("UNREAD"),
      star: add.includes("STARRED"),
      trash: add.includes("TRASH"),
      ...(remove.some((id) => id !== "INBOX" && id !== "UNREAD") ? { otherRemovedLabels: remove.filter((id) => id !== "INBOX" && id !== "UNREAD").map((id) => names.get(id) ?? id) } : {}),
      ...(f.action?.forward ? { forwardsTo: f.action.forward } : {}),
    },
  };
}

function labelNames(labels: GmailLabel[]): Map<string, string> {
  return new Map(labels.map((l) => [l.id, l.name]));
}

function criteriaNote(c: GmailFilterCriteria): string {
  const parts = Object.entries(c)
    .filter(([, v]) => v !== undefined && v !== false && v !== "")
    .map(([k, v]) => (v === true ? k : `${k}=${JSON.stringify(v)}`));
  return parts.join(" ").slice(0, 300);
}

export async function listFilters(s: MailSettingsCtx) {
  const [filters, labels] = await Promise.all([s.gmail!.listFilters(), s.mail.client.listLabels()]);
  const names = labelNames(labels);
  return { account: s.mail.account.label, total: filters.length, filters: filters.map((f) => describeFilter(f, names)) };
}

/** Normalised criteria and action for a new filter; label names must be existing user labels. */
export async function planFilter(s: MailSettingsCtx, a: FilterArgs): Promise<{ criteria: GmailFilterCriteria; action: { addLabelIds: string[]; removeLabelIds: string[] }; labels: GmailLabel[] }> {
  if ((a as { trash?: unknown }).trash !== undefined) {
    throw new Error("Filters cannot move mail to Trash: a filter that bins future mail (security alerts, for example) is too easy to abuse. Use archive, addLabels, markRead or star.");
  }
  const criteria: GmailFilterCriteria = {
    from: cleanText(a.from, "from", 500),
    to: cleanText(a.to, "to", 500),
    subject: cleanText(a.subject, "subject", 500),
    query: cleanText(a.query, "query", 1500),
    ...(a.hasAttachment ? { hasAttachment: true } : {}),
  };
  for (const k of Object.keys(criteria) as (keyof GmailFilterCriteria)[]) if (criteria[k] === undefined) delete criteria[k];
  if (Object.keys(criteria).length === 0) throw new Error("Give at least one criterion: from, to, subject, query or hasAttachment=true");
  const labels = await s.mail.client.listLabels();
  const user = labels.filter((l) => l.type === "user");
  const addLabelIds: string[] = [];
  for (const raw of a.addLabels ?? []) {
    const name = raw.trim();
    const hit = labels.find((l) => l.id === name) ?? labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit && hit.type !== "user") throw new Error(`"${name}" is a system label; use archive, markRead or star instead`);
    if (!hit) throw new Error(`Unknown label "${name}". Create it first with mail_label_create. User labels: ${user.map((l) => l.name).join(", ") || "(none)"}`);
    if (!addLabelIds.includes(hit.id)) addLabelIds.push(hit.id);
  }
  if (a.star) addLabelIds.push("STARRED");
  const removeLabelIds = [...(a.archive ? ["INBOX"] : []), ...(a.markRead ? ["UNREAD"] : [])];
  if (addLabelIds.length === 0 && removeLabelIds.length === 0) throw new Error("Give at least one action: addLabels, archive, markRead or star");
  return { criteria, action: { addLabelIds, removeLabelIds }, labels };
}

const same = (x: string[] | undefined, y: string[]) => [...(x ?? [])].sort().join(",") === [...y].sort().join(",");

export async function createFilter(s: MailSettingsCtx, a: FilterArgs, dryRun: boolean, actor: string) {
  const plan = await planFilter(s, a);
  const names = labelNames(plan.labels);
  const existing = (await s.gmail!.listFilters()).find(
    (f) =>
      criteriaNote(f.criteria ?? {}) === criteriaNote(plan.criteria) &&
      !f.action?.forward &&
      same(f.action?.addLabelIds, plan.action.addLabelIds) &&
      same(f.action?.removeLabelIds, plan.action.removeLabelIds),
  );
  if (existing) return { account: s.mail.account.label, created: false, filter: describeFilter(existing, names) };
  const preview = describeFilter({ id: "", ...plan }, names);
  if (dryRun) return { dryRun: true, account: s.mail.account.label, wouldCreate: { criteria: preview.criteria, actions: preview.actions } };
  const made = await s.gmail!.createFilter({ criteria: plan.criteria, action: plan.action });
  await appendAudit({
    tool: "mail_filter_create",
    account: s.mail.account.label,
    actor,
    add: plan.action.addLabelIds,
    remove: plan.action.removeLabelIds,
    note: `filterId=${made.id}; ${criteriaNote(plan.criteria)}`,
  });
  return { account: s.mail.account.label, created: true, filter: describeFilter(made, names) };
}

export async function removeFilter(s: MailSettingsCtx, filterId: string, dryRun: boolean, actor: string) {
  const f = await s.gmail!.getFilter(filterId).catch((e: unknown) => {
    if (e instanceof MailSettingsError && e.status === 404) throw new Error(`No filter ${filterId} on ${s.mail.account.label}; list them with mail_filters`);
    throw e;
  });
  const names = labelNames(await s.mail.client.listLabels());
  const described = describeFilter(f, names);
  if (dryRun) return { dryRun: true, account: s.mail.account.label, wouldRemove: described };
  await s.gmail!.removeFilter(f.id);
  await appendAudit({
    tool: "mail_filter_remove",
    account: s.mail.account.label,
    actor,
    add: f.action?.addLabelIds ?? [],
    remove: f.action?.removeLabelIds ?? [],
    note: `filterId=${f.id}; ${criteriaNote(f.criteria ?? {})}`,
  });
  return {
    account: s.mail.account.label,
    removed: true,
    filter: described,
    restore: f.action?.forward
      ? "This filter forwarded mail; Crossdrive cannot create forwarding filters. Recreate it in Gmail settings if it was removed by mistake."
      : "No mail was changed. To restore the filter, call mail_filter_create with the criteria and actions above.",
  };
}

// ---- auto-replies ------------------------------------------------------------------

export interface AutoReplyArgs {
  enabled: boolean;
  subject?: string;
  body?: string;
  html?: string;
  externalBody?: string;
  externalHtml?: string;
  start?: string;
  end?: string;
  restrictToContacts?: boolean;
  restrictToDomain?: boolean;
}

const OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function instant(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (!OFFSET_RE.test(v) || Number.isNaN(Date.parse(v))) throw new Error(`${name} must be an RFC 3339 time with an offset, e.g. 2026-12-20T09:00:00Z or 2026-12-20T09:00:00+05:30`);
  return Date.parse(v);
}

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
/** Graph dateTimeTimeZone in UTC. */
const graphTime = (ms: number) => ({ dateTime: new Date(ms).toISOString().replace(/Z$/, ""), timeZone: "UTC" });
function fromGraphTime(t: { dateTime: string; timeZone: string } | undefined): string | undefined {
  if (!t?.dateTime) return undefined;
  return /^utc$/i.test(t.timeZone) ? new Date(`${t.dateTime.replace(/Z$/, "")}Z`).toISOString() : `${t.dateTime} (${t.timeZone})`;
}

const MAX_REPLY_CHARS = 100_000;

export async function getAutoReply(s: MailSettingsCtx) {
  const account = s.mail.account.label;
  if (s.gmail) {
    const v = await s.gmail.getVacation();
    return {
      account,
      provider: "google",
      enabled: v.enableAutoReply === true,
      subject: v.responseSubject ?? "",
      body: v.responseBodyPlainText || (v.responseBodyHtml ? htmlToText(v.responseBodyHtml) : ""),
      hasHtml: !!v.responseBodyHtml,
      start: v.startTime ? iso(Number(v.startTime)) : null,
      end: v.endTime ? iso(Number(v.endTime)) : null,
      restrictToContacts: v.restrictToContacts === true,
      restrictToDomain: v.restrictToDomain === true,
    };
  }
  const r = await s.outlook!.getAutoReplies();
  return {
    account,
    provider: "microsoft",
    enabled: !!r.status && r.status !== "disabled",
    status: r.status ?? "disabled",
    body: r.internalReplyMessage ? htmlToText(r.internalReplyMessage) : "",
    externalBody: r.externalReplyMessage ? htmlToText(r.externalReplyMessage) : "",
    start: r.status === "scheduled" ? (fromGraphTime(r.scheduledStartDateTime) ?? null) : null,
    end: r.status === "scheduled" ? (fromGraphTime(r.scheduledEndDateTime) ?? null) : null,
    externalAudience: r.externalAudience ?? "all",
  };
}

function message(body: string | undefined, html: string | undefined, name: string): { text?: string; html?: string } {
  const b = body?.trim() ? body : undefined;
  const h = html?.trim() ? html : undefined;
  if (b && b.length > MAX_REPLY_CHARS) throw new Error(`${name} is longer than ${MAX_REPLY_CHARS} characters`);
  if (h && h.length > MAX_REPLY_CHARS) throw new Error(`${name} html is longer than ${MAX_REPLY_CHARS} characters`);
  if (!b && !h) return {};
  const safe = h ? sanitizeEmailHtml(h) : undefined;
  return { text: b ?? htmlToText(safe!), ...(safe ? { html: safe } : {}) };
}

export async function setAutoReply(s: MailSettingsCtx, a: AutoReplyArgs, dryRun: boolean, actor: string) {
  const account = s.mail.account.label;
  const start = instant(a.start, "start");
  const end = instant(a.end, "end");
  if (start !== undefined && end !== undefined && end <= start) throw new Error("end must be after start");
  if (a.enabled && end !== undefined && end <= Date.now()) throw new Error("end is in the past: the reply would never be sent");
  if (a.restrictToContacts && a.restrictToDomain) throw new Error("Give restrictToContacts or restrictToDomain, not both");
  const msg = message(a.body, a.html, "body");
  const subject = a.subject === undefined ? undefined : a.subject.trim();
  if (subject && (CONTROL.test(subject) || subject.length > 998)) throw new Error("subject must be one line of at most 998 characters");
  const supplied = [a.body, a.html, a.externalBody, a.externalHtml].filter((x): x is string => x !== undefined).join("\n");
  const textFacts = supplied ? `textLength=${supplied.length}; textSha256=${createHash("sha256").update(supplied).digest("hex").slice(0, 12)}` : undefined;
  const allowListed = allowedRecipients().length > 0;
  const outsideRefusal = (how: string) =>
    new Error(
      `refused: this server limits mail to its allowed recipients (CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS), and an auto-reply goes to anyone who writes. Turn it on with ${how}. Nothing was changed.`,
    );

  if (s.gmail) {
    if (a.externalBody !== undefined || a.externalHtml !== undefined) throw new Error("Gmail has one reply for everyone: use body/html, and restrictToContacts or restrictToDomain to limit who gets it");
    const cur = await s.gmail.getVacation();
    const next: GmailVacation = {
      enableAutoReply: a.enabled,
      responseSubject: subject ?? cur.responseSubject ?? "",
      ...(msg.text ? { responseBodyPlainText: msg.text, ...(msg.html ? { responseBodyHtml: msg.html } : {}) } : { responseBodyPlainText: cur.responseBodyPlainText ?? "", ...(cur.responseBodyHtml ? { responseBodyHtml: cur.responseBodyHtml } : {}) }),
      restrictToContacts: a.restrictToContacts ?? (a.restrictToDomain ? false : (cur.restrictToContacts ?? false)),
      restrictToDomain: a.restrictToDomain ?? (a.restrictToContacts ? false : (cur.restrictToDomain ?? false)),
      ...(a.enabled ? { ...(start !== undefined ? { startTime: String(start) } : {}), ...(end !== undefined ? { endTime: String(end) } : {}) } : { ...(cur.startTime ? { startTime: cur.startTime } : {}), ...(cur.endTime ? { endTime: cur.endTime } : {}) }),
    };
    if (a.enabled && !next.responseBodyPlainText?.trim() && !next.responseBodyHtml?.trim()) throw new Error("Give the reply text in body (or html): the account has no auto-reply message yet");
    if (a.enabled && allowListed && !next.restrictToDomain && !next.restrictToContacts) throw outsideRefusal("restrictToDomain or restrictToContacts");
    const summary = {
      enabled: a.enabled,
      subject: next.responseSubject ?? "",
      start: a.enabled ? (iso(start) ?? null) : null,
      end: a.enabled ? (iso(end) ?? null) : null,
      restrictToContacts: next.restrictToContacts === true,
      restrictToDomain: next.restrictToDomain === true,
      messageChanged: !!msg.text,
    };
    if (dryRun) return { dryRun: true, account, provider: "google", wouldSet: summary };
    await s.gmail.updateVacation(next);
    await appendAudit({ tool: "mail_autoreply_set", account, actor, subject: summary.subject, note: autoReplyNote(summary.enabled, summary.start, summary.end, summary.restrictToContacts ? "contacts" : summary.restrictToDomain ? "domain" : "all", summary.messageChanged, textFacts) });
    return { account, provider: "google", set: true, ...summary };
  }

  if (subject) throw new Error("Outlook automatic replies have no subject; leave subject out");
  if ((start === undefined) !== (end === undefined) && a.enabled) throw new Error("Outlook schedules automatic replies with both start and end; give both, or neither for replies until turned off");
  const cur = await s.outlook!.getAutoReplies();
  const ext = message(a.externalBody, a.externalHtml, "externalBody");
  const asHtml = (m: { text?: string; html?: string }) => m.html ?? (m.text ? plainToHtml(m.text) : undefined);
  const internal = asHtml(msg) ?? cur.internalReplyMessage ?? "";
  const external = asHtml(ext) ?? (msg.text ? internal : (cur.externalReplyMessage ?? internal));
  const audience: OutlookAudience = a.restrictToDomain ? "none" : a.restrictToContacts ? "contactsOnly" : a.restrictToContacts === false || a.restrictToDomain === false ? "all" : (cur.externalAudience ?? "all");
  if (a.enabled && !internal.trim()) throw new Error("Give the reply text in body (or html): the account has no automatic reply message yet");
  if (a.enabled && allowListed && audience !== "none") throw outsideRefusal("restrictToDomain (no replies outside the organisation; restrictToDomain or restrictToContacts on Gmail)");
  const next: OutlookAutoReplies = a.enabled
    ? {
        status: start !== undefined ? "scheduled" : "alwaysEnabled",
        externalAudience: audience,
        internalReplyMessage: internal,
        externalReplyMessage: external,
        ...(start !== undefined && end !== undefined ? { scheduledStartDateTime: graphTime(start), scheduledEndDateTime: graphTime(end) } : {}),
      }
    : { status: "disabled" };
  const summary = {
    enabled: a.enabled,
    status: next.status!,
    start: iso(start) ?? null,
    end: iso(end) ?? null,
    externalAudience: a.enabled ? audience : (cur.externalAudience ?? "all"),
    messageChanged: !!msg.text || !!ext.text,
  };
  if (dryRun) return { dryRun: true, account, provider: "microsoft", wouldSet: summary };
  await s.outlook!.setAutoReplies(next);
  await appendAudit({ tool: "mail_autoreply_set", account, actor, note: autoReplyNote(summary.enabled, summary.start, summary.end, summary.externalAudience, summary.messageChanged, textFacts) });
  return { account, provider: "microsoft", set: true, ...summary };
}

function autoReplyNote(enabled: boolean, start: string | null, end: string | null, audience: string, messageChanged: boolean, textFacts?: string): string {
  return [`enabled=${enabled}`, ...(start ? [`start=${start}`] : []), ...(end ? [`end=${end}`] : []), `audience=${audience}`, `messageChanged=${messageChanged}`, ...(textFacts ? [textFacts] : [])].join("; ");
}

// ---- labels / categories -----------------------------------------------------------

export const OUTLOOK_CATEGORY_COLORS = ["none", ...Array.from({ length: 25 }, (_, i) => `preset${i}`)] as const;

function categoryNotGranted(label: string, name: string): Error {
  return new Error(
    `Outlook categories cannot be created here without the Mail settings grant (MailboxSettings.ReadWrite): open ${baseUrl()}/connect and use "Reconnect (grant Mail settings)" on the card of ${label}, ` +
      `or create "${name}" in Outlook (Categorize > Manage categories), then use it with mail_label.`,
  );
}

/** mail_label_create: a Gmail label, a Hostinger folder, or (with the Mail settings grant) an Outlook category. Idempotent by name. */
export async function createMailLabel(c: MailCtx, rawName: string, color: string | undefined, dryRun: boolean, actor: string) {
  if (c.provider !== "microsoft") {
    if (color) throw new Error(c.provider === "hostinger" ? "color applies to Outlook categories only; a Hostinger label is a folder" : "color applies to Outlook categories only; Gmail label colours are set in Gmail");
    return createLabel(c, rawName, dryRun, actor);
  }
  const name = rawName.trim().replace(/\s+/g, " ");
  if (!name || CONTROL.test(name)) throw new Error("Give a label name of visible characters");
  if (!mailSettingsGranted(c.account)) throw categoryNotGranted(c.account.label, name);
  const client = new OutlookSettingsClient(await providerAccessToken(c.account), mailFetchFor("microsoft"));
  const hit = (await client.listCategories()).find((x) => x.displayName.toLowerCase() === name.toLowerCase());
  if (hit) return { account: c.account.label, created: false, label: { id: hit.displayName, name: hit.displayName, type: "user", ...(hit.color ? { color: hit.color } : {}) } };
  if (dryRun) return { dryRun: true, account: c.account.label, wouldCreate: name, ...(color ? { color } : {}) };
  const made = await client.createCategory(name, color);
  await appendAudit({ tool: "mail_label_create", account: c.account.label, actor, name: made.displayName, note: `categoryId=${made.id ?? "?"}${made.color ? `; color=${made.color}` : ""}` });
  return { account: c.account.label, created: true, label: { id: made.displayName, name: made.displayName, type: "user", ...(made.color ? { color: made.color } : {}) } };
}
