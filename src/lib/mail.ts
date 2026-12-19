/**
 * The operations behind the mail_* tools: per-account Gmail, Outlook or Hostinger context with the
 * scope gate, message composition (Drive attachments, reply headers), reply
 * recipient logic and label changes. Tool handlers in tools-mail.ts stay thin.
 */
import { assertAccountWritable, assertMailAllowed, type MailNeed } from "./access";
import { appendAudit, type AuditEntry } from "./audit";
import { baseUrl } from "./config";
import { assertWritable, checkName, ctxFor, currentDriveFetch, ownerLabel, resolvePutTarget, toResult, type FileResult } from "./ctx";
import { FOLDER_MIME } from "./drive";
import {
  bodiesOf,
  contentIds,
  extractEmail,
  GmailClient,
  header,
  isoDate,
  latestMessage,
  parseAddressList,
  parseMessage,
  type AttachmentInfo,
  type FetchLike,
  type GmailDraft,
  type GmailMessage,
  type SendAs,
} from "./gmail";
import { HostingerMailClient, hostingerWebLink } from "./hostinger";
import { hostingerDraftRefs, hostingerMailboxId, hostingerToken } from "./hostinger-account";
import { base64Url, buildMime, cidFor, decodeBase64Url, htmlToText, isBareAddress, parseMailbox, plainToHtml, renderHtml, sanitizeEmailHtml, type MimeAttachment, type MimeInput } from "./mime";
import { isGoogleNativeMime } from "./naming";
import { NotAFileAttachment, OutlookClient, outlookWebLink } from "./outlook";
import { currentProviderFetch } from "./providers/env";
import { PROVIDER_NAMES } from "./providers/guards";
import { providerForAccount } from "./providers/index";
import { providerAccessToken } from "./providers/tokens";
import { MAX_READ_BYTES, NoTextError, paginate, pickReader, readContent } from "./readers";
import { accessTokenFor, accountProvider, getAccount, mailGranted, type Account } from "./store";
import { uploadBytes } from "./upload";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Cap for one attachment given as contentBase64. */
export const MAX_CONTENT_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Google-native types that can be exported to PDF for attaching. */
const PDF_EXPORTABLE = new Set([
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.spreadsheet",
  "application/vnd.google-apps.presentation",
  "application/vnd.google-apps.drawing",
]);

let mailFetch: FetchLike | undefined;

/** Test seam: route every GmailClient, OutlookClient and HostingerMailClient through this fetch. */
export function setMailFetch(f: FetchLike | undefined) {
  mailFetch = f;
}

/** The fetch the mail clients of `provider` use (the test seam when set). */
export function mailFetchFor(provider: "google" | "microsoft"): FetchLike {
  return mailFetch ?? (provider === "microsoft" ? currentProviderFetch() : fetch);
}

/** A sent message as a client returns it; `warning` says what the caller should pass on (Hostinger: no id yet, a draft left behind). */
export type SentMessage = GmailMessage & { warning?: string };

/**
 * The calls the mail tools make; GmailClient, OutlookClient and HostingerMailClient implement them with Gmail's
 * shapes. The compose calls also get the parts the MIME was built from (`Composed.parts`): Gmail and Outlook take the
 * raw MIME and ignore them, Hostinger's JSON API takes the parts and ignores the MIME.
 */
export type MailClient = Pick<
  GmailClient,
  | "listThreads"
  | "getThread"
  | "getMessage"
  | "getMessageRich"
  | "getAttachment"
  | "listLabels"
  | "createLabel"
  | "getDraft"
  | "listDrafts"
  | "draftThreading"
  | "trashDraft"
  | "modifyMessage"
  | "modifyThread"
  | "listSendAs"
> & {
  createDraft(raw: string, threadId?: string, parts?: MimeInput): Promise<GmailDraft>;
  updateDraft(draftId: string, raw: string, threadId?: string, parts?: MimeInput): Promise<GmailDraft & { warning?: string }>;
  sendDraft(draftId: string): Promise<SentMessage>;
  sendMessage(raw: string, threadId?: string, parts?: MimeInput): Promise<SentMessage>;
};

/** Providers that have a mailbox behind the mail tools. */
export type MailProvider = "google" | "microsoft" | "hostinger";

export interface MailCtx {
  account: Account;
  provider: MailProvider;
  client: MailClient;
  /** Lower-cased address of the connected account; used as the sender and to exclude oneself from reply-all. */
  email: string;
  /** Send-as list, fetched at most once per request (sendAsList). */
  sendAs?: Promise<SendAs[]>;
}

export function gmailNotGranted(label: string): Error {
  return new Error(`Gmail not granted for ${label}; open ${baseUrl()}/connect and grant Gmail access`);
}

export function outlookNotGranted(label: string): Error {
  return new Error(`Outlook mail not granted for ${label}; open ${baseUrl()}/connect and use Reconnect on its card to grant mail access`);
}

/**
 * Mail context for `label` (Gmail for Google accounts, Outlook for Microsoft accounts, the Mail API for Hostinger
 * mailboxes). `need` is checked against the account's mode and mail setting before any provider call (read-only accounts cannot draft, send or
 * relabel; mail "off" blocks everything; mail "draft" blocks sending).
 */
export async function mailCtxFor(label: string, need: MailNeed = "read"): Promise<MailCtx> {
  // Fresh read (not the per-instance cache): mode and mail mode are access controls and must apply at once.
  const account = await getAccount(label, { fresh: true });
  const provider = accountProvider(account);
  if (provider !== "google" && provider !== "microsoft" && provider !== "hostinger") {
    const pointer = provider === "dropbox" || provider === "supabase" ? "" : ` Use the ${provider}_* tools for it.`;
    throw new Error(`"${label}" is a ${PROVIDER_NAMES[provider]} account; the mail tools work on Google (Gmail), Microsoft (Outlook) and Hostinger mail accounts only.${pointer}`);
  }
  assertMailAllowed(account, need);
  if (!mailGranted(account)) throw provider === "microsoft" ? outlookNotGranted(label) : gmailNotGranted(label);
  const email = account.email.toLowerCase();
  if (provider === "hostinger") {
    const client = new HostingerMailClient({ token: hostingerToken(account), mailboxId: hostingerMailboxId(account), address: email, fetchImpl: mailFetch ?? currentProviderFetch(), draftRefs: hostingerDraftRefs(account.label) });
    return { account, provider, client, email };
  }
  if (provider === "microsoft") {
    return { account, provider, client: new OutlookClient(await providerAccessToken(account), mailFetch ?? currentProviderFetch()), email };
  }
  return { account, provider, client: new GmailClient(await accessTokenFor(account), mailFetch ?? fetch), email };
}

export function gmailWebLink(email: string, threadId: string | undefined, folder: "all" | "drafts" = "all"): string {
  const base = `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}`;
  return threadId ? `${base}#${folder}/${threadId}` : `${base}#${folder}`;
}

/** Web link for the account's mailbox: a Gmail thread link, Outlook on the web, or Hostinger's webmail. */
export function mailWebLink(c: Pick<MailCtx, "provider" | "email">, threadId: string | undefined, folder: "all" | "drafts" = "all"): string {
  if (c.provider === "hostinger") return hostingerWebLink();
  return c.provider === "microsoft" ? outlookWebLink(c.email, folder) : gmailWebLink(c.email, threadId, folder);
}

// ---- attachments -------------------------------------------------------------

interface InlineOpts {
  /** Send as an inline part (multipart/related) that the HTML references as `cid:<cid>`. */
  inline?: boolean;
  /** Content-ID for an inline part; default: the filename with anything but letters, digits, dots, underscores and hyphens replaced. */
  cid?: string;
}

export interface DriveAttachmentRef extends InlineOpts {
  driveFileId: string;
  /** Account that holds the file; defaults to the sending account. */
  account?: string;
}

/** Content generated on the fly (base64). */
export interface ContentAttachmentRef extends InlineOpts {
  filename: string;
  mimeType: string;
  contentBase64: string;
}

export type AttachmentRef = DriveAttachmentRef | ContentAttachmentRef;

export interface AttachmentSummary {
  /** Drive (or OneDrive/Dropbox) file id; absent for contentBase64 attachments and forwarded ones. */
  driveFileId?: string;
  account?: string;
  filename: string;
  mimeType: string;
  size: number;
  inline?: boolean;
  cid?: string;
  /** Where the bytes came from when not from a cloud file. */
  source?: "content" | "forwarded";
}

const capError = (detail: string) => new Error(`Attachments exceed ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB in total (${detail})`);

function decodeContent(ref: ContentAttachmentRef): Uint8Array {
  const b64 = ref.contentBase64.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64)) throw new Error(`contentBase64 of ${ref.filename} is not base64`);
  if (Math.floor((b64.length * 3) / 4) > MAX_CONTENT_ATTACHMENT_BYTES + 3) throw new Error(`${ref.filename} is over ${MAX_CONTENT_ATTACHMENT_BYTES / (1024 * 1024)} MB; contentBase64 attachments are capped at that size each`);
  const bytes = decodeBase64Url(b64.replace(/=+$/, ""));
  if (bytes.length > MAX_CONTENT_ATTACHMENT_BYTES) throw new Error(`${ref.filename} is over ${MAX_CONTENT_ATTACHMENT_BYTES / (1024 * 1024)} MB; contentBase64 attachments are capped at that size each`);
  return bytes;
}

/** Inline flag and Content-ID for a part; cids must be unique within the message. */
function inlineOf(ref: InlineOpts, filename: string, used: Set<string>): Pick<MimeAttachment, "inline" | "contentId"> {
  if (!ref.inline) {
    if (ref.cid !== undefined) throw new Error(`cid given for ${filename} without inline: true`);
    return {};
  }
  const cid = ref.cid ?? cidFor(filename);
  if (used.has(cid.toLowerCase())) throw new Error(`Two inline parts share the cid "${cid}"; give each a distinct cid`);
  used.add(cid.toLowerCase());
  return { inline: true, contentId: cid };
}

const summaryInline = (p: MimeAttachment) => (p.inline ? { inline: true, cid: p.contentId } : {});

/**
 * Attachments for a message: Drive files downloaded through their owning account's token (Google-native files are
 * exported to PDF), OneDrive/Dropbox files through their adapter, and contentBase64 parts (each capped at
 * MAX_CONTENT_ATTACHMENT_BYTES). Total capped at MAX_ATTACHMENT_BYTES, counting `alreadyBytes`.
 */
export async function loadAttachments(refs: AttachmentRef[] | undefined, defaultAccount: string, alreadyBytes = 0): Promise<{ parts: MimeAttachment[]; summary: AttachmentSummary[] }> {
  const parts: MimeAttachment[] = [];
  const summary: AttachmentSummary[] = [];
  const cids = new Set<string>();
  let total = alreadyBytes;
  for (const ref of refs ?? []) {
    if ("contentBase64" in ref) {
      if (!ref.filename.trim() || /[\u0000-\u001f\u007f/\\]/.test(ref.filename)) throw new Error(`Attachment filename "${ref.filename}" is not usable; give a plain file name`);
      const bytes = decodeContent(ref);
      total += bytes.length;
      if (total > MAX_ATTACHMENT_BYTES) throw capError(`after ${ref.filename}`);
      const part: MimeAttachment = { filename: ref.filename, mimeType: ref.mimeType, bytes, ...inlineOf(ref, ref.filename, cids) };
      parts.push(part);
      summary.push({ source: "content", filename: ref.filename, mimeType: ref.mimeType, size: bytes.length, ...summaryInline(part) });
      continue;
    }
    const label = ref.account ?? defaultAccount;
    const owner = await getAccount(label);
    if (accountProvider(owner) !== "google") {
      const got = await loadCloudAttachment(owner, ref.driveFileId, total);
      total += got.part.bytes.length;
      const part: MimeAttachment = { ...got.part, ...inlineOf(ref, got.part.filename, cids) };
      parts.push(part);
      summary.push({ driveFileId: ref.driveFileId, account: label, filename: part.filename, mimeType: part.mimeType, size: part.bytes.length, ...summaryInline(part) });
      continue;
    }
    const c = await ctxFor(label);
    const meta = await c.drive.getFile(ref.driveFileId);
    if (meta.mimeType === FOLDER_MIME) throw new Error(`Cannot attach a folder (${meta.name}); attach files`);
    let exportMime: string | undefined;
    let filename = meta.name;
    if (isGoogleNativeMime(meta.mimeType)) {
      if (!PDF_EXPORTABLE.has(meta.mimeType)) throw new Error(`Cannot attach ${meta.name}: Google type ${meta.mimeType} has no PDF export`);
      exportMime = "application/pdf";
      filename = /\.pdf$/i.test(filename) ? filename : `${filename}.pdf`;
    } else if (meta.size && Number(meta.size) + total > MAX_ATTACHMENT_BYTES) {
      throw capError(`${meta.name} is ${meta.size} bytes`);
    }
    const { bytes, contentType } = await c.drive.download(meta.id, exportMime);
    total += bytes.length;
    if (total > MAX_ATTACHMENT_BYTES) throw capError(`after ${meta.name}`);
    const mimeType = exportMime ?? (meta.mimeType && meta.mimeType !== "application/octet-stream" ? meta.mimeType : contentType.split(";")[0]!.trim());
    const part: MimeAttachment = { filename, mimeType, bytes: new Uint8Array(bytes), ...inlineOf(ref, filename, cids) };
    parts.push(part);
    summary.push({ driveFileId: meta.id, account: label, filename, mimeType, size: bytes.length, ...summaryInline(part) });
  }
  return { parts, summary };
}

/** A OneDrive or Dropbox file (by its item id) as an attachment, through the storage adapter; counts against the same total cap. */
async function loadCloudAttachment(owner: Account, id: string, totalSoFar: number): Promise<{ part: MimeAttachment }> {
  const p = providerForAccount(owner);
  const entry = await p.statId(id);
  const cap = `Attachments exceed ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB in total`;
  if (entry.isFolder) throw new Error(`Cannot attach a folder (${entry.name}); attach files`);
  if (entry.size !== undefined && entry.size + totalSoFar > MAX_ATTACHMENT_BYTES) throw new Error(`${cap} (${entry.name} is ${entry.size} bytes)`);
  const dl = await p.download(entry);
  const chunks: Uint8Array[] = [];
  let n = totalSoFar;
  for await (const chunk of dl.stream) {
    n += chunk.length;
    if (n > MAX_ATTACHMENT_BYTES) throw new Error(`${cap} (after ${entry.name})`);
    chunks.push(chunk);
  }
  const mimeType = entry.mimeType && entry.mimeType !== "application/octet-stream" ? entry.mimeType : dl.contentType.split(";")[0]!.trim() || "application/octet-stream";
  return { part: { filename: dl.name || entry.name, mimeType, bytes: new Uint8Array(Buffer.concat(chunks)) } };
}

// ---- incoming attachments ----------------------------------------------------

export interface AttachmentSelector {
  /** Stable: MIME part id from mail_read. */
  partId?: string;
  /** Stable: position from mail_read (0-based). */
  index?: number;
  /** Stable when unique within the message. */
  filename?: string;
  /** Volatile: only honoured when Gmail still reports it; with a single attachment it falls back to that one. */
  attachmentId?: string;
}

/**
 * Metadata of one attachment of a message, freshly fetched. Gmail changes
 * `attachmentId` between `messages.get` calls, so the selection is made by
 * partId, index or filename and the attachmentId returned here is the fresh
 * one to use with attachments.get right away.
 */
export async function attachmentInfo(c: MailCtx, messageId: string, sel: AttachmentSelector): Promise<AttachmentInfo> {
  const m = parseMessage(await c.client.getMessage(messageId, "full"), 0);
  const all = m.attachments;
  const describe = () => all.map((x) => `#${x.index} ${x.filename} (partId ${x.partId ?? "?"})`).join(", ") || "none";
  const fail = (what: string) => new Error(`Message ${messageId} has no attachment ${what}. Attachments: ${describe()}. Select by partId, index or filename (attachmentId is not stable across reads).`);
  if (sel.partId !== undefined) {
    const hit = all.find((x) => x.partId === sel.partId);
    if (!hit) throw fail(`with partId ${sel.partId}`);
    return hit;
  }
  if (sel.index !== undefined) {
    const hit = all[sel.index];
    if (!hit) throw fail(`#${sel.index}`);
    return hit;
  }
  if (sel.filename !== undefined) {
    const hits = all.filter((x) => x.filename === sel.filename);
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) throw new Error(`Message ${messageId} has ${hits.length} attachments named ${sel.filename}; select by index or partId. Attachments: ${describe()}`);
    throw fail(`named ${sel.filename}`);
  }
  if (sel.attachmentId !== undefined) {
    const hit = all.find((x) => x.attachmentId === sel.attachmentId) ?? all.find((x) => x.filename === sel.attachmentId);
    if (hit) return hit;
    if (all.length === 1) return all[0]!;
    throw fail(`${sel.attachmentId}`);
  }
  throw new Error(`Give partId, index or filename to pick an attachment. Attachments: ${describe()}`);
}

/** Download the bytes of an attachment part (Gmail serves them base64url-encoded). */
export async function downloadAttachment(c: MailCtx, messageId: string, info: AttachmentInfo): Promise<Buffer> {
  if (!info.attachmentId) throw new Error(`Attachment ${info.filename} has no attachmentId (inline part); nothing to download`);
  const r = await c.client.getAttachment(messageId, info.attachmentId);
  return Buffer.from(decodeBase64Url(r.data));
}

export interface SaveTarget {
  account: string;
  path?: string;
  folderId?: string;
  /** Name for the Drive file (default: the attachment's filename). */
  name?: string;
  /** Prepended as `<prefix>_<filename>` when `name` is not given, e.g. "2026-11-01_Acme" to satisfy the naming rule in bulk. */
  prefix?: string;
  allowNonStandardName?: boolean;
}

/** Final Drive name for an attachment: explicit name, else prefix_filename, else the filename. */
export function attachmentDriveName(filename: string, t: Pick<SaveTarget, "name" | "prefix">): string {
  if (t.name) return t.name;
  return t.prefix ? `${t.prefix}_${filename}` : filename;
}

/** Upload attachment bytes into a Drive folder of `saveTo.account` (multipart up to 5 MB, else a resumable session). Audit-logged. */
export async function saveAttachment(c: MailCtx, messageId: string, info: AttachmentInfo, bytes: Buffer, saveTo: SaveTarget, actor: string): Promise<FileResult> {
  const name = attachmentDriveName(info.filename, saveTo);
  checkName(name, undefined, saveTo.allowNonStandardName ?? false);
  const d = await ctxFor(saveTo.account);
  await assertAccountWritable(d.account);
  const folderId = await resolvePutTarget(d.drive, { path: saveTo.path, folderId: saveTo.folderId }, d.rootId);
  assertWritable(await d.drive.getFile(folderId), "addChildren");
  const file = await uploadBytes(d.drive, currentDriveFetch(), { name, parents: [folderId] }, new Uint8Array(bytes), info.mimeType || "application/octet-stream");
  await appendAudit({
    tool: "mail_attachment",
    account: c.account.label,
    toAccount: saveTo.account,
    fileId: file.id,
    name: file.name,
    to: folderId,
    owner: ownerLabel(d, file),
    actor,
    messageId,
    attachments: [info.filename],
    size: bytes.length,
  });
  return toResult(d, file);
}

export interface AttachmentText {
  text: string | null;
  offset?: number;
  nextOffset?: number;
  totalChars?: number;
  truncated?: boolean;
  note?: string;
}

/** Text of an attachment via the `read` readers (pdf/docx/xlsx/csv/txt); other types (images, zips, ...) get metadata only. */
export async function attachmentText(info: AttachmentInfo, bytes: Buffer, maxChars: number, offset = 0): Promise<AttachmentText> {
  const kind = pickReader(info.mimeType, info.filename);
  if (kind === "none") return { text: null, note: `No text reader for ${info.mimeType || "this type"}; metadata only. Use saveTo to store the file in Drive.` };
  if (bytes.length > MAX_READ_BYTES) return { text: null, note: `Attachment exceeds ${MAX_READ_BYTES / (1024 * 1024)} MB; use saveTo to store it in Drive.` };
  try {
    const full = await readContent(kind, bytes, {});
    return paginate(full, offset, maxChars);
  } catch (e) {
    if (e instanceof NoTextError) return { text: null, note: `${e.message} Use saveTo to store the file in Drive.` };
    throw e;
  }
}

// ---- sender identity ---------------------------------------------------------

/** Send-as addresses of the account, fetched once per request. Outlook and Hostinger: only the mailbox itself (as the account's address). */
export function sendAsList(c: MailCtx): Promise<SendAs[]> {
  c.sendAs ??= c.client.listSendAs().then((list) => (c.provider === "google" ? list : list.map((x) => ({ ...x, sendAsEmail: c.email }))));
  return c.sendAs;
}

const usableAlias = (x: SendAs) => x.isPrimary === true || x.verificationStatus === "accepted";

export interface SenderIdentity {
  /** Bare address the message is sent from. */
  address: string;
  /** The From header value: `Name <address>` or the bare address. */
  from: string;
  name?: string;
  signature?: { html: string; text: string; source: "connect" | "gmail" };
  warnings: string[];
}

/** Display name made safe for a header: no control characters or angle brackets; quoted when it has specials. */
export function fromHeader(name: string | undefined, address: string): string {
  const clean = (name ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return address;
  const quoted = /[",;:@()[\]\\.]/.test(clean) ? `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : clean;
  return `${quoted} <${address}>`;
}

/** HTML when it has a common formatting tag; `Name <a@b.c>` or `<Sales>` in a plain signature stays text. */
const looksLikeHtml = (s: string) => /<\/?(a|b|i|u|p|br|hr|div|span|img|table|tr|td|strong|em|font|ul|ol|li|h[1-6]|small|blockquote)\b[^>]*>/i.test(s);

function signatureParts(raw: string | undefined, source: "connect" | "gmail"): SenderIdentity["signature"] {
  if (!raw?.trim()) return undefined;
  if (looksLikeHtml(raw)) {
    const html = sanitizeEmailHtml(raw);
    const text = htmlToText(html);
    return text || /<img\b/i.test(html) ? { html, text, source } : undefined;
  }
  return { html: plainToHtml(raw), text: raw.replace(/\r\n/g, "\n").trim(), source };
}

function ownAddressOnly(c: MailCtx, from: string): Error {
  const what = c.provider === "hostinger" ? "Hostinger mailboxes" : "Outlook accounts";
  return new Error(`${what} send only as their own address (${c.email}); ${from} is not available through Crossdrive. Leave from out or pass ${c.email}. Nothing was sent.`);
}

/**
 * Who the message is from. `from` (optional) must be the account's own address or one of its verified Gmail send-as
 * aliases; anything else is refused. Primary address: display name and signature from the owner's /connect settings,
 * else from Gmail's send-as settings (Outlook: the /me display name; Outlook and Hostinger have no signature API, and
 * Hostinger no stored name). Alias: its own
 * Gmail display name and signature. `signature: false` leaves the signature out.
 */
export async function resolveSender(c: MailCtx, opts: { from?: string; signature?: boolean }): Promise<SenderIdentity> {
  const wanted = opts.from?.trim().toLowerCase();
  const alias = wanted !== undefined && wanted !== c.email;
  if (alias && c.provider !== "google") throw ownAddressOnly(c, opts.from!);
  const warnings: string[] = [];
  const wantSig = opts.signature !== false;
  const nameOverride = c.account.mailFromName?.trim() || undefined;
  const sigOverride = c.account.mailSignature?.trim() ? c.account.mailSignature : undefined;
  // Hostinger has neither a stored display name nor a signature to read: only the /connect settings apply.
  const needList = c.provider !== "hostinger" && (alias || !nameOverride || (wantSig && !sigOverride && c.provider === "google"));
  let list: SendAs[] = [];
  if (needList) {
    try {
      list = await sendAsList(c);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (alias) throw new Error(`Could not check the send-as addresses of ${c.account.label} (${why}); nothing was sent.`);
      const lost = [!nameOverride && "the bare address", wantSig && !sigOverride && c.provider === "google" && "no Gmail signature"].filter(Boolean).join(" and ");
      warnings.push(`Could not read the account's ${c.provider === "microsoft" ? "display name" : "send-as settings"} (${why}); used ${lost}.`);
    }
  }
  if (alias) {
    const hit = list.find((x) => x.sendAsEmail.toLowerCase() === wanted);
    if (!hit || !usableAlias(hit)) {
      const ok = list.filter(usableAlias).map((x) => x.sendAsEmail);
      const state = hit ? `is not verified (${hit.verificationStatus ?? "unknown"})` : "is not a send-as address of this account";
      throw new Error(`${opts.from} ${state}. ${c.account.label} can send as: ${ok.join(", ") || c.email}. Nothing was sent.`);
    }
    const address = hit.sendAsEmail;
    const name = hit.displayName?.trim() || undefined;
    return { address, from: fromHeader(name, address), name, signature: wantSig ? signatureParts(hit.signature, "gmail") : undefined, warnings };
  }
  const primary = list.find((x) => x.isPrimary) ?? list.find((x) => x.sendAsEmail.toLowerCase() === c.email);
  const name = nameOverride ?? (primary?.displayName?.trim() || undefined);
  const signature = !wantSig ? undefined : sigOverride ? signatureParts(sigOverride, "connect") : c.provider === "google" ? signatureParts(primary?.signature, "gmail") : undefined;
  return { address: c.email, from: fromHeader(name, c.email), name, signature, warnings };
}

// ---- composing ---------------------------------------------------------------

export interface ComposeArgs {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  /** Plain text; rendered into the HTML part unless `html` is given. */
  body?: string;
  /** Caller-supplied HTML part (sanitised); the plain part is `body`, or text derived from it. */
  html?: string;
  /** Reply to this message: sets In-Reply-To/References and the thread. */
  replyToMessageId?: string;
  /** Threading to keep when no replyToMessageId is given (replacing a draft). */
  keepThreading?: { threadId?: string; inReplyTo?: string; references?: string };
  attachments?: AttachmentRef[];
  /** Send from this address (the account's own or a verified send-as alias). */
  from?: string;
  /** Append the sender's signature (default true). */
  signature?: boolean;
  /** Appended after the signature (a forwarded message), with its parts; no body needed when given. */
  forward?: ForwardBlock;
  /** Attachments already loaded once for many messages (mail_merge); used instead of loading `attachments`. */
  preloaded?: { parts: MimeAttachment[]; summary: AttachmentSummary[] };
}

export interface Composed {
  raw: string;
  /** What `raw` was built from; passed on to the client with it (see MailClient). */
  parts: MimeInput;
  threadId?: string;
  attachments: AttachmentSummary[];
  recipients: string[];
  /** The From header used. */
  from: string;
  /** Where the appended signature came from, or "none". */
  signature: "connect" | "gmail" | "none";
  warnings: string[];
}

export async function compose(c: MailCtx, a: ComposeArgs, sender?: SenderIdentity): Promise<Composed> {
  if (!a.body && !a.html && !a.forward) throw new Error("Give body (plain text) or html");
  const id = sender ?? (await resolveSender(c, { from: a.from, signature: a.signature }));
  let html = a.html ? sanitizeEmailHtml(a.html) : a.body ? renderHtml(a.body) : "";
  let text = a.body || (html ? htmlToText(html) : "");
  if (id.signature) {
    html += (html ? "<br><br>" : "") + id.signature.html;
    text += (text ? "\n\n" : "") + "-- \n" + id.signature.text;
  }
  if (a.forward) {
    html += (html ? "<br><br>" : "") + a.forward.html;
    text += (text ? "\n\n" : "") + a.forward.text;
  }
  let inReplyTo: string | undefined;
  let references: string | undefined;
  let threadId: string | undefined;
  if (a.replyToMessageId) {
    const orig = await c.client.getMessage(a.replyToMessageId, "metadata");
    inReplyTo = header(orig.payload, "Message-ID");
    references = [header(orig.payload, "References"), inReplyTo].filter(Boolean).join(" ") || undefined;
    threadId = orig.threadId;
  } else if (a.keepThreading) {
    ({ inReplyTo, references, threadId } = a.keepThreading);
  }
  const fwdParts = a.forward?.parts ?? [];
  const { parts, summary } =
    a.preloaded ??
    (await loadAttachments(
      a.attachments,
      c.account.label,
      fwdParts.reduce((n, p) => n + p.bytes.length, 0),
    ));
  const mime: MimeInput = { from: id.from, to: a.to, cc: a.cc, bcc: a.bcc, subject: a.subject, text, html, inReplyTo, references, attachments: [...fwdParts, ...parts] };
  const raw = base64Url(buildMime(mime));
  return {
    raw,
    parts: mime,
    threadId,
    attachments: [...(a.forward?.summary ?? []), ...summary],
    recipients: [...a.to, ...(a.cc ?? []), ...(a.bcc ?? [])],
    from: id.from,
    signature: id.signature?.source ?? "none",
    warnings: [...id.warnings, ...(a.forward?.warnings ?? [])],
  };
}

// ---- replying ----------------------------------------------------------------

export interface ReplyTarget {
  replyToMessageId: string;
  to: string[];
  cc: string[];
  subject: string;
}

/** Recipients and subject for a reply to the newest message of `threadId`. `self` adds addresses (a send-as alias) that count as oneself. */
/** The mailboxes of an address header, one clean entry each; entries that are not one mailbox keep only their bare address, or are dropped. */
export function cleanMailboxes(value: string | undefined): string[] {
  const out: string[] = [];
  for (const entry of parseAddressList(value)) {
    if (parseMailbox(entry)) out.push(entry);
    else {
      const bare = extractEmail(entry);
      if (isBareAddress(bare)) out.push(bare);
    }
  }
  return out;
}

export async function replyTarget(c: MailCtx, threadId: string, replyAll: boolean, self: string[] = []): Promise<ReplyTarget> {
  const thread = await c.client.getThread(threadId, "metadata");
  const latest = latestMessage(thread);
  if (!latest) throw new Error(`Thread ${threadId} has no messages`);
  const me = new Set([c.email, ...self.map((x) => x.toLowerCase())]);
  const from = header(latest.payload, "From") ?? "";
  const replyTo = header(latest.payload, "Reply-To");
  const origTo = cleanMailboxes(header(latest.payload, "To"));
  const origCc = cleanMailboxes(header(latest.payload, "Cc"));
  const fromMe = me.has(extractEmail(from));

  // Replying to your own last message continues to the people you wrote to. Reply-To and From are headers written by
  // the sender: every address in them is parsed on its own (and later checked against mode and allow-list).
  const to = fromMe ? origTo : cleanMailboxes(replyTo?.trim() ? replyTo : from);
  if (to.length === 0) throw new Error(`The newest message of thread ${threadId} has no usable reply address. Nothing was sent.`);
  const seen = new Set<string>([...me, ...to.map(extractEmail)]);
  const cc: string[] = [];
  if (replyAll) {
    for (const addr of [...(fromMe ? [] : origTo), ...origCc]) {
      const e = extractEmail(addr);
      if (seen.has(e)) continue;
      seen.add(e);
      cc.push(addr);
    }
  }
  const subject = header(latest.payload, "Subject") ?? "";
  return { replyToMessageId: latest.id, to, cc, subject: /^\s*re:/i.test(subject) ? subject : `Re: ${subject}` };
}

// ---- forwarding --------------------------------------------------------------

export interface ForwardBlock {
  subject: string;
  html: string;
  text: string;
  parts: MimeAttachment[];
  summary: AttachmentSummary[];
  /** Attachments that could not be forwarded (Outlook attached items), with the reason. */
  skipped: { filename: string; reason: string }[];
  warnings: string[];
}

const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The body of a sanitised HTML document: `<style>` blocks of its head plus the inside of `<body>`. */
function htmlFragment(html: string): string {
  const body = /<body\b[^>]*>([\s\S]*?)(?:<\/body>|$)/i.exec(html);
  if (!body) return html.replace(/<\/?(html|head)\b[^>]*>/gi, "");
  const styles = html.slice(0, body.index).match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) ?? [];
  return styles.join("") + body[1]!;
}

export const forwardSubject = (subject: string) => (/^\s*(fwd?|fw):/i.test(subject) ? subject : `Fwd: ${subject}`);

/**
 * The forwarded part of a message: a "Forwarded message" header block (From, Date, Subject, To, Cc) and the original
 * body (its HTML sanitised, else its plain text), plus its attachments (inline images keep their Content-ID) when
 * `includeAttachments`. `metaOnly` reads sizes and names without downloading (for dryRun).
 */
export async function forwardBlock(c: MailCtx, messageId: string, includeAttachments: boolean, metaOnly = false): Promise<ForwardBlock> {
  const m = await c.client.getMessageRich(messageId);
  const h = (n: string) => header(m.payload, n) ?? "";
  const date = h("Date") || isoDate(m);
  const rows: [string, string][] = [
    ["From", h("From")],
    ["Date", date],
    ["Subject", h("Subject")],
    ["To", h("To")],
  ];
  if (h("Cc")) rows.push(["Cc", h("Cc")]);
  const { plain, html } = bodiesOf(m);
  const origHtml = html ? htmlFragment(sanitizeEmailHtml(html)) : plainToHtml(plain);
  const origText = plain || (html ? htmlToText(html) : "");
  const intro = "---------- Forwarded message ---------";
  const block = {
    subject: forwardSubject(h("Subject")),
    html: `<div>${intro}<br>${rows.map(([k, v]) => `${k}: ${escapeText(v)}`).join("<br>")}<br><br></div><div>${origHtml}</div>`,
    text: `${intro}\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${origText}`,
    parts: [] as MimeAttachment[],
    summary: [] as AttachmentSummary[],
    skipped: [] as ForwardBlock["skipped"],
    warnings: [] as string[],
  };
  if (!includeAttachments) return block;
  const infos = parseMessage(m, 0).attachments;
  const cids = contentIds(m);
  let total = 0;
  for (const info of infos) {
    if (info.size && total + info.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`The attachments of ${messageId} exceed ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB in total (at ${info.filename}); forward with includeAttachments=false, or attach fewer files from Drive.`);
    }
    const cid = info.partId ? cids.get(info.partId) : undefined;
    const inline = !!cid && html.includes(`cid:${cid}`);
    if (metaOnly) {
      total += info.size;
      block.summary.push({ source: "forwarded", filename: info.filename, mimeType: info.mimeType, size: info.size, ...(inline ? { inline: true, cid } : {}) });
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await downloadAttachment(c, messageId, info);
    } catch (e) {
      if (!(e instanceof NotAFileAttachment)) throw e;
      block.skipped.push({ filename: info.filename, reason: e.message });
      continue;
    }
    total += bytes.length;
    if (total > MAX_ATTACHMENT_BYTES) throw new Error(`The attachments of ${messageId} exceed ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB in total (after ${info.filename}); forward with includeAttachments=false.`);
    block.parts.push({ filename: info.filename, mimeType: info.mimeType, bytes: new Uint8Array(bytes), ...(inline ? { inline: true, contentId: cid } : {}) });
    block.summary.push({ source: "forwarded", filename: info.filename, mimeType: info.mimeType, size: bytes.length, ...(inline ? { inline: true, cid } : {}) });
  }
  if (block.skipped.length) block.warnings.push(`Not forwarded (attached items or links, not files): ${block.skipped.map((x) => x.filename).join(", ")}`);
  return block;
}

// ---- drafts ------------------------------------------------------------------

export interface DraftSummary {
  draftId: string;
  messageId: string;
  threadId?: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  date: string;
  snippet: string;
}

export async function listDrafts(c: MailCtx, limit: number, pageToken?: string): Promise<{ drafts: DraftSummary[]; nextPageToken?: string }> {
  const page = await c.client.listDrafts({ maxResults: limit, pageToken });
  const drafts = page.drafts.map((d) => ({
    draftId: d.id,
    messageId: d.message.id,
    threadId: d.message.threadId || undefined,
    from: header(d.message.payload, "From") ?? "",
    to: parseAddressList(header(d.message.payload, "To")),
    cc: parseAddressList(header(d.message.payload, "Cc")),
    subject: header(d.message.payload, "Subject") ?? "",
    date: isoDate(d.message),
    snippet: d.message.snippet ?? "",
  }));
  drafts.sort((x, y) => y.date.localeCompare(x.date));
  return { drafts, nextPageToken: page.nextPageToken };
}

/** Recipients and subject of a draft, for dry runs and the audit log. */
export async function draftHeaders(c: MailCtx, draftId: string): Promise<{ messageId: string; threadId?: string; recipients: string[]; subject: string }> {
  const d = await c.client.getDraft(draftId);
  const h = (n: string) => header(d.message.payload, n);
  return { messageId: d.message.id, threadId: d.message.threadId || undefined, recipients: ["To", "Cc", "Bcc"].flatMap((n) => parseAddressList(h(n))), subject: h("Subject") ?? "" };
}

/** Move a draft's message to Trash (Gmail, Hostinger) or Deleted Items (Outlook): restorable, never a permanent delete. Audited. */
export async function discardDraft(c: MailCtx, draftId: string, dryRun: boolean, actor: string) {
  const d = await draftHeaders(c, draftId);
  const where = c.provider === "microsoft" ? "Deleted Items" : "Trash";
  if (dryRun) return { dryRun: true, account: c.account.label, draftId, messageId: d.messageId, to: d.recipients, subject: d.subject, wouldMoveTo: where };
  const r = await c.client.trashDraft(draftId);
  await appendAudit({ tool: "mail_draft_discard", account: c.account.label, actor, draftId, messageId: r.messageId, threadId: d.threadId, recipients: d.recipients, subject: d.subject });
  return {
    account: c.account.label,
    draftId,
    messageId: r.messageId,
    movedTo: where,
    to: d.recipients,
    subject: d.subject,
    restore:
      c.provider === "microsoft"
        ? "Move it back from Deleted Items in Outlook."
        : c.provider === "hostinger"
          ? "Move it back from Trash in Hostinger webmail (it has a new id there; search in:trash)."
          : "Restore it from Gmail's Trash within 30 days (mail_label remove TRASH on the messageId).",
  };
}

// ---- labels ------------------------------------------------------------------

/** Create a user label (Gmail) or folder (Hostinger); returns the existing one when the name is taken (case-insensitive). Outlook is refused. */
export async function createLabel(c: MailCtx, rawName: string, dryRun: boolean, actor: string) {
  const name = rawName.trim().replace(/\s+/g, " ");
  if (!name || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("Give a label name of visible characters");
  if (c.provider === "microsoft") return c.client.createLabel(name);
  const labels = await c.client.listLabels();
  const hit = labels.find((l) => l.name.toLowerCase() === name.toLowerCase() || l.id === name);
  if (hit) return { account: c.account.label, created: false, label: { id: hit.id, name: hit.name, type: hit.type } };
  if (dryRun) return { dryRun: true, account: c.account.label, wouldCreate: name };
  const made = await c.client.createLabel(name);
  await appendAudit({ tool: "mail_label_create", account: c.account.label, actor, name: made.name, note: `labelId=${made.id}` });
  return { account: c.account.label, created: true, label: { id: made.id, name: made.name, type: made.type ?? "user" } };
}

// ---- labels ------------------------------------------------------------------

/** Map label names (case-insensitive) or ids to ids; unknown names are an error listing what exists. */
export async function resolveLabelIds(c: MailCtx, given: string[]): Promise<string[]> {
  if (given.length === 0) return [];
  const labels = await c.client.listLabels();
  return given.map((g) => {
    const hit = labels.find((l) => l.id === g) ?? labels.find((l) => l.name.toLowerCase() === g.toLowerCase());
    if (!hit) throw new Error(`Unknown label "${g}". Labels: ${labels.map((l) => l.name).join(", ")}`);
    return hit.id;
  });
}

export interface LabelChangeArgs {
  messageId?: string;
  threadId?: string;
  add?: string[];
  remove?: string[];
  markRead?: boolean;
}

export async function changeLabels(c: MailCtx, a: LabelChangeArgs & { dryRun?: boolean }, actor: string) {
  if (!a.messageId === !a.threadId) throw new Error("Give exactly one of messageId or threadId");
  const add = await resolveLabelIds(c, a.add ?? []);
  const remove = await resolveLabelIds(c, a.remove ?? []);
  if (a.markRead === true && !remove.includes("UNREAD")) remove.push("UNREAD");
  if (a.markRead === false && !add.includes("UNREAD")) add.push("UNREAD");
  if (add.length === 0 && remove.length === 0) throw new Error("Nothing to change: give add, remove or markRead");
  if (a.dryRun) {
    // Confirm the target exists; change nothing.
    if (a.messageId) await c.client.getMessage(a.messageId, "minimal");
    else await c.client.getThread(a.threadId!, "minimal");
    return { dryRun: true, account: c.account.label, messageId: a.messageId, threadId: a.threadId, wouldAdd: add, wouldRemove: remove };
  }
  const result = a.messageId ? await c.client.modifyMessage(a.messageId, add, remove) : await c.client.modifyThread(a.threadId!, add, remove);
  const labels = a.messageId ? ((result as { labelIds?: string[] }).labelIds ?? []) : [...new Set(((result as { messages?: { labelIds?: string[] }[] }).messages ?? []).flatMap((m) => m.labelIds ?? []))];
  // Hostinger: a message moved to another folder has a new id there.
  const after = a.messageId ? [(result as { id?: string }).id] : ((result as { messages?: { id?: string }[] }).messages ?? []).map((m) => m.id);
  const moved = c.provider === "hostinger" ? after.filter((id): id is string => !!id && id !== a.messageId) : [];
  const newIds = a.messageId ? (moved[0] ? { newMessageId: moved[0] } : {}) : moved.length ? { messageIds: after.filter((id): id is string => !!id) } : {};
  await appendAudit({ tool: "mail_label", account: c.account.label, actor, messageId: a.messageId, threadId: a.threadId, add, remove, ...(a.messageId && moved[0] ? { note: `now ${moved[0]}` } : {}) });
  return { account: c.account.label, messageId: a.messageId, threadId: a.threadId, ...newIds, added: add, removed: remove, labels };
}

// ---- audit helper ------------------------------------------------------------

export function mailAudit(
  c: MailCtx,
  tool: string,
  actor: string,
  composed: Pick<Composed, "recipients" | "attachments"> & { from?: string },
  subject: string,
  ids: Partial<Pick<AuditEntry, "messageId" | "threadId" | "draftId" | "note" | "mergeId" | "scheduleId">>,
) {
  const sender = composed.from ? extractEmail(composed.from) : undefined;
  return appendAudit({
    tool,
    account: c.account.label,
    actor,
    recipients: composed.recipients,
    subject,
    attachments: composed.attachments.map((x) => x.filename),
    ...(sender && sender !== c.email ? { sender } : {}),
    ...ids,
  });
}
