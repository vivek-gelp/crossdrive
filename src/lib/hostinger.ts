/**
 * Hostinger Mail (the Mail API at api.mail.hostinger.com, an API token per mail order) behind the same surface as
 * GmailClient, so mail.ts and tools-mail.ts serve Gmail, Outlook and Hostinger mailboxes with one code path. The API
 * is IMAP-shaped (folders and UIDs, no threads, JSON drafts and sends), so its resources are translated into Gmail's
 * shapes:
 *
 * - message id = `<folder>:<uid>` (e.g. `INBOX:42`). A UID belongs to its folder: moving a message (archive, trash,
 *   a folder label) gives it a new id, which the move looks up and returns;
 * - thread = the conversation around a message, rebuilt on demand from Message-ID / References (Inbox, Sent and the
 *   message's own folder). Any message id of the conversation works as its thread id; search results are listed one
 *   message each;
 * - labels: INBOX, SENT, DRAFT, SPAM and TRASH from the message's folder, UNREAD from `\Seen`, STARRED from
 *   `\Flagged`, and every other folder is a label (its path is its id). A message is in exactly one folder, so adding
 *   a folder label moves it; removing INBOX moves it to the Archive folder; adding TRASH moves it to Trash
 *   (restorable). There is no permanent delete here, like gmail.ts: the API's delete endpoints are never called;
 * - drafts and sends are JSON (recipients, subject, text, html, attachments), not MIME: the caller passes the parts it
 *   built the MIME from. The API has no "send this draft": a draft is read back and sent as a new message, then moved
 *   to Trash. A draft cannot carry reply headers, so the message a draft answers is remembered beside the account
 *   (DraftRefs) and given to the send, which makes Hostinger set In-Reply-To / References;
 * - a send answers 204 without an id: the sent copy is looked up in Sent (it appears within seconds) and, when it is
 *   not there yet, the result says so instead of inventing an id;
 * - send-as: only the mailbox's own address.
 */
import type { DraftListPage, DraftThreading, GmailDraft, GmailHeader, GmailLabel, GmailMessage, GmailPart, GmailThread, MessageFormat, SendAs } from "./gmail";
import { base64Url, parseMailbox, type MimeInput } from "./mime";
import { fetchWithRetry, isIdempotentMethod } from "./retry";

export type FetchLike = typeof fetch;

export const HOSTINGER_MAIL_API = "https://api.mail.hostinger.com";
/** Hostinger's webmail; it has no per-message links. */
export const HOSTINGER_WEBMAIL = "https://mail.hostinger.com/";

export class HostingerError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    /** The API's machine-readable code (SCREAMING_SNAKE_CASE), when it gave one. */
    public readonly code?: string,
  ) {
    super(message);
  }
}

export interface HostingerAddress {
  name?: string | null;
  address?: string | null;
}

export interface HostingerAttachment {
  id: string;
  contentType?: string | null;
  sizeBytes?: number | null;
  inline?: boolean | null;
  filename?: string | null;
  contentId?: string | null;
}

export interface HostingerMessage {
  uid: number;
  path?: string;
  date?: string | null;
  flags?: string[];
  unseen?: boolean;
  size?: number;
  subject?: string | null;
  from?: HostingerAddress | null;
  to?: HostingerAddress[];
  cc?: HostingerAddress[];
  bcc?: HostingerAddress[];
  messageId?: string | null;
  inReplyTo?: string | null;
  attachments?: HostingerAttachment[];
}

export interface HostingerFolder {
  path: string;
  name: string;
  delimiter?: string;
  specialUse?: string | null;
  messageCount?: number;
  unreadCount?: number;
}

export interface HostingerMailbox {
  resourceId: string;
  address: string;
}

/** Body of POST .../messages/search. subject, from, to, cc and body are OR-combined by the API; the rest are ANDed. */
export interface HostingerSearch {
  since?: string;
  before?: string;
  flags?: string[];
  subject?: string;
  from?: string;
  to?: string;
  cc?: string;
  header?: string;
  larger?: number;
  smaller?: number;
  text?: string;
}

/** The message a draft answers: its id when the draft was written and its Message-ID (no angle brackets), which survives a move. */
export interface DraftReply {
  replyTo: string;
  messageId?: string;
}

/**
 * Where the message a draft answers is remembered (the draft itself cannot carry it). Keyed by the draft's UID in the
 * Drafts folder. Implemented over the store in hostinger-account.ts.
 */
export interface DraftRefs {
  get(draftUid: number): Promise<DraftReply | undefined>;
  set(draftUid: number, reply: DraftReply): Promise<void>;
  remove(draftUid: number): Promise<void>;
}

export type SystemFolder = "INBOX" | "SENT" | "DRAFT" | "SPAM" | "TRASH";
const SYSTEM_LABELS = ["INBOX", "SENT", "DRAFT", "SPAM", "TRASH", "UNREAD", "STARRED"];
const SPECIAL_USE: Record<Exclude<SystemFolder, "INBOX"> | "ARCHIVE", { use: string; name: RegExp }> = {
  SENT: { use: "\\sent", name: /^sent(?:[ -]?(?:items|mail|messages))?$/i },
  DRAFT: { use: "\\drafts", name: /^drafts?$/i },
  SPAM: { use: "\\junk", name: /^(?:junk|spam)(?:[ -]?e?-?mail)?$/i },
  TRASH: { use: "\\trash", name: /^(?:trash|bin|deleted(?:[ -]?(?:items|messages))?)$/i },
  ARCHIVE: { use: "\\archive", name: /^archives?$/i },
};

/** Folders searched when a query names none, and the most a conversation lookup or `in:anywhere` touches. */
export const MAX_SEARCH_FOLDERS = 8;
/** Messages of one conversation that are read. */
export const MAX_THREAD_MESSAGES = 50;
/** Bytes of a message's raw source read for its header block. */
const MAX_HEAD_BYTES = 256 * 1024;
/** Waits before each look for the sent copy in Sent. */
const SENT_LOOKUP_WAITS_MS = [700, 1500, 2500];

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let defaultSleep: (ms: number) => Promise<void> = realSleep;
/** Tests replace the wait between looks for the sent copy (undefined restores the real one). */
export function setHostingerSleep(fn: ((ms: number) => Promise<void>) | undefined): void {
  defaultSleep = fn ?? realSleep;
}

// ---- ids ---------------------------------------------------------------------------

export function hostingerId(folder: string, uid: number): string {
  return `${folder}:${uid}`;
}

/** `<folder>:<uid>` → its parts. The folder may itself contain colons; the UID is what follows the last one. */
export function parseHostingerId(id: string): { folder: string; uid: number } {
  const i = id.lastIndexOf(":");
  const tail = i > 0 ? id.slice(i + 1) : "";
  const folder = i > 0 ? id.slice(0, i) : "";
  // "." and ".." are not folders, and a URL would resolve them as path steps.
  if (!/^[1-9]\d{0,15}$/.test(tail) || folder === "." || folder === "..") throw new Error(`"${id}" is not a Hostinger mail id (expected <folder>:<uid> such as INBOX:42, as mail_search and mail_read return it)`);
  return { folder, uid: Number(tail) };
}

function tryParseId(id: string | undefined): { folder: string; uid: number } | undefined {
  if (!id) return undefined;
  try {
    return parseHostingerId(id);
  } catch {
    return undefined;
  }
}

/** A Message-ID without its angle brackets. */
const bareMessageId = (v: string | null | undefined) => (v ?? "").trim().replace(/^<|>$/g, "");
/** The ids of a References / In-Reply-To header, in order, without angle brackets. */
const messageIds = (v: string | undefined) => (v ?? "").match(/<[^<>\s]+>/g)?.map(bareMessageId) ?? [];

// ---- search ------------------------------------------------------------------------

export type FolderScope = { kind: "default" } | { kind: "all" } | { kind: "system"; label: SystemFolder | "ARCHIVE" } | { kind: "named"; name: string };

export interface HostingerQuery {
  scope: FolderScope;
  body: HostingerSearch;
  /** Checked on each returned message: what the API cannot express or would OR together. */
  keep: (m: HostingerMessage) => boolean;
  /** True when `keep` can drop messages, so a page may come back shorter than asked. */
  filtered: boolean;
}

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const SCOPES: Record<string, FolderScope> = {
  inbox: { kind: "system", label: "INBOX" },
  sent: { kind: "system", label: "SENT" },
  draft: { kind: "system", label: "DRAFT" },
  drafts: { kind: "system", label: "DRAFT" },
  spam: { kind: "system", label: "SPAM" },
  junk: { kind: "system", label: "SPAM" },
  trash: { kind: "system", label: "TRASH" },
  archive: { kind: "system", label: "ARCHIVE" },
  anywhere: { kind: "all" },
  all: { kind: "all" },
};
const HEADER_FIELDS = { from: "From", to: "To", cc: "Cc", subject: "Subject" } as const;
type HeaderField = keyof typeof HEADER_FIELDS;
/** Gmail operators with no counterpart here: refused by name, so a search does not quietly look for them as words. */
const UNSUPPORTED_OPS = new Set(["is", "has", "bcc", "filename", "category", "list", "deliveredto", "rfc822msgid", "newer", "older", "size", "around"]);

function parseDate(v: string, op: string): string {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v);
  if (!m) throw new Error(`${op}: expects a date as YYYY-MM-DD (got "${v}")`);
  return `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
}

function parseSize(v: string, op: string): number {
  const m = /^(\d+)([kKmM])?[bB]?$/.exec(v);
  if (!m) throw new Error(`${op}: expects a size in bytes, or with k or M (got "${v}")`);
  return Number(m[1]) * (m[2] ? (m[2].toLowerCase() === "k" ? 1024 : 1024 * 1024) : 1);
}

const hay = (a: HostingerAddress | null | undefined) => `${a?.name ?? ""} ${a?.address ?? ""}`.toLowerCase();
const fieldText = (m: HostingerMessage, f: HeaderField): string =>
  f === "subject" ? (m.subject ?? "").toLowerCase() : f === "from" ? hay(m.from) : (m[f] ?? []).map(hay).join(" ");

/**
 * A Gmail-style query as a Hostinger search. Understood: from:, to:, cc:, subject:, in:/label: (inbox, sent, drafts,
 * spam, trash, archive, anywhere, or a folder name), is:unread, is:read, is:starred, has:attachment, newer_than:Nd,
 * older_than:Nd, after:/before: (YYYY-MM-DD), larger:/smaller: and plain words (matched as one phrase across headers
 * and body). The API ORs subject/from/to/cc, so only the first of them goes into its own field; the second travels as
 * a header match and any further one is checked on the results. Exclusions (-term), OR and Gmail operators without a
 * counterpart (filename:, category:, is:important, ...) are refused, not ignored.
 */
export function toHostingerSearch(query: string, now = Date.now()): HostingerQuery {
  const body: HostingerSearch = {};
  let scope: FolderScope = { kind: "default" };
  const headerTerms: { field: HeaderField; value: string }[] = [];
  const words: string[] = [];
  const flags: string[] = [];
  let unread = false;
  let hasAttachment = false;
  for (const tok of query.match(/[A-Za-z_]+:"[^"]*"|"[^"]*"|\S+/g) ?? []) {
    if (/^-\S/.test(tok)) throw new Error(`Hostinger mail search cannot exclude (${tok}); leave it out and filter the results.`);
    if (tok === "OR" || tok === "|") throw new Error("Hostinger mail search has no OR; run one search per alternative.");
    if (tok === "AND") continue;
    const m = /^([A-Za-z_]+):(.*)$/.exec(tok);
    const op = m?.[1]?.toLowerCase();
    const value = (m?.[2] ?? "").replace(/^"|"$/g, "").trim();
    if (!m || !op || !value) {
      const w = tok.replace(/^"|"$/g, "").trim();
      if (w) words.push(w);
      continue;
    }
    if (Object.hasOwn(HEADER_FIELDS, op)) headerTerms.push({ field: op as HeaderField, value });
    else if (op === "in" || op === "label") scope = Object.hasOwn(SCOPES, value.toLowerCase()) ? SCOPES[value.toLowerCase()]! : { kind: "named", name: value };
    else if (op === "is" && value.toLowerCase() === "unread") unread = true;
    else if (op === "is" && value.toLowerCase() === "read") flags.push("\\Seen");
    else if (op === "is" && value.toLowerCase() === "starred") flags.push("\\Flagged");
    else if (op === "has" && /^attachments?$/i.test(value)) hasAttachment = true;
    else if (op === "newer_than" || op === "older_than") {
      const d = /^(\d{1,4})d$/i.exec(value);
      if (!d) throw new Error(`${op}: expects a number of days such as 7d (got "${value}")`);
      if (op === "newer_than") body.since = ymd(now - Number(d[1]) * 86_400_000);
      else body.before = ymd(now - Number(d[1]) * 86_400_000);
    } else if (op === "after" || op === "since") body.since = parseDate(value, op);
    else if (op === "before") body.before = parseDate(value, op);
    else if (op === "larger") body.larger = parseSize(value, op);
    else if (op === "smaller") body.smaller = parseSize(value, op);
    else if (UNSUPPORTED_OPS.has(op)) throw new Error(`Hostinger mail search does not understand ${tok}; it takes from:, to:, cc:, subject:, in:, is:unread, is:read, is:starred, has:attachment, newer_than:, older_than:, after:, before:, larger:, smaller: and plain words.`);
    else words.push(tok);
  }
  const [first, second, ...rest] = headerTerms;
  if (first) body[first.field] = first.value;
  if (second) body.header = `${HEADER_FIELDS[second.field]}:${second.value}`;
  if (words.length) body.text = words.join(" ");
  if (flags.length) body.flags = flags;
  const filtered = unread || hasAttachment || rest.length > 0;
  const keep = (m: HostingerMessage) =>
    (!unread || m.unseen === true) &&
    (!hasAttachment || (m.attachments ?? []).some((a) => !a.inline)) &&
    rest.every((t) => fieldText(m, t.field).includes(t.value.toLowerCase()));
  return { scope, body, keep, filtered };
}

// ---- search paging -----------------------------------------------------------------

/** Where the next page starts in each folder searched: an offset into its results, or -1 once it has no more. */
type SearchCursor = Record<string, number>;

function encodeCursor(o: SearchCursor): string {
  return base64Url(JSON.stringify({ v: 1, o }));
}

function decodeCursor(token: string): SearchCursor {
  try {
    const v = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { v?: unknown; o?: unknown };
    if (v.v !== 1 || !v.o || typeof v.o !== "object" || Array.isArray(v.o)) throw new Error("shape");
    const out: SearchCursor = {};
    for (const [k, n] of Object.entries(v.o)) {
      if (typeof n !== "number" || !Number.isInteger(n) || n < -1 || n > 10_000_000) throw new Error("offset");
      out[k] = n;
    }
    return out;
  } catch {
    throw new Error("Invalid pageToken");
  }
}

// ---- header block of a raw message -----------------------------------------------

/** The header block (up to the first empty line) of a raw message, reading at most `max` bytes of the response. */
async function readHead(res: Response, max: number): Promise<string> {
  const end = (s: string) => {
    const m = /\r?\n\r?\n/.exec(s);
    return m ? m.index : -1;
  };
  if (!res.body) {
    const text = await res.text();
    const i = end(text);
    return i < 0 ? text.slice(0, max) : text.slice(0, i);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder("latin1");
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      const i = end(text);
      if (i >= 0) return text.slice(0, i);
      if (text.length >= max) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text.slice(0, max);
}

/** Header name (lower-case) → unfolded value; the first occurrence wins. */
export function parseHeaderBlock(head: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const m = /^([!-9;-~]+):[ \t]*(.*)$/.exec(line);
    if (m && !out.has(m[1]!.toLowerCase())) out.set(m[1]!.toLowerCase(), m[2]!.trim());
  }
  return out;
}

// ---- shapes ------------------------------------------------------------------------

function fmtAddress(a: HostingerAddress | null | undefined): string {
  const addr = (a?.address ?? "").trim();
  const name = (a?.name ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!addr) return name;
  if (!name || name.toLowerCase() === addr.toLowerCase()) return addr;
  return /[",<>@;:]/.test(name) ? `"${name.replace(/"/g, "'")}" <${addr}>` : `${name} <${addr}>`;
}

const fmtList = (as: HostingerAddress[] | undefined) => (as ?? []).map(fmtAddress).filter(Boolean).join(", ") || undefined;

/** Bare addresses for the API's recipient arrays (it takes no display names). */
const bareAll = (xs: string[] | undefined) => (xs ?? []).map((x) => parseMailbox(x)?.address ?? x.trim()).filter(Boolean);

interface Located {
  folder: string;
  m: HostingerMessage;
}

export interface HostingerClientOpts {
  /** The Mail API token (never logged or put in an error). */
  token: string;
  /** Resource id of the mailbox this client works on (from GET /api/v1/me). */
  mailboxId: string;
  /** The mailbox's address. */
  address: string;
  fetchImpl?: FetchLike;
  draftRefs?: DraftRefs;
  /** Wait between looks for the sent copy; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  base?: string;
}

/** The mailboxes a Mail API token reaches (GET /api/v1/me). Used to verify a pasted token and for the status check. */
export async function hostingerMailboxes(token: string, fetchImpl: FetchLike = fetch, base = HOSTINGER_MAIL_API): Promise<HostingerMailbox[]> {
  const res = await fetchWithRetry(fetchImpl, `${base}/api/v1/me`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } }, { idempotent: true });
  if (!res.ok) throw await apiError(res);
  const body = (await res.json()) as { data?: { mailboxes?: { resourceId?: unknown; address?: unknown }[] } };
  return (body.data?.mailboxes ?? [])
    .filter((m): m is { resourceId: string; address: string } => typeof m.resourceId === "string" && typeof m.address === "string")
    .map((m) => ({ resourceId: m.resourceId, address: m.address.toLowerCase() }));
}

async function apiError(res: Response): Promise<HostingerError> {
  let detail = "";
  let code: string | undefined;
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    if (typeof body.error === "string") detail = body.error.slice(0, 300);
    if (typeof body.code === "string") code = body.code.slice(0, 80);
  } catch {
    /* no JSON body */
  }
  const hint =
    res.status === 401
      ? " (the API token is missing, revoked or not a Mail API token; replace it on /connect)"
      : res.status === 403
        ? " (the API token does not cover this mailbox; replace it on /connect)"
        : "";
  return new HostingerError(`Hostinger Mail API ${res.status}${detail ? `: ${detail}` : ""}${hint}`, res.status, code);
}

export class HostingerMailClient {
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly root: string;
  private readonly address: string;
  private readonly draftRefs?: DraftRefs;
  private readonly sleep: (ms: number) => Promise<void>;
  private folderList?: Promise<HostingerFolder[]>;
  /** Messages a search of this request returned, by id: their thread summary needs no second request. */
  private readonly searchHits = new Map<string, Located>();

  constructor(opts: HostingerClientOpts) {
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.root = `${(opts.base ?? HOSTINGER_MAIL_API).replace(/\/$/, "")}/api/v1/mailboxes/${encodeURIComponent(opts.mailboxId)}`;
    this.address = opts.address.toLowerCase();
    this.draftRefs = opts.draftRefs;
    this.sleep = opts.sleep ?? ((ms) => defaultSleep(ms));
  }

  // ---- transport -------------------------------------------------------------------

  /** `safe`: the call changes nothing, so it may be repeated (a POST search). `noRetry` for sends. */
  private async request(path: string, init: RequestInit = {}, opts: { safe?: boolean; noRetry?: boolean } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    const res = await fetchWithRetry(this.fetchImpl, `${this.root}${path}`, { ...init, headers }, { idempotent: opts.safe ?? isIdempotentMethod(init.method), noRetry: opts.noRetry });
    if (!res.ok) throw await apiError(res);
    return res;
  }

  private async data<T>(path: string, init: RequestInit = {}, opts: { safe?: boolean; noRetry?: boolean } = {}): Promise<T> {
    return ((await (await this.request(path, init, opts)).json()) as { data: T }).data;
  }

  private send(method: string, path: string, body: unknown, opts: { safe?: boolean; noRetry?: boolean } = {}): Promise<Response> {
    return this.request(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, opts);
  }

  private msgPath(folder: string, uid?: number): string {
    return `/folders/${encodeURIComponent(folder)}/messages${uid === undefined ? "" : `/${uid}`}`;
  }

  private attachmentPath(folder: string, uid: number, attachmentId: string): string {
    if (!attachmentId || attachmentId === "." || attachmentId === "..") throw new Error("Invalid attachment id");
    return `${this.msgPath(folder, uid)}/attachments/${encodeURIComponent(attachmentId)}`;
  }

  // ---- folders ---------------------------------------------------------------------

  private folders(): Promise<HostingerFolder[]> {
    this.folderList ??= (async () => {
      const out: HostingerFolder[] = [];
      for (let page = 1; page <= 5; page++) {
        const r = (await (await this.request(`/folders?page=${page}&perPage=100`)).json()) as { data?: HostingerFolder[]; pagination?: { totalPages?: number } };
        out.push(...(r.data ?? []));
        if (page >= (r.pagination?.totalPages ?? 1)) break;
      }
      return out;
    })();
    this.folderList.catch(() => (this.folderList = undefined));
    return this.folderList;
  }

  /** Path of a system folder (INBOX by name, the others by their SPECIAL-USE attribute, else by a usual name). */
  private async systemFolder(label: SystemFolder | "ARCHIVE"): Promise<string | undefined> {
    const all = await this.folders();
    if (label === "INBOX") return all.find((f) => f.path.toUpperCase() === "INBOX")?.path ?? "INBOX";
    const want = SPECIAL_USE[label];
    return (all.find((f) => (f.specialUse ?? "").toLowerCase() === want.use) ?? all.find((f) => !f.specialUse && want.name.test(f.name)))?.path;
  }

  private async requireFolder(label: SystemFolder | "ARCHIVE"): Promise<string> {
    const path = await this.systemFolder(label);
    if (path) return path;
    const name = label === "ARCHIVE" ? "Archive" : label === "SENT" ? "Sent" : label === "DRAFT" ? "Drafts" : label === "SPAM" ? "Junk" : "Trash";
    throw new Error(`This Hostinger mailbox has no ${name} folder${label === "ARCHIVE" ? "; create one (mail_label_create with name Archive), then archive again" : ""}.`);
  }

  /** The system label a folder stands for, or undefined for an ordinary folder. */
  private async systemLabelOf(folder: string): Promise<SystemFolder | undefined> {
    for (const l of ["INBOX", "SENT", "DRAFT", "SPAM", "TRASH"] as const) if ((await this.systemFolder(l)) === folder) return l;
    return undefined;
  }

  private async foldersFor(scope: FolderScope): Promise<string[]> {
    if (scope.kind === "system") return [await this.requireFolder(scope.label)];
    const all = await this.folders();
    if (scope.kind === "named") {
      const want = scope.name.toLowerCase();
      const hit = all.find((f) => f.path === scope.name) ?? all.find((f) => f.path.toLowerCase() === want || f.name.toLowerCase() === want);
      if (!hit) throw new Error(`No folder "${scope.name}" in this mailbox. Folders: ${all.map((f) => f.path).join(", ") || "none"}`);
      return [hit.path];
    }
    const skip = new Set<string | undefined>(scope.kind === "all" ? [] : [await this.systemFolder("DRAFT"), await this.systemFolder("SPAM"), await this.systemFolder("TRASH")]);
    const first = [await this.systemFolder("INBOX"), await this.systemFolder("SENT")].filter((p): p is string => !!p);
    const rest = all.map((f) => f.path).filter((p) => !first.includes(p));
    return [...new Set([...first, ...rest])].filter((p) => !skip.has(p)).slice(0, MAX_SEARCH_FOLDERS);
  }

  // ---- messages --------------------------------------------------------------------

  private async page(folder: string, body: HostingerSearch, opts: { page?: number; perPage: number; sort?: string }): Promise<{ items: HostingerMessage[]; totalPages: number; total: number }> {
    const q = new URLSearchParams({ page: String(opts.page ?? 1), perPage: String(Math.min(Math.max(opts.perPage, 1), 100)), sort: opts.sort ?? "-date" });
    const searching = Object.keys(body).length > 0;
    const res = searching ? await this.send("POST", `${this.msgPath(folder)}/search?${q}`, body, { safe: true }) : await this.request(`${this.msgPath(folder)}?${q}`);
    const r = (await res.json()) as { data?: HostingerMessage[]; pagination?: { totalPages?: number; total?: number } };
    return { items: r.data ?? [], totalPages: r.pagination?.totalPages ?? 1, total: r.pagination?.total ?? r.data?.length ?? 0 };
  }

  private message(folder: string, uid: number): Promise<HostingerMessage> {
    return this.data<HostingerMessage>(this.msgPath(folder, uid));
  }

  /** Headers the message resource lacks (Reply-To, References), from the start of the raw source. Never fails a read. */
  private async sourceHeaders(folder: string, uid: number): Promise<Map<string, string>> {
    try {
      const res = await this.request(`${this.msgPath(folder, uid)}/source`, { headers: { Accept: "message/rfc822, application/json" } });
      return parseHeaderBlock(await readHead(res, MAX_HEAD_BYTES));
    } catch {
      return new Map();
    }
  }

  private async labelIds(folder: string, m: HostingerMessage): Promise<string[]> {
    const out: string[] = [(await this.systemLabelOf(folder)) ?? folder];
    if (m.unseen) out.push("UNREAD");
    if ((m.flags ?? []).some((f) => f.toLowerCase() === "\\flagged")) out.push("STARRED");
    return out;
  }

  private async toGmail(at: Located, extra: { threadId?: string; text?: { text?: string | null; html?: string | null }; headers?: Map<string, string>; minimal?: boolean } = {}): Promise<GmailMessage> {
    const { folder, m } = at;
    const id = hostingerId(folder, m.uid);
    const ms = m.date ? Date.parse(m.date) : NaN;
    const base: GmailMessage = { id, threadId: extra.threadId ?? id, labelIds: await this.labelIds(folder, m), snippet: "", internalDate: Number.isFinite(ms) ? String(ms) : undefined, sizeEstimate: m.size };
    if (extra.minimal) return base;
    const files = (m.attachments ?? []).filter((a) => a.id);
    const headers: GmailHeader[] = [];
    const add = (name: string, value: string | undefined | null) => void (value ? headers.push({ name, value }) : undefined);
    add("From", fmtAddress(m.from));
    add("To", fmtList(m.to));
    add("Cc", fmtList(m.cc));
    add("Bcc", fmtList(m.bcc));
    // Reply-To is written by the sender: only its addresses are kept (the display names may be encoded words).
    add("Reply-To", (extra.headers?.get("reply-to")?.match(/[^\s<>,;:"()]+@[^\s<>,;:"()]+/g) ?? []).join(", "));
    headers.push({ name: "Subject", value: m.subject ?? "" });
    add("Date", Number.isFinite(ms) ? new Date(ms).toUTCString() : undefined);
    add("Message-ID", m.messageId ? `<${bareMessageId(m.messageId)}>` : undefined);
    add("In-Reply-To", m.inReplyTo ? `<${bareMessageId(m.inReplyTo)}>` : undefined);
    add("References", extra.headers?.get("references"));
    headers.push({ name: "Content-Type", value: files.some((a) => !a.inline) ? "multipart/mixed" : "multipart/alternative" });
    const parts: GmailPart[] = [];
    if (extra.text?.text) parts.push({ partId: "text", mimeType: "text/plain", body: { data: base64Url(extra.text.text) } });
    if (extra.text?.html) parts.push({ partId: "html", mimeType: "text/html", body: { data: base64Url(extra.text.html) } });
    files.forEach((a, i) => {
      const cid = bareMessageId(a.contentId);
      parts.push({
        partId: a.id,
        mimeType: a.contentType || "application/octet-stream",
        filename: a.filename?.trim() || (a.inline ? `inline-${i + 1}` : "attachment"),
        ...(cid ? { headers: [{ name: "Content-ID", value: `<${cid}>` }] } : {}),
        body: { attachmentId: a.id, size: a.sizeBytes ?? 0 },
      });
    });
    return { ...base, payload: { mimeType: headers.at(-1)!.value, headers, parts } };
  }

  private text(folder: string, uid: number): Promise<{ text?: string | null; html?: string | null }> {
    return this.data(`${this.msgPath(folder, uid)}/text`);
  }

  async getMessage(id: string, format: MessageFormat): Promise<GmailMessage> {
    const { folder, uid } = parseHostingerId(id);
    const m = await this.message(folder, uid);
    if (format !== "full") return this.toGmail({ folder, m }, { minimal: format === "minimal" });
    const [text, headers] = await Promise.all([this.text(folder, uid), this.sourceHeaders(folder, uid)]);
    return this.toGmail({ folder, m }, { text, headers });
  }

  /** The message with its HTML body where it has one (for forwarding); `full` already carries both bodies. */
  getMessageRich(id: string): Promise<GmailMessage> {
    return this.getMessage(id, "full");
  }

  /** Bytes of an attachment, base64url like Gmail's attachments.get. */
  async getAttachment(messageId: string, attachmentId: string): Promise<{ size?: number; data: string }> {
    const { folder, uid } = parseHostingerId(messageId);
    const res = await this.request(this.attachmentPath(folder, uid, attachmentId), { headers: { Accept: "application/octet-stream, application/json" } });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { size: bytes.length, data: base64Url(bytes) };
  }

  // ---- search and threads ------------------------------------------------------------

  /**
   * One result per message (its id is also its thread id), newest first, at most `maxResults`, from the folders the
   * query names: Inbox, Sent and the other folders except Drafts, Junk and Trash by default (at most
   * MAX_SEARCH_FOLDERS). Each folder is asked for one page; the pages are merged by date and cut at `maxResults`.
   * `pageToken` records how far each folder has been read. A page can be shorter than `maxResults` (a folder's page ran
   * out while it has more, or results were filtered here): follow nextPageToken.
   */
  async listThreads(opts: { q: string; maxResults: number; pageToken?: string }): Promise<{ threads?: { id: string; snippet?: string }[]; nextPageToken?: string; resultSizeEstimate?: number }> {
    const cursor = opts.pageToken === undefined ? {} : decodeCursor(opts.pageToken);
    const q = toHostingerSearch(opts.q);
    const per = Math.min(Math.max(Math.floor(opts.maxResults), 1), 100);
    const folders = (await this.foldersFor(q.scope)).filter((f) => (cursor[f] ?? 0) >= 0);
    const pages = await Promise.all(
      folders.map(async (folder) => {
        const start = cursor[folder] ?? 0;
        const r = await this.page(folder, q.body, { page: Math.floor(start / per) + 1, perPage: per });
        const raw = r.items.slice(start % per);
        const passing = raw.map((m, index) => ({ m, index })).filter((x) => q.keep(x.m));
        return { folder, start, raw, passing, total: r.total, more: raw.length > 0 && start + raw.length < r.total };
      }),
    );
    const candidates = pages.flatMap((p) => p.passing.map((x, k) => ({ folder: p.folder, m: x.m, index: x.index, endsPage: p.more && k === p.passing.length - 1 })));
    candidates.sort((a, b) => (Date.parse(b.m.date ?? "") || 0) - (Date.parse(a.m.date ?? "") || 0));
    const chosen: typeof candidates = [];
    for (const c of candidates) {
      chosen.push(c);
      // Past a folder's last fetched match there may be newer mail than the other folders' next ones: stop here.
      if (chosen.length >= per || c.endsPage) break;
    }
    for (const h of chosen) this.searchHits.set(hostingerId(h.folder, h.m.uid), { folder: h.folder, m: h.m });
    const next: SearchCursor = {};
    for (const f of Object.keys(cursor)) if (cursor[f] === -1) next[f] = -1;
    for (const p of pages) {
      const taken = chosen.filter((c) => c.folder === p.folder);
      const at = taken.length ? p.start + Math.max(...taken.map((c) => c.index)) + 1 : p.passing.length ? p.start : p.start + p.raw.length;
      next[p.folder] = p.raw.length === 0 || at >= p.total ? -1 : at;
    }
    const more = Object.values(next).some((n) => n >= 0);
    return {
      threads: chosen.map((h) => ({ id: hostingerId(h.folder, h.m.uid) })),
      ...(more ? { nextPageToken: encodeCursor(next) } : {}),
      resultSizeEstimate: q.filtered ? chosen.length : pages.reduce((n, p) => n + p.total, 0),
    };
  }

  /**
   * Ids of messages in Sent since `since`, newest first, at most `max` (mail_followups). Not remembered as search
   * hits, so getThread looks up each one's conversation.
   */
  async listSentMessages(opts: { since: Date; max: number; query?: string }): Promise<string[]> {
    const sent = await this.requireFolder("SENT");
    const q = toHostingerSearch(opts.query ?? "");
    const { items } = await this.page(sent, { ...q.body, since: ymd(opts.since.getTime()) }, { perPage: opts.max });
    return items
      .filter(q.keep)
      .slice(0, opts.max)
      .map((m) => hostingerId(sent, m.uid));
  }

  /**
   * The conversation around a message: the messages whose References name the conversation's first message, and that
   * first message itself, looked for in the folders a search covers (Inbox, Sent, Archive and the other folders, not
   * Drafts, Junk or Trash) and in the message's own folder. The root comes from the anchor's References (read
   * from its source only when it is a reply). Oldest first, at most MAX_THREAD_MESSAGES.
   */
  private async conversation(anchor: Located): Promise<Located[]> {
    const own = bareMessageId(anchor.m.messageId);
    let root = own;
    let anchorHeaders: Map<string, string> | undefined;
    if (anchor.m.inReplyTo) {
      anchorHeaders = await this.sourceHeaders(anchor.folder, anchor.m.uid);
      root = messageIds(anchorHeaders.get("references"))[0] ?? bareMessageId(anchor.m.inReplyTo);
    }
    const found = new Map<string, Located>([[hostingerId(anchor.folder, anchor.m.uid), anchor]]);
    if (root) {
      const folders = [...new Set([...(await this.foldersFor({ kind: "default" })), anchor.folder])];
      const lookups = folders.flatMap((folder) => [
        this.page(folder, { header: `References:${root}` }, { perPage: MAX_THREAD_MESSAGES }).then((r) => ({ folder, items: r.items })),
        ...(root === own ? [] : [this.page(folder, { header: `Message-ID:${root}` }, { perPage: 5 }).then((r) => ({ folder, items: r.items.filter((m) => bareMessageId(m.messageId) === root) }))]),
      ]);
      for (const r of await Promise.all(lookups)) for (const m of r.items) found.set(hostingerId(r.folder, m.uid), { folder: r.folder, m });
    }
    const time = (x: Located) => Date.parse(x.m.date ?? "") || 0;
    return [...found.values()].sort((a, b) => time(a) - time(b) || a.m.uid - b.m.uid).slice(-MAX_THREAD_MESSAGES);
  }

  /**
   * `minimal`: the message itself. `metadata` for a message this request's search returned: that message alone (the
   * search summary). Otherwise the conversation; the thread's id is its oldest message's id, so two messages of one
   * conversation give the same thread. The newest message from someone else also carries Reply-To and References.
   */
  async getThread(id: string, format: MessageFormat): Promise<GmailThread> {
    const hit = this.searchHits.get(id);
    if (hit && format === "metadata") return { id, messages: [await this.toGmail(hit)] };
    const { folder, uid } = parseHostingerId(id);
    const anchor: Located = hit ?? { folder, m: await this.message(folder, uid) };
    if (format === "minimal") return { id, messages: [await this.toGmail(anchor, { minimal: true })] };
    const conv = await this.conversation(anchor);
    const first = conv[0]!;
    const threadId = hostingerId(first.folder, first.m.uid);
    const last = conv.at(-1)!;
    const lastHeaders = (last.m.from?.address ?? "").toLowerCase() === this.address ? undefined : await this.sourceHeaders(last.folder, last.m.uid);
    const messages: GmailMessage[] = [];
    for (let i = 0; i < conv.length; i += 5) {
      messages.push(
        ...(await Promise.all(
          conv.slice(i, i + 5).map(async (at) => this.toGmail(at, { threadId, ...(at === last && lastHeaders ? { headers: lastHeaders } : {}), ...(format === "full" ? { text: await this.text(at.folder, at.m.uid) } : {}) })),
        )),
      );
    }
    return { id: threadId, messages };
  }

  // ---- labels ------------------------------------------------------------------------

  async listLabels(): Promise<GmailLabel[]> {
    const all = await this.folders();
    const system: GmailLabel[] = SYSTEM_LABELS.map((id) => ({ id, name: id, type: "system" as const }));
    const taken = new Set<string>();
    for (const l of ["INBOX", "SENT", "DRAFT", "SPAM", "TRASH"] as const) {
      const path = await this.systemFolder(l);
      const f = all.find((x) => x.path === path);
      if (!f) continue;
      taken.add(f.path);
      const label = system.find((s) => s.id === l)!;
      label.messagesTotal = f.messageCount;
      label.messagesUnread = f.unreadCount;
    }
    return [...system, ...all.filter((f) => !taken.has(f.path)).map((f) => ({ id: f.path, name: f.path, type: "user" as const, messagesTotal: f.messageCount, messagesUnread: f.unreadCount }))];
  }

  /** A label is a folder here. */
  async createLabel(name: string): Promise<GmailLabel> {
    const f = await this.data<HostingerFolder>("/folders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
    this.folderList = undefined;
    return { id: f.path, name: f.path, type: "user" };
  }

  /** Where a label change sends a message, if anywhere. */
  private async destination(folder: string, add: string[], remove: string[]): Promise<string | undefined> {
    for (const l of [...add, ...remove]) if (l === "SENT" || l === "DRAFT") throw new Error(`${l} cannot be added or removed on Hostinger mail`);
    const current = await this.systemLabelOf(folder);
    const all = await this.folders();
    const isFolder = (l: string) => !SYSTEM_LABELS.includes(l) && all.some((f) => f.path === l);
    for (const l of [...add, ...remove]) if (!SYSTEM_LABELS.includes(l) && !isFolder(l)) throw new Error(`Unknown label "${l}" on this Hostinger mailbox (labels are its folders).`);
    const addFolders = add.filter(isFolder);
    if (addFolders.length > 1) throw new Error(`A Hostinger message is in one folder at a time; add one folder label, not ${addFolders.join(" and ")}.`);
    let dest: string | undefined;
    if (add.includes("TRASH")) dest = await this.requireFolder("TRASH");
    else if (add.includes("SPAM")) dest = await this.requireFolder("SPAM");
    else if (addFolders[0]) dest = addFolders[0];
    else if (add.includes("INBOX")) dest = current === "SENT" || current === "DRAFT" ? undefined : await this.requireFolder("INBOX");
    else if (remove.includes("INBOX") && current === "INBOX") dest = await this.requireFolder("ARCHIVE");
    else if ((remove.includes("TRASH") && current === "TRASH") || (remove.includes("SPAM") && current === "SPAM") || (!current && remove.includes(folder))) dest = await this.requireFolder("INBOX");
    return dest === folder ? undefined : dest;
  }

  /** Apply a label change to one message; returns where it is afterwards (a move gives it a new UID). */
  private async applyLabels(at: Located, add: string[], remove: string[]): Promise<Located> {
    const dest = await this.destination(at.folder, add, remove);
    const addFlags = [...(remove.includes("UNREAD") ? ["\\Seen"] : []), ...(add.includes("STARRED") ? ["\\Flagged"] : [])];
    const removeFlags = [...(add.includes("UNREAD") ? ["\\Seen"] : []), ...(remove.includes("STARRED") ? ["\\Flagged"] : [])];
    if (addFlags.length || removeFlags.length) await this.send("PATCH", this.msgPath(at.folder, at.m.uid), { ...(addFlags.length ? { addFlags } : {}), ...(removeFlags.length ? { removeFlags } : {}) });
    if (!dest) return { folder: at.folder, m: await this.message(at.folder, at.m.uid) };
    await this.send("POST", `${this.msgPath(at.folder, at.m.uid)}/move`, { targetFolder: dest });
    const moved = await this.findMoved(dest, at.m);
    if (!moved) throw new Error(`The message was moved to ${dest}, but its new id could not be found there; search in:${dest} to pick it up again.`);
    return { folder: dest, m: moved };
  }

  /** The message `m` in `folder` after a move: by Message-ID, else the newest message there with the same subject and date. */
  private async findMoved(folder: string, m: HostingerMessage): Promise<HostingerMessage | undefined> {
    const own = bareMessageId(m.messageId);
    if (own) {
      const { items } = await this.page(folder, { header: `Message-ID:${own}` }, { perPage: 5, sort: "-uid" });
      const hit = items.find((x) => bareMessageId(x.messageId) === own);
      if (hit) return hit;
    }
    const { items } = await this.page(folder, {}, { perPage: 10, sort: "-uid" });
    return items.find((x) => (x.subject ?? "") === (m.subject ?? "") && (x.date ?? "") === (m.date ?? ""));
  }

  async modifyMessage(id: string, addLabelIds: string[], removeLabelIds: string[]): Promise<GmailMessage> {
    const { folder, uid } = parseHostingerId(id);
    const after = await this.applyLabels({ folder, m: await this.message(folder, uid) }, addLabelIds, removeLabelIds);
    return this.toGmail(after, { minimal: true });
  }

  /** The change applied to every message of the conversation, one after the other. */
  async modifyThread(id: string, addLabelIds: string[], removeLabelIds: string[]): Promise<GmailThread> {
    const { folder, uid } = parseHostingerId(id);
    const conv = await this.conversation({ folder, m: await this.message(folder, uid) });
    const messages: GmailMessage[] = [];
    for (const at of conv) messages.push(await this.toGmail(await this.applyLabels(at, addLabelIds, removeLabelIds), { minimal: true }));
    return { id, messages };
  }

  // ---- drafts and sending ------------------------------------------------------------

  private outgoing(parts: MimeInput | undefined): Record<string, unknown> {
    if (!parts) throw new Error("Hostinger mail needs the message as parts (recipients, subject, text, html, attachments); this call gave only raw MIME.");
    const displayName = parseMailbox(parts.from)?.name;
    return {
      to: bareAll(parts.to),
      ...(parts.cc?.length ? { cc: bareAll(parts.cc) } : {}),
      ...(parts.bcc?.length ? { bcc: bareAll(parts.bcc) } : {}),
      subject: parts.subject,
      ...(displayName ? { displayName } : {}),
      ...(parts.text ? { text: parts.text } : {}),
      ...(parts.html ? { html: parts.html } : {}),
      ...(parts.attachments?.length
        ? {
            attachments: parts.attachments.map((a) => ({
              filename: a.filename,
              content: Buffer.from(a.bytes).toString("base64"),
              contentType: a.mimeType,
              ...(a.inline && a.contentId ? { cid: a.contentId } : {}),
            })),
          }
        : {}),
    };
  }

  private async draftUid(draftId: string): Promise<{ folder: string; uid: number }> {
    const at = parseHostingerId(draftId);
    if (at.folder !== (await this.requireFolder("DRAFT"))) throw new Error(`${draftId} is not a draft`);
    return at;
  }

  /** What to remember for a draft that answers `threadId` (a message id here): that id and the message's Message-ID. */
  private async replyNote(threadId: string | undefined, previous?: DraftReply): Promise<DraftReply | undefined> {
    const at = tryParseId(threadId);
    if (!at || !threadId) return undefined;
    if (previous?.replyTo === threadId && previous.messageId) return previous;
    try {
      const messageId = bareMessageId((await this.message(at.folder, at.uid)).messageId);
      return { replyTo: threadId, ...(messageId ? { messageId } : {}) };
    } catch (e) {
      // The message has moved since (its id changed): keep what was remembered, which still has its Message-ID.
      if (e instanceof HostingerError && e.status === 404 && previous?.replyTo === threadId) return previous;
      throw e;
    }
  }

  /**
   * `threadId`, when given, is the id of the message this draft answers (remembered for the send). When that cannot be
   * recorded the draft is moved to Trash and the call fails: sent later, it would have left its conversation.
   */
  async createDraft(_raw: string, threadId?: string, parts?: MimeInput): Promise<GmailDraft> {
    const body = this.outgoing(parts);
    const reply = await this.replyNote(threadId);
    if (reply && !this.draftRefs) throw new Error("This Hostinger client cannot remember which message a draft answers; nothing was drafted.");
    const d = await this.data<{ uid: number; folder: string }>("/drafts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const id = hostingerId(d.folder, d.uid);
    if (reply) {
      try {
        await this.draftRefs!.set(d.uid, reply);
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        const binned = await this.send("POST", `${this.msgPath(d.folder, d.uid)}/move`, { targetFolder: await this.requireFolder("TRASH") }).then(
          () => true,
          () => false,
        );
        throw new Error(`The reply draft could not be recorded as part of its conversation (${why}). ${binned ? "The draft was moved to Trash" : `The draft ${id} is still in Drafts; discard it with mail_draft_discard`}; create it again.`);
      }
    }
    return { id, message: { id, threadId: reply?.replyTo ?? id, labelIds: ["DRAFT"] } };
  }

  async getDraft(draftId: string): Promise<{ id: string; message: GmailMessage }> {
    const { folder, uid } = await this.draftUid(draftId);
    return { id: draftId, message: await this.toGmail({ folder, m: await this.message(folder, uid) }) };
  }

  async listDrafts(opts: { maxResults: number; pageToken?: string }): Promise<DraftListPage> {
    const page = opts.pageToken === undefined ? 1 : /^[1-9]\d{0,5}$/.test(opts.pageToken) ? Number(opts.pageToken) : NaN;
    if (!Number.isFinite(page)) throw new Error("Invalid pageToken");
    const folder = await this.requireFolder("DRAFT");
    const r = await this.page(folder, {}, { page, perPage: opts.maxResults });
    const drafts = await Promise.all(r.items.map(async (m) => ({ id: hostingerId(folder, m.uid), message: await this.toGmail({ folder, m }) })));
    return { drafts, ...(r.totalPages > page ? { nextPageToken: String(page + 1) } : {}) };
  }

  /** The message the draft answers, as remembered when it was created; the headers themselves are set by Hostinger at sending. */
  async draftThreading(draftId: string): Promise<DraftThreading> {
    const { folder, uid } = await this.draftUid(draftId);
    await this.message(folder, uid);
    return { threadId: (await this.draftRefs?.get(uid))?.replyTo };
  }

  /**
   * Hostinger replaces the draft and gives it a new UID, so the draft id changes. The replace is not repeated on an
   * unclear answer (a second try would find the old UID gone). A reply note that cannot be saved is reported.
   */
  async updateDraft(draftId: string, _raw: string, threadId?: string, parts?: MimeInput): Promise<GmailDraft & { warning?: string }> {
    const { uid } = await this.draftUid(draftId);
    const body = this.outgoing(parts);
    const previous = tryParseId(threadId) ? await this.draftRefs?.get(uid) : undefined;
    const reply = await this.replyNote(threadId, previous);
    const d = await this.data<{ uid: number; folder: string }>(`/drafts/${uid}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, { safe: false });
    const id = hostingerId(d.folder, d.uid);
    let warning: string | undefined;
    if (d.uid !== uid) await this.draftRefs?.remove(uid).catch(() => undefined);
    if (reply) {
      try {
        if (!this.draftRefs) throw new Error("no place to keep it");
        await this.draftRefs.set(d.uid, reply);
      } catch (e) {
        warning = `The draft was saved as ${id}, but which message it answers could not be recorded (${e instanceof Error ? e.message : String(e)}): sent as it is, it would start a new conversation. Update it once more, or discard it and write the reply again.`;
      }
    }
    return { id, message: { id, threadId: reply?.replyTo ?? id, labelIds: ["DRAFT"] }, ...(warning ? { warning } : {}) };
  }

  /** Discard a draft: move it to Trash (restorable). */
  async trashDraft(draftId: string): Promise<{ id: string; messageId: string }> {
    const { folder, uid } = await this.draftUid(draftId);
    await this.message(folder, uid);
    await this.send("POST", `${this.msgPath(folder, uid)}/move`, { targetFolder: await this.requireFolder("TRASH") });
    await this.draftRefs?.remove(uid).catch(() => undefined);
    return { id: draftId, messageId: draftId };
  }

  /** Highest UID in Sent before a send (0 when empty or unknown), so the sent copy can be told from older mail. */
  private async sentMark(): Promise<{ folder: string; uid: number } | undefined> {
    try {
      const folder = await this.systemFolder("SENT");
      if (!folder) return undefined;
      const { items } = await this.page(folder, {}, { perPage: 1, sort: "-uid" });
      return { folder, uid: items[0]?.uid ?? 0 };
    } catch {
      return undefined;
    }
  }

  /** POST /send (never retried), then the sent copy from Sent. Without it the result has no id and says why. */
  private async deliver(body: Record<string, unknown>, replyTo: string | undefined): Promise<GmailMessage & { warning?: string }> {
    const mark = await this.sentMark();
    const src = tryParseId(replyTo);
    try {
      await this.send("POST", "/send", { ...body, ...(src ? { inReplyTo: { uid: src.uid, folder: src.folder } } : {}) }, { noRetry: true });
    } catch (e) {
      // Not "the draft is gone": the message being answered was not found, and Hostinger sent nothing.
      if (src && e instanceof HostingerError && e.status === 404) throw new HostingerError(`Hostinger could not find the message this mail answers (${replyTo}), so nothing was sent. Read the conversation again and answer its current id.`, 409, e.code);
      throw e;
    }
    const subject = typeof body.subject === "string" ? body.subject : "";
    const str = (k: string) => (Array.isArray(body[k]) ? (body[k] as string[]).join(", ") : "");
    const headers: GmailHeader[] = [
      { name: "From", value: typeof body.displayName === "string" ? `${body.displayName} <${this.address}>` : this.address },
      ...(["to", "cc", "bcc"] as const).filter((k) => str(k)).map((k) => ({ name: k === "to" ? "To" : k === "cc" ? "Cc" : "Bcc", value: str(k) })),
      { name: "Subject", value: subject },
    ];
    let found: HostingerMessage | undefined;
    if (mark) {
      for (const wait of SENT_LOOKUP_WAITS_MS) {
        await this.sleep(wait);
        const items = await this.page(mark.folder, {}, { perPage: 10, sort: "-uid" }).then((r) => r.items, () => [] as HostingerMessage[]);
        found = items.filter((m) => m.uid > mark.uid && (m.subject ?? "") === subject).at(-1);
        if (found) break;
      }
    }
    const id = found && mark ? hostingerId(mark.folder, found.uid) : "";
    return {
      id,
      threadId: id ? (src ? replyTo! : id) : "",
      labelIds: ["SENT"],
      payload: { headers },
      ...(id ? {} : { warning: "Hostinger accepted the message for delivery, but its copy was not in Sent yet, so there is no messageId. Search in:sent in a few seconds to find it; do not send it again." }),
    };
  }

  /** `threadId`, when given, is the id of the message this one answers: Hostinger then sets In-Reply-To and References. */
  async sendMessage(_raw: string, threadId?: string, parts?: MimeInput): Promise<GmailMessage & { warning?: string }> {
    return this.deliver(this.outgoing(parts), threadId);
  }

  /**
   * The API cannot send a draft: read it back (recipients, bodies, attachments), send that as a new message (answering
   * the message remembered for the draft), then move the draft to Trash. A draft that could not be moved is reported.
   */
  async sendDraft(draftId: string): Promise<GmailMessage & { warning?: string }> {
    const { folder, uid } = await this.draftUid(draftId);
    const m = await this.message(folder, uid);
    const addrs = (as: HostingerAddress[] | undefined) => (as ?? []).map((a) => (a.address ?? "").trim()).filter(Boolean);
    if (addrs(m.to).length + addrs(m.cc).length + addrs(m.bcc).length === 0) throw new HostingerError(`Draft ${draftId} has no recipients. Nothing was sent.`, 422);
    const text = await this.text(folder, uid);
    const attachments = [];
    for (const a of (m.attachments ?? []).filter((x) => x.id)) {
      const res = await this.request(this.attachmentPath(folder, uid, a.id), { headers: { Accept: "application/octet-stream, application/json" } });
      const cid = bareMessageId(a.contentId);
      attachments.push({ filename: a.filename?.trim() || "attachment", content: Buffer.from(await res.arrayBuffer()).toString("base64"), contentType: a.contentType || "application/octet-stream", ...(a.inline && cid ? { cid } : {}) });
    }
    // Read before anything is sent: a note that cannot be read must not turn a reply into a new conversation.
    const reply = await this.locateReply(await this.draftRefs?.get(uid));
    const displayName = (m.from?.name ?? "").trim();
    const sent = await this.deliver(
      {
        to: addrs(m.to),
        ...(addrs(m.cc).length ? { cc: addrs(m.cc) } : {}),
        ...(addrs(m.bcc).length ? { bcc: addrs(m.bcc) } : {}),
        subject: m.subject ?? "",
        ...(displayName && displayName.toLowerCase() !== this.address ? { displayName } : {}),
        ...(text.text ? { text: text.text } : {}),
        ...(text.html ? { html: text.html } : {}),
        ...(attachments.length ? { attachments } : {}),
      },
      reply.replyTo,
    );
    let leftover: string | undefined;
    try {
      await this.send("POST", `${this.msgPath(folder, uid)}/move`, { targetFolder: await this.requireFolder("TRASH") });
      await this.draftRefs?.remove(uid).catch(() => undefined);
    } catch (e) {
      leftover = `The mail was sent, but the draft ${draftId} could not be moved to Trash (${e instanceof Error ? e.message : String(e)}); discard it with mail_draft_discard so it is not sent twice.`;
    }
    const lost = reply.lost ? "The message this draft answered could not be found any more (deleted, or out of reach of a search), so the mail went out as a new conversation." : undefined;
    const warning = [sent.warning, lost, leftover].filter(Boolean).join(" ");
    return { ...sent, ...(warning ? { warning } : {}) };
  }

  /**
   * Where the message a draft answers is now. Its remembered id still holds unless it was moved; then it is found again
   * by its Message-ID in any folder (at most MAX_SEARCH_FOLDERS). `lost`: remembered but not found anywhere.
   */
  private async locateReply(note: DraftReply | undefined): Promise<{ replyTo?: string; lost?: boolean }> {
    if (!note) return {};
    const at = tryParseId(note.replyTo);
    if (at) {
      try {
        const m = await this.message(at.folder, at.uid);
        if (!note.messageId || bareMessageId(m.messageId) === note.messageId) return { replyTo: note.replyTo };
      } catch (e) {
        if (!(e instanceof HostingerError) || e.status !== 404) throw e;
      }
    }
    if (note.messageId) {
      const folders = await this.foldersFor({ kind: "all" });
      const hits = await Promise.all(
        folders.map(async (folder) => {
          const { items } = await this.page(folder, { header: `Message-ID:${note.messageId}` }, { perPage: 5, sort: "-uid" });
          const hit = items.find((x) => bareMessageId(x.messageId) === note.messageId);
          return hit ? hostingerId(folder, hit.uid) : undefined;
        }),
      );
      const found = hits.find((h) => h !== undefined);
      if (found) return { replyTo: found };
    }
    return { lost: true };
  }

  /** The mailbox's own address; the API offers no aliases as senders and no stored display name or signature. */
  async listSendAs(): Promise<SendAs[]> {
    return [{ sendAsEmail: this.address, displayName: "", isPrimary: true, verificationStatus: "accepted", signature: "" }];
  }
}

/** Hostinger webmail (it has no links to a single message or folder). */
export function hostingerWebLink(): string {
  return HOSTINGER_WEBMAIL;
}
