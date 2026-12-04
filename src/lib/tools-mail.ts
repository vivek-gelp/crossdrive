/**
 * Mail tools for Gmail and Outlook (Microsoft accounts, via outlook.ts). Read: mail_search, mail_read, mail_labels,
 * mail_attachment, mail_drafts, mail_aliases. Write: mail_draft, mail_draft_update, mail_draft_discard, mail_send,
 * mail_reply, mail_forward, mail_label, mail_label_create. Every tool takes `account` (the sender is never inferred;
 * `from` may only pick one of its verified send-as addresses); every write is audit-logged with recipients and
 * subject. Nothing here deletes mail: trash is the TRASH label, and a discarded draft goes to Trash.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { allowedRecipients, assertRecipientsAllowed } from "./access";
import { parseAddressList, parseMessage, summarizeThread, type AttachmentInfo, type ParsedMessage, type ThreadSummary } from "./gmail";
import {
  attachmentInfo,
  attachmentText,
  changeLabels,
  compose,
  createLabel,
  discardDraft,
  downloadAttachment,
  forwardBlock,
  listDrafts,
  mailWebLink,
  mailAudit,
  mailCtxFor,
  MAX_ATTACHMENT_BYTES,
  MAX_CONTENT_ATTACHMENT_BYTES,
  replyTarget,
  resolveSender,
  saveAttachment,
  sendAsList,
  type AttachmentRef,
  type Composed,
  type MailCtx,
  type SaveTarget,
} from "./mail";
import { actorOf } from "./oauth";
import { label, wrap } from "./toolkit";
import { inboxFolder } from "./ctx";
import { namingRuleEnabled, NAMING_RULE } from "./naming";
import { UNTRUSTED_NOTICE } from "./untrusted";

const address = z
  .string()
  .trim()
  .refine((v) => /^[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+$/.test(v) || /<[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+>$/.test(v), "must be an e-mail address or Name <address>")
  .describe("E-mail address, optionally as Name <address>");
const addresses = z.array(address).max(100);
const MB = 1024 * 1024;
const inlineFields = {
  inline: z.boolean().optional().describe("Send as an inline image of the HTML part (multipart/related); reference it in html as <img src=\"cid:<cid>\">"),
  cid: z
    .string()
    .regex(/^[A-Za-z0-9._@-]{1,200}$/, "letters, digits, dots, underscores, @ and hyphens")
    .optional()
    .describe("Content-ID of an inline part (needs inline: true); default: the filename with other characters replaced by _"),
};
const attachments = z
  .array(
    z.union([
      z.object({ driveFileId: z.string().min(1), account: label.optional().describe("Account that holds the file; default: the sending account"), ...inlineFields }),
      z.object({
        filename: z.string().min(1).max(255).describe("File name shown to the recipient"),
        mimeType: z
          .string()
          .regex(/^[A-Za-z0-9][\w.+-]*\/[A-Za-z0-9][\w.+-]*$/, "a MIME type such as image/png")
          .describe("MIME type, e.g. image/png or text/csv"),
        contentBase64: z
          .string()
          .min(1)
          .max(Math.ceil((MAX_CONTENT_ATTACHMENT_BYTES * 4) / 3) + 1024)
          .describe(`The bytes, base64-encoded (at most ${MAX_CONTENT_ATTACHMENT_BYTES / MB} MB decoded)`),
        ...inlineFields,
      }),
    ]),
  )
  .max(20)
  .optional()
  .describe(
    `Attachments: Drive (or OneDrive/Dropbox) files {driveFileId, account?} (Docs/Sheets/Slides exported to PDF) or generated content {filename, mimeType, contentBase64}; either may be inline: true with a cid for images the html shows. Total <= ${MAX_ATTACHMENT_BYTES / MB} MB`,
  );
const fromArg = z
  .string()
  .trim()
  .regex(/^[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+$/, "a bare e-mail address")
  .optional()
  .describe("Send from this address: the account's own or one of its verified send-as aliases (see mail_aliases); anything else is refused. Name and signature follow the address");
const signatureArg = z.boolean().optional().describe("Append the sender's signature (default true): the one set on /connect, else Gmail's for that address");

const MAX_HTML_CHARS = 500_000;

const composeFields = {
  to: addresses.min(1),
  cc: addresses.optional(),
  bcc: addresses.optional(),
  subject: z.string().min(1).max(998),
  body: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Plain text (required unless html is given). Blank lines separate paragraphs; - bullets, # headings, | pipe | tables | (header, |---|:---:| separator, rows), [text](url) links, **bold** and bare URLs are also rendered into an HTML part.",
    ),
  html: z
    .string()
    .min(1)
    .max(MAX_HTML_CHARS)
    .optional()
    .describe(
      "Your own HTML for the HTML part (tables, inline styles and <style> are kept; scripts, frames, forms, event handlers and javascript: links are removed). The plain-text part is body, or text derived from the html when body is absent.",
    ),
  replyToMessageId: z.string().optional().describe("Reply to this message: sets In-Reply-To/References and puts the mail in its thread"),
  attachments,
  from: fromArg,
  signature: signatureArg,
};

const MAX_SEARCH = 50;

function requireBody(a: { body?: string; html?: string }) {
  if (!a.body && !a.html) throw new Error("Give body (plain text) or html");
}

// Schemas that mention the inbox folder or the naming rule are built at registration time from the active config.
function saveSchemas() {
  const naming = namingRuleEnabled();
  const saveTargetFields = {
    account: label.describe("Account whose Drive receives the file"),
    path: z.string().optional().describe(`Destination folder path in that account (label:/A/B, label:~shared/Top/B or label:drive/<Drive>/B); default ${inboxFolder()}`),
    folderId: z.string().optional().describe("Destination folder id (alternative to path)"),
    allowNonStandardName: z.boolean().default(false).describe(naming ? `Skip the ${NAMING_RULE} rule` : "Only relevant when the server enforces a naming rule"),
  };
  const saveTo = z
    .object({
      ...saveTargetFields,
      name: z.string().min(1).optional().describe(naming ? "Drive file name; default the attachment's filename (must follow the naming rule unless allowNonStandardName)" : "Drive file name; default the attachment's filename"),
    })
    .optional()
    .describe("Store the attachment in Drive instead of returning its text");
  const saveAttachmentsTo = z
    .object({
      ...saveTargetFields,
      prefix: z.string().min(1).optional().describe(naming ? "Saved as <prefix>_<filename>, e.g. 2026-11-01_Acme, so the names follow the naming rule" : "Saved as <prefix>_<filename>"),
    })
    .optional()
    .describe("Save every attachment of the message(s) into this Drive folder and list the created files");
  return { saveTo, saveAttachmentsTo };
}
type SaveSchemas = ReturnType<typeof saveSchemas>;

export interface SavedAttachment {
  messageId: string;
  filename: string;
  status: "saved" | "error";
  file?: unknown;
  error?: string;
}

/** Download and store every attachment of `messages`; one entry per attachment, errors per item instead of aborting. */
async function saveAll(c: MailCtx, messages: ParsedMessage[], target: SaveTarget, actor: string): Promise<SavedAttachment[]> {
  const out: SavedAttachment[] = [];
  for (const m of messages) {
    for (const info of m.attachments) {
      try {
        const bytes = await downloadAttachment(c, m.messageId, info);
        out.push({ messageId: m.messageId, filename: info.filename, status: "saved", file: await saveAttachment(c, m.messageId, info, bytes, target, actor) });
      } catch (e) {
        out.push({ messageId: m.messageId, filename: info.filename, status: "error", error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return out;
}

export interface MailReadToolOpts {
  /** Register the saving variants (saveTo / saveAttachmentsTo); false for read-only tokens. */
  allowSave: boolean;
}

/**
 * On a read-only token the saving arguments are not advertised. Every tool schema is strict (strict.ts), so a client
 * that sends them anyway is refused with this same explanation by the argument check; the handlers repeat the check.
 */
export function readOnlySaveRefusal(arg: string): Error {
  return new Error(`${arg} needs a full-access client: this token is read-only, so nothing was saved. Call again without ${arg} to read the content.`);
}

/** mail_read arguments; the read-only server omits saveAttachmentsTo (and refuses it if sent). */
const readShapeFor = ({ saveAttachmentsTo }: SaveSchemas) => {
  const readOnly = {
    account: label,
    messageId: z.string().optional(),
    threadId: z.string().optional(),
    maxChars: z.number().int().min(100).max(200_000).default(20_000).describe("Body cap per message"),
  };
  return { readOnly, full: { ...readOnly, saveAttachmentsTo } };
};

export function registerMailReadTools(server: McpServer, opts: MailReadToolOpts = { allowSave: false }) {
  const schemas = saveSchemas();
  const { saveTo } = schemas;
  const readShape = readShapeFor(schemas);
  server.registerTool(
    "mail_search",
    {
      title: "Search mail",
      description:
        "Search one account's mail. Gmail accounts take Gmail query syntax (from:, to:, subject:, has:attachment, is:unread, newer_than:7d, label:, in:anywhere, ...); " +
        "Outlook accounts take Outlook (KQL) search (from:, to:, subject:, received>=2026-01-01, hasattachments:true) and also understand has:attachment, is:unread, is:read, newer_than:Nd and older_than:Nd. " +
        "Returns threads newest first with the newest message's id, from, to, subject, date, snippet, labels, unread and hasAttachments. Page with pageToken.",
      inputSchema: z.object({
        account: label,
        query: z.string().min(1).describe("Search query (Gmail syntax, or KQL for Outlook accounts)"),
        limit: z.number().int().min(1).max(MAX_SEARCH).default(20),
        pageToken: z.string().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    wrap(async (a) => {
      const c = await mailCtxFor(a.account);
      const page = await c.client.listThreads({ q: a.query, maxResults: a.limit, pageToken: a.pageToken });
      const ids = (page.threads ?? []).map((t) => t.id);
      const threads: ThreadSummary[] = [];
      for (let i = 0; i < ids.length; i += 10) {
        const chunk = await Promise.all(ids.slice(i, i + 10).map((id) => c.client.getThread(id, "metadata")));
        for (const t of chunk) {
          const s = summarizeThread(t);
          if (s) threads.push(s);
        }
      }
      threads.sort((x, y) => y.date.localeCompare(x.date));
      return { account: a.account, threads, nextPageToken: page.nextPageToken, resultSizeEstimate: page.resultSizeEstimate };
    }),
  );

  server.registerTool(
    "mail_read",
    {
      title: "Read mail",
      description:
        "Read one message (messageId) or a whole thread (threadId, all messages oldest first). Each message has from/to/cc/date/subject, the body as plain text " +
        "(text/plain preferred, else HTML rendered to text; never raw HTML, cut at maxChars per message with bodyTruncated=true) and attachment metadata (filename, mimeType, size, partId, index; " +
        "pass partId or index to mail_attachment, they are stable, Gmail's attachmentId is not).",
      inputSchema: opts.allowSave ? z.object(readShape.full) : (z.object(readShape.readOnly) as unknown as z.ZodObject<typeof readShape.full>),
      annotations: opts.allowSave ? { destructiveHint: false, idempotentHint: true } : { readOnlyHint: true },
    },
    wrap(async (a: { account: string; messageId?: string; threadId?: string; maxChars: number; saveAttachmentsTo?: SaveTarget }, ctx) => {
      if (!a.messageId === !a.threadId) throw new Error("Give exactly one of messageId or threadId");
      if (!opts.allowSave && a.saveAttachmentsTo !== undefined) throw readOnlySaveRefusal("saveAttachmentsTo");
      const c = await mailCtxFor(a.account);
      let threadId: string;
      let messages: ParsedMessage[];
      if (a.messageId) {
        const m = parseMessage(await c.client.getMessage(a.messageId, "full"), a.maxChars);
        threadId = m.threadId;
        messages = [m];
      } else {
        const t = await c.client.getThread(a.threadId!, "full");
        threadId = t.id;
        messages = (t.messages ?? []).map((m) => parseMessage(m, a.maxChars)).sort((x, y) => x.date.localeCompare(y.date));
      }
      const saved = a.saveAttachmentsTo && opts.allowSave ? await saveAll(c, messages, a.saveAttachmentsTo, actorOf(ctx.http?.authInfo)) : undefined;
      return { notice: UNTRUSTED_NOTICE, account: a.account, threadId, webLink: mailWebLink(c, threadId), messages, ...(saved ? { saved } : {}) };
    }),
  );

  server.registerTool(
    "mail_attachment",
    {
      title: "Read or save an attachment",
      description:
        "Download one attachment of a message: messageId plus partId, index or filename from mail_read (those are stable; Gmail's attachmentId changes between reads and is only a fallback). " +
        "Without saveTo the content is returned as text through the same readers as `read` " +
        "(PDF, docx, xlsx, csv, txt; images and other binaries give metadata only, with a note). " +
        (opts.allowSave
          ? "With saveTo {account, path|folderId, name?, allowNonStandardName?} the bytes are stored as a new Drive file in that account (multipart up to 5 MB, resumable above) and the file is returned; audit-logged."
          : "Saving to Drive needs a full-access token."),
      inputSchema: z.object({
        account: label,
        messageId: z.string().min(1),
        partId: z.string().min(1).optional().describe("Stable selector: partId from mail_read"),
        index: z.number().int().min(0).optional().describe("Stable selector: index from mail_read (0-based position among the message's attachments)"),
        filename: z.string().min(1).optional().describe("Selector: attachment filename (must be unique in the message)"),
        attachmentId: z.string().min(1).optional().describe("Volatile: Gmail changes it between reads; used only when nothing else is given"),
        maxChars: z.number().int().min(100).max(200_000).default(20_000),
        offset: z.number().int().min(0).default(0),
        ...(opts.allowSave ? { saveTo } : ({} as { saveTo?: typeof saveTo })),
      } as {
        account: typeof label;
        messageId: z.ZodString;
        partId: z.ZodOptional<z.ZodString>;
        index: z.ZodOptional<z.ZodNumber>;
        filename: z.ZodOptional<z.ZodString>;
        attachmentId: z.ZodOptional<z.ZodString>;
        maxChars: z.ZodDefault<z.ZodNumber>;
        offset: z.ZodDefault<z.ZodNumber>;
        saveTo: typeof saveTo;
      }),
      annotations: opts.allowSave ? { destructiveHint: false } : { readOnlyHint: true },
    },
    wrap(async (a: { account: string; messageId: string; partId?: string; index?: number; filename?: string; attachmentId?: string; maxChars: number; offset: number; saveTo?: SaveTarget }, ctx) => {
      if (!opts.allowSave && a.saveTo !== undefined) throw readOnlySaveRefusal("saveTo");
      const c = await mailCtxFor(a.account);
      const info: AttachmentInfo = await attachmentInfo(c, a.messageId, { partId: a.partId, index: a.index, filename: a.filename, attachmentId: a.attachmentId });
      const bytes = await downloadAttachment(c, a.messageId, info);
      const base = { account: a.account, messageId: a.messageId, partId: info.partId, index: info.index, filename: info.filename, mimeType: info.mimeType, size: bytes.length };
      if (a.saveTo && opts.allowSave) {
        return { ...base, saved: await saveAttachment(c, a.messageId, info, bytes, a.saveTo, actorOf(ctx.http?.authInfo)) };
      }
      return { notice: UNTRUSTED_NOTICE, ...base, ...(await attachmentText(info, bytes, a.maxChars, a.offset)) };
    }),
  );

  server.registerTool(
    "mail_labels",
    {
      title: "List labels",
      description:
        "All labels of an account (system ones like INBOX, UNREAD, STARRED, TRASH and user labels) with id, name, type and unread counts. " +
        "On Outlook accounts INBOX, SENT, DRAFT, SPAM and TRASH are folders, UNREAD is the read state, STARRED the follow-up flag, and the user labels are Outlook categories.",
      inputSchema: z.object({ account: label }),
      annotations: { readOnlyHint: true },
    },
    wrap(async (a) => {
      const c = await mailCtxFor(a.account);
      const labels = await c.client.listLabels();
      return {
        account: a.account,
        labels: labels
          .map((l) => ({ id: l.id, name: l.name, type: l.type, messagesTotal: l.messagesTotal, messagesUnread: l.messagesUnread }))
          .sort((x, y) => (x.type ?? "").localeCompare(y.type ?? "") || x.name.localeCompare(y.name)),
      };
    }),
  );

  server.registerTool(
    "mail_drafts",
    {
      title: "List drafts",
      description:
        "Drafts of one account, newest first: draftId, messageId, threadId, from, to, cc, subject, date and snippet. Page with pageToken. " +
        "Change one with mail_draft_update, send it with mail_send {account, draftId}, or move it to Trash with mail_draft_discard.",
      inputSchema: z.object({ account: label, limit: z.number().int().min(1).max(MAX_SEARCH).default(20), pageToken: z.string().optional() }),
      annotations: { readOnlyHint: true },
    },
    wrap(async (a) => {
      const c = await mailCtxFor(a.account);
      const page = await listDrafts(c, a.limit, a.pageToken);
      return { notice: UNTRUSTED_NOTICE, account: a.account, drafts: page.drafts, nextPageToken: page.nextPageToken, webLink: mailWebLink(c, undefined, "drafts") };
    }),
  );

  server.registerTool(
    "mail_aliases",
    {
      title: "List send-as addresses",
      description:
        "The addresses an account can send from: Gmail's send-as list (address, displayName, isPrimary, verificationStatus, hasSignature, usable); Outlook accounts report only their own address. " +
        "Pass a usable address as `from` to mail_draft, mail_send, mail_reply or mail_forward. Also says whether the owner set a sender name or signature on /connect (those apply to the account's own address).",
      inputSchema: z.object({ account: label }),
      annotations: { readOnlyHint: true },
    },
    wrap(async (a) => {
      const c = await mailCtxFor(a.account);
      const list = await sendAsList(c);
      return {
        account: a.account,
        aliases: list.map((x) => ({
          address: x.sendAsEmail,
          displayName: x.displayName ?? "",
          isPrimary: x.isPrimary === true,
          verificationStatus: x.verificationStatus ?? (x.isPrimary ? "accepted" : "unknown"),
          hasSignature: !!x.signature?.trim(),
          usable: x.isPrimary === true || x.verificationStatus === "accepted",
        })),
        connectSettings: { senderName: c.account.mailFromName ?? null, signature: !!c.account.mailSignature?.trim() },
      };
    }),
  );
}

/** What the compose-based write tools add to their result: the From used, the signature source and any warnings. */
function senderFacts(composed: Composed) {
  return { from: composed.from, signature: composed.signature, ...(composed.warnings.length ? { warnings: composed.warnings } : {}) };
}

const draftIdArg = z.string().min(1).describe("draftId from mail_draft, mail_drafts or a reply/forward with asDraft");
const dryRunArg = z.boolean().optional().describe("Check and report what would happen; change nothing");

export function registerMailWriteTools(server: McpServer) {
  server.registerTool(
    "mail_draft",
    {
      title: "Create draft",
      description:
        "Create a draft (Gmail or Outlook) in the given account (nothing is sent). Allowed whenever the account's mail setting is draft or send. Plain-text body, rendered as text + HTML (markdown-style tables and headings included), or your own html (sanitised) with an optional body as the plain-text part; replyToMessageId threads it as a reply; " +
        "attachments come from Drive or as contentBase64, optionally inline (cid) for images in the html. The sender's display name and signature are added (signature=false leaves it out); from picks a verified send-as alias. " +
        "Returns draftId, threadId and a web link to review it. Send later with mail_send {account, draftId}. Audit-logged with recipients and subject.",
      inputSchema: z.object({ account: label, ...composeFields }),
      annotations: { destructiveHint: false },
    },
    wrap(async (a, ctx) => {
      requireBody(a);
      const c = await mailCtxFor(a.account, "draft");
      const composed = await compose(c, { ...a, attachments: a.attachments as AttachmentRef[] | undefined });
      const draft = await c.client.createDraft(composed.raw, composed.threadId);
      await mailAudit(c, "mail_draft", actorOf(ctx.http?.authInfo), composed, a.subject, { draftId: draft.id, messageId: draft.message.id, threadId: draft.message.threadId });
      return {
        account: a.account,
        draftId: draft.id,
        messageId: draft.message.id,
        threadId: draft.message.threadId,
        ...senderFacts(composed),
        to: a.to,
        cc: a.cc ?? [],
        bcc: a.bcc ?? [],
        subject: a.subject,
        attachments: composed.attachments,
        webLink: mailWebLink(c, draft.message.threadId, "drafts"),
      };
    }),
  );

  server.registerTool(
    "mail_draft_update",
    {
      title: "Replace draft",
      description:
        "Replace the whole content of an existing draft (same fields as mail_draft: to, subject, body and/or html, cc, bcc, attachments, from, signature). A draft that was a reply stays in its thread unless replyToMessageId names another message. " +
        "Allowed when the account's mail setting is draft or send. On Outlook the new content is filed as a new draft and the old one moves to Deleted Items, so the draftId changes (the result gives the new one). dryRun=true checks the draft and sender only. Audit-logged.",
      inputSchema: z.object({ account: label, draftId: draftIdArg, ...composeFields, dryRun: dryRunArg }),
      annotations: { destructiveHint: true, idempotentHint: false },
    },
    wrap(async (a, ctx) => {
      requireBody(a);
      const c = await mailCtxFor(a.account, "draft");
      const threading = await c.client.draftThreading(a.draftId);
      const sender = await resolveSender(c, { from: a.from, signature: a.signature });
      if (a.dryRun) {
        return {
          dryRun: true,
          account: a.account,
          draftId: a.draftId,
          from: sender.from,
          to: a.to,
          cc: a.cc ?? [],
          bcc: a.bcc ?? [],
          subject: a.subject,
          attachments: a.attachments?.length ?? 0,
          threadId: threading.threadId,
          ...(sender.warnings.length ? { warnings: sender.warnings } : {}),
        };
      }
      const composed = await compose(c, { ...a, attachments: a.attachments as AttachmentRef[] | undefined, keepThreading: a.replyToMessageId ? undefined : threading }, sender);
      const draft = await c.client.updateDraft(a.draftId, composed.raw, composed.threadId ?? threading.threadId);
      const replaced = draft.id !== a.draftId;
      await mailAudit(c, "mail_draft_update", actorOf(ctx.http?.authInfo), composed, a.subject, {
        draftId: draft.id,
        messageId: draft.message.id,
        threadId: draft.message.threadId,
        ...(replaced ? { note: `replaces draft ${a.draftId}${draft.warning ? " (old draft not moved)" : " (moved to Deleted Items)"}` } : {}),
      });
      const warnings = [...composed.warnings, ...(draft.warning ? [draft.warning] : [])];
      return {
        account: a.account,
        draftId: draft.id,
        ...(replaced ? { previousDraftId: a.draftId } : {}),
        messageId: draft.message.id,
        threadId: draft.message.threadId,
        ...senderFacts({ ...composed, warnings }),
        to: a.to,
        cc: a.cc ?? [],
        bcc: a.bcc ?? [],
        subject: a.subject,
        attachments: composed.attachments,
        webLink: mailWebLink(c, draft.message.threadId, "drafts"),
      };
    }),
  );

  server.registerTool(
    "mail_draft_discard",
    {
      title: "Move draft to Trash",
      description:
        "Discard a draft by moving it to Trash (Gmail; restorable for 30 days) or Deleted Items (Outlook). Never a permanent delete. Allowed when the account's mail setting is draft or send. " +
        "dryRun=true reports the draft's recipients and subject without moving it. Audit-logged.",
      inputSchema: z.object({ account: label, draftId: draftIdArg, dryRun: dryRunArg }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    wrap(async (a, ctx) => discardDraft(await mailCtxFor(a.account, "draft"), a.draftId, a.dryRun === true, actorOf(ctx.http?.authInfo))),
  );

  server.registerTool(
    "mail_send",
    {
      title: "Send mail",
      description:
        "Send e-mail from the given account: either an existing draft ({account, draftId}) or a new message with the same fields as mail_draft (to, subject, body and/or html, optional cc/bcc/replyToMessageId/attachments/from/signature). " +
        "account is required and is the sender; it is never inferred (from may only pick a verified send-as alias of it). Refused for accounts whose mail setting is draft (create a draft instead) and for recipients outside the server's allow-list when one is configured. " +
        "Returns messageId and threadId. Audit-logged with recipients and subject.",
      inputSchema: z.object({
        account: label,
        draftId: z.string().optional().describe("Send this draft (then give no other field)"),
        to: addresses.optional(),
        cc: addresses.optional(),
        bcc: addresses.optional(),
        subject: z.string().max(998).optional(),
        body: z.string().optional(),
        html: composeFields.html,
        replyToMessageId: z.string().optional(),
        attachments,
        from: fromArg,
        signature: signatureArg,
      }),
      annotations: { destructiveHint: false },
    },
    wrap(async (a, ctx) => {
      const c = await mailCtxFor(a.account, "send");
      const actor = actorOf(ctx.http?.authInfo);
      if (a.draftId) {
        if (a.to || a.subject || a.body || a.html || a.cc || a.bcc || a.attachments || a.replyToMessageId || a.from || a.signature !== undefined) {
          throw new Error("Give draftId alone, or the message fields without draftId");
        }
        const d = await c.client.getDraft(a.draftId);
        if (d.message.labelIds?.includes("TRASH")) throw new Error(`Draft ${a.draftId} is in Trash (discarded); restore it first if it should be sent. Nothing was sent.`);
        if (allowedRecipients().length > 0) {
          const dh = (n: string) => d.message.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value;
          assertRecipientsAllowed(["to", "cc", "bcc"].flatMap((n) => parseAddressList(dh(n))));
        }
        const sent = await c.client.sendDraft(a.draftId);
        await c.client
          .getMessage(sent.id, "metadata")
          .then((m) => {
            const h = (n: string) => m.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value;
            const recipients = [h("to"), h("cc"), h("bcc")].filter((x): x is string => !!x);
            return mailAudit(c, "mail_send", actor, { attachments: [], recipients, from: h("from") }, h("subject") ?? "", { draftId: a.draftId, messageId: sent.id, threadId: sent.threadId });
          })
          .catch(() => mailAudit(c, "mail_send", actor, { attachments: [], recipients: [] }, "", { draftId: a.draftId, messageId: sent.id, threadId: sent.threadId }));
        return { account: a.account, sent: true, draftId: a.draftId, messageId: sent.id, threadId: sent.threadId, webLink: mailWebLink(c, sent.threadId) };
      }
      if (!a.to?.length || !a.subject || (!a.body && !a.html)) throw new Error("Give draftId, or to + subject + body (or html)");
      assertRecipientsAllowed([...a.to, ...(a.cc ?? []), ...(a.bcc ?? [])]);
      const composed = await compose(c, { ...a, to: a.to, subject: a.subject, attachments: a.attachments as AttachmentRef[] | undefined });
      const sent = await c.client.sendMessage(composed.raw, composed.threadId);
      await mailAudit(c, "mail_send", actor, composed, a.subject, { messageId: sent.id, threadId: sent.threadId });
      return {
        account: a.account,
        sent: true,
        messageId: sent.id,
        threadId: sent.threadId,
        ...senderFacts(composed),
        to: a.to,
        cc: a.cc ?? [],
        bcc: a.bcc ?? [],
        subject: a.subject,
        attachments: composed.attachments,
        webLink: mailWebLink(c, sent.threadId),
      };
    }),
  );

  server.registerTool(
    "mail_reply",
    {
      title: "Reply in thread",
      description:
        "Reply to the newest message of a thread from the given account and send it immediately. Recipient is that message's Reply-To or From (when the newest message is your own, its To); " +
        "replyAll=true also copies the other To/Cc addresses. Subject gets Re:, In-Reply-To/References are set, attachments come from Drive or contentBase64; body is plain text (tables and headings rendered) or give html (sanitised); the signature is added unless signature=false; from picks a verified send-as alias. asDraft=true saves the reply as a draft instead of sending " +
        "(required for accounts whose mail setting is draft). Returns messageId and threadId (and draftId for a draft). Audit-logged.",
      inputSchema: z.object({
        account: label,
        threadId: z.string().min(1),
        body: composeFields.body,
        html: composeFields.html,
        replyAll: z.boolean().default(false),
        attachments,
        from: fromArg,
        signature: signatureArg,
        asDraft: z.boolean().optional().describe("Save the reply as a draft instead of sending it"),
      }),
      annotations: { destructiveHint: false },
    },
    wrap(async (a, ctx) => {
      requireBody(a);
      const c = await mailCtxFor(a.account, a.asDraft ? "draft" : "send");
      const sender = await resolveSender(c, { from: a.from, signature: a.signature });
      const target = await replyTarget(c, a.threadId, a.replyAll, [sender.address]);
      if (!a.asDraft) assertRecipientsAllowed([...target.to, ...target.cc]);
      const composed = await compose(c, { ...target, body: a.body, html: a.html, attachments: a.attachments as AttachmentRef[] | undefined }, sender);
      const base = { account: a.account, inReplyTo: target.replyToMessageId, ...senderFacts(composed), to: target.to, cc: target.cc, subject: target.subject, attachments: composed.attachments };
      if (a.asDraft) {
        const draft = await c.client.createDraft(composed.raw, composed.threadId ?? a.threadId);
        await mailAudit(c, "mail_draft", actorOf(ctx.http?.authInfo), composed, target.subject, { draftId: draft.id, messageId: draft.message.id, threadId: draft.message.threadId });
        return { ...base, sent: false, draftId: draft.id, messageId: draft.message.id, threadId: draft.message.threadId, webLink: mailWebLink(c, draft.message.threadId, "drafts") };
      }
      const sent = await c.client.sendMessage(composed.raw, composed.threadId ?? a.threadId);
      await mailAudit(c, "mail_reply", actorOf(ctx.http?.authInfo), composed, target.subject, { messageId: sent.id, threadId: sent.threadId });
      return { ...base, sent: true, messageId: sent.id, threadId: sent.threadId, webLink: mailWebLink(c, sent.threadId) };
    }),
  );

  server.registerTool(
    "mail_forward",
    {
      title: "Forward message",
      description:
        "Forward one message (messageId from mail_search/mail_read) from the given account to new recipients: subject gets Fwd:, an optional note (body and/or html) and the signature come first, then a \"Forwarded message\" block (From, Date, Subject, To) and the original body (its HTML sanitised, else its text). " +
        `includeAttachments (default true) re-attaches the original attachments (total <= ${MAX_ATTACHMENT_BYTES / MB} MB, else refused; inline images stay inline). ` +
        "Sends immediately: needs mail setting send and allowed recipients, like mail_send; asDraft=true saves it as a draft instead (allowed with mail setting draft). dryRun=true reports recipients, subject and attachments without sending. Audit-logged.",
      inputSchema: z.object({
        account: label,
        messageId: z.string().min(1),
        to: addresses.min(1),
        cc: addresses.optional(),
        bcc: addresses.optional(),
        body: composeFields.body.describe("Optional note above the forwarded message (plain text, rendered like mail_draft's body)"),
        html: composeFields.html.describe("Optional note as your own HTML (sanitised)"),
        includeAttachments: z.boolean().default(true),
        from: fromArg,
        signature: signatureArg,
        asDraft: z.boolean().optional().describe("Save the forward as a draft instead of sending it"),
        dryRun: dryRunArg,
      }),
      annotations: { destructiveHint: false },
    },
    wrap(async (a, ctx) => {
      const c = await mailCtxFor(a.account, a.asDraft ? "draft" : "send");
      const recipients = [...a.to, ...(a.cc ?? []), ...(a.bcc ?? [])];
      if (!a.asDraft) assertRecipientsAllowed(recipients);
      const sender = await resolveSender(c, { from: a.from, signature: a.signature });
      const block = await forwardBlock(c, a.messageId, a.includeAttachments, a.dryRun === true);
      if (a.dryRun) {
        return { dryRun: true, account: a.account, messageId: a.messageId, wouldSend: !a.asDraft, from: sender.from, to: a.to, cc: a.cc ?? [], bcc: a.bcc ?? [], subject: block.subject, attachments: block.summary };
      }
      const composed = await compose(c, { to: a.to, cc: a.cc, bcc: a.bcc, subject: block.subject, body: a.body, html: a.html, forward: block }, sender);
      const actor = actorOf(ctx.http?.authInfo);
      const base = { account: a.account, forwardOf: a.messageId, ...senderFacts(composed), to: a.to, cc: a.cc ?? [], bcc: a.bcc ?? [], subject: block.subject, attachments: composed.attachments, ...(block.skipped.length ? { skippedAttachments: block.skipped } : {}) };
      if (a.asDraft) {
        const draft = await c.client.createDraft(composed.raw);
        await mailAudit(c, "mail_draft", actor, composed, block.subject, { draftId: draft.id, messageId: draft.message.id, threadId: draft.message.threadId, note: `forward of ${a.messageId}` });
        return { ...base, sent: false, draftId: draft.id, messageId: draft.message.id, threadId: draft.message.threadId, webLink: mailWebLink(c, draft.message.threadId, "drafts") };
      }
      const sent = await c.client.sendMessage(composed.raw);
      await mailAudit(c, "mail_forward", actor, composed, block.subject, { messageId: sent.id, threadId: sent.threadId, note: `forward of ${a.messageId}` });
      return { ...base, sent: true, messageId: sent.id, threadId: sent.threadId, webLink: mailWebLink(c, sent.threadId) };
    }),
  );

  server.registerTool(
    "mail_label",
    {
      title: "Change labels",
      description:
        "Add/remove labels on one message or a whole thread (label names or ids). Archive = remove INBOX; trash = add TRASH (restorable from Gmail's Trash for 30 days, or Outlook's Deleted Items; on Outlook archive moves to the Archive folder); markRead true/false toggles UNREAD. " +
        "There is no permanent delete. dryRun=true resolves the labels and reports what would change without changing anything. Audit-logged.",
      inputSchema: z.object({
        account: label,
        messageId: z.string().optional(),
        threadId: z.string().optional(),
        add: z.array(z.string().min(1)).max(20).optional(),
        remove: z.array(z.string().min(1)).max(20).optional(),
        markRead: z.boolean().optional(),
        dryRun: z.boolean().optional().describe("Report what would change; change nothing"),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    wrap(async (a, ctx) => changeLabels(await mailCtxFor(a.account, "modify"), a, actorOf(ctx.http?.authInfo))),
  );

  server.registerTool(
    "mail_label_create",
    {
      title: "Create label",
      description:
        "Create a Gmail label (then apply it with mail_label). Idempotent: an existing label with that name (any case) is returned with created=false. Outlook accounts are refused: creating categories needs a permission Crossdrive does not request. " +
        "dryRun=true reports whether it would be created. Audit-logged when a label is created.",
      inputSchema: z.object({
        account: label,
        name: z.string().trim().min(1).max(225).describe("Label name; use / for nesting, e.g. Clients/Acme"),
        dryRun: dryRunArg,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    wrap(async (a, ctx) => createLabel(await mailCtxFor(a.account, "modify"), a.name, a.dryRun === true, actorOf(ctx.http?.authInfo))),
  );
}
