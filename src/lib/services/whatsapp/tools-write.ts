/**
 * Write tools of the WhatsApp service. Three publish (the customer receives a message): a free-form text reply, an
 * image or document by link, and an approved template. Free-form messages are allowed by WhatsApp only inside the
 * 24-hour customer service window, which Crossdrive can know only from the inbound messages its webhook recorded
 * (inbox.ts); without the inbox (no app secret stored) they are refused and only templates can be sent. Marking an
 * incoming message as read is a write that does not publish. Audit entries carry the recipient's last four digits,
 * the template name and the message id: never message text, captions, links or parameter values.
 */
import { z } from "zod";
import { mediaArg, mediaUrlArg } from "../args";
import { writeTool } from "../types";
import { checkSender, e164Arg, graph, maskNumber, MAX_CAPTION, MAX_TEXT, messageIdArg, PRICING_URL, senderName, sentResult, type SendResult } from "./api";
import { inboxEnabled, windowFor } from "./inbox";
import { buildComponents, findTemplate } from "./templates";

const replyTo = messageIdArg.optional().describe("Quote this incoming message (wamid…) in the reply");

const SERVICE_PRICE_NOTE = `WhatsApp bills per delivered message; free-form (service) replies are free up to Meta's monthly allowance per number, then charged (${PRICING_URL}).`;

/** The window rule for free-form messages, checked in plan() (again at approval time). */
async function assertWindow(label: string, to: string): Promise<string> {
  if (!(await inboxEnabled(label))) {
    throw new Error(
      `Free-form messages can only be sent inside the 24-hour customer service window, and Crossdrive cannot see incoming messages for ${label} (no app secret stored, so its webhook is off). Send an approved template with whatsapp_template_send instead, or ask the owner to add the app secret on /connect and set up the webhook. Nothing was sent.`,
    );
  }
  const w = await windowFor(label, to);
  if (!w.lastInboundAt) throw new Error(`Crossdrive has no incoming message from ${maskNumber(to)} in the last 7 days, so the 24-hour window is not known to be open. Send an approved template with whatsapp_template_send instead. Nothing was sent.`);
  if (!w.open) throw new Error(`The 24-hour customer service window with ${maskNumber(to)} closed at ${w.closesAt} (their last message: ${w.lastInboundAt}). Send an approved template with whatsapp_template_send instead. Nothing was sent.`);
  return w.closesAt!;
}

export const whatsappTextSend = writeTool({
  name: "whatsapp_text_send",
  title: "Send a text reply",
  description:
    "Send a free-form text message to a customer who wrote to this number in the last 24 hours (WhatsApp's customer service window, known from Crossdrive's inbox). Outside the window, or without the inbox, it is refused: use whatsapp_template_send. Messages cannot be recalled through Crossdrive.",
  input: {
    to: e164Arg,
    text: z.string().min(1).max(MAX_TEXT).describe(`Message text, at most ${MAX_TEXT} characters`),
    previewUrl: z.boolean().default(false).describe("Show a preview of the first link in the text"),
    replyTo,
  },
  publishes: true,
  async plan({ api, config, label }, a) {
    if (!(await inboxEnabled(label))) await assertWindow(label, a.to);
    const p = await checkSender(api, config.phoneNumberId ?? "");
    const closes = await assertWindow(label, a.to);
    return { summary: `Send a text message (${a.text.length} characters) from ${senderName(p)} to ${maskNumber(a.to)}${a.replyTo ? " as a reply" : ""}. The window is open until ${closes}.`, details: { pricing: SERVICE_PRICE_NOTE } };
  },
  async run({ api, config }, a) {
    const r = await graph<SendResult>(api, "sending the message", `${config.phoneNumberId}/messages`, {
      json: { messaging_product: "whatsapp", recipient_type: "individual", to: a.to, type: "text", text: { body: a.text, preview_url: a.previewUrl }, ...(a.replyTo ? { context: { message_id: a.replyTo } } : {}) },
    });
    return sentResult(r, a.to, { pricing: SERVICE_PRICE_NOTE });
  },
  audit: (a, r) => ({ target: `${maskNumber(a.to)}#${r.messageId ?? "?"}`, summary: `sent a text message to ${maskNumber(a.to)}` }),
});

export const whatsappMediaSend = writeTool({
  name: "whatsapp_media_send",
  title: "Send an image or document by link",
  description:
    "Send an image (JPEG, PNG, static WebP; up to 5 MB) or a document (PDF, Word, Excel, PowerPoint, text; up to 100 MB) by an https link the user gave you (or a JPEG, PNG, WebP or PDF on a connected Google Drive as {account, fileId}, made public at a random link for 24 hours when sent), with an optional caption, to a customer inside the 24-hour customer service window (same rule as whatsapp_text_send). WhatsApp downloads the file itself (and caches it for about 10 minutes); Crossdrive never fetches it.",
  input: {
    to: e164Arg,
    kind: z.enum(["image", "document"]),
    mediaUrl: mediaArg("Image or document (from Drive: JPEG, PNG, WebP or PDF)", ["image", "pdf"]),
    caption: z.string().max(MAX_CAPTION).optional().describe(`Caption, at most ${MAX_CAPTION} characters`),
    filename: z.string().trim().min(1).max(240).regex(/^[^/\\\0]+$/).optional().describe("Documents: the file name the customer sees, with its extension"),
    replyTo,
  },
  publishes: true,
  async plan({ api, config, label, media }, a) {
    if (a.filename && a.kind !== "document") throw new Error("filename applies to documents only. Nothing was sent.");
    const what = typeof a.mediaUrl === "string" ? `the ${a.kind} at ${new URL(a.mediaUrl).hostname}` : `the ${(await media!.describe(a.mediaUrl, [a.kind === "image" ? "image" : "pdf"])).text}`;
    if (!(await inboxEnabled(label))) await assertWindow(label, a.to);
    const p = await checkSender(api, config.phoneNumberId ?? "");
    const closes = await assertWindow(label, a.to);
    return { summary: `Send ${what} from ${senderName(p)} to ${maskNumber(a.to)}${a.caption ? ` with a caption (${a.caption.length} characters)` : ""}. The window is open until ${closes}.`, details: { pricing: SERVICE_PRICE_NOTE } };
  },
  async run({ api, config, media: kit }, a) {
    const link = await kit!.publicUrl(a.mediaUrl, [a.kind === "image" ? "image" : "pdf"]);
    const media = { link, ...(a.caption ? { caption: a.caption } : {}), ...(a.kind === "document" && a.filename ? { filename: a.filename } : {}) };
    const r = await graph<SendResult>(api, "sending the media message", `${config.phoneNumberId}/messages`, {
      json: { messaging_product: "whatsapp", recipient_type: "individual", to: a.to, type: a.kind, [a.kind]: media, ...(a.replyTo ? { context: { message_id: a.replyTo } } : {}) },
    });
    return sentResult(r, a.to, { kind: a.kind, pricing: SERVICE_PRICE_NOTE });
  },
  audit: (a, r) => ({ target: `${maskNumber(a.to)}#${r.messageId ?? "?"}`, summary: `sent an ${a.kind === "image" ? "image" : "document"} to ${maskNumber(a.to)}` }),
});

const paramValue = z.string().max(1024);

export const whatsappTemplateSend = writeTool({
  name: "whatsapp_template_send",
  title: "Send an approved template",
  description:
    "Send an APPROVED message template to a customer, inside or outside the 24-hour window (the only way to start a conversation). Give the template's name and language and the values its placeholders need (whatsapp_template shows them): `header` for a text header variable or `headerMediaUrl` for an image/video/document header, `body` as a list for {{1}}, {{2}}… or an object for named placeholders, `buttons` for link buttons ending in a variable. Everything is checked against the template before sending. Meta charges for template messages per delivered message by category (marketing, utility, authentication); the result says so.",
  input: {
    to: e164Arg,
    name: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, "template names are lower-case letters, digits and _").describe("Template name, exactly"),
    language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/).describe("Language code of the approved version, e.g. en_US"),
    header: paramValue.optional().describe("Value of the header's text placeholder"),
    headerMediaUrl: mediaUrlArg("Header image, video or document URL").optional(),
    body: z.union([z.array(paramValue).max(100), z.record(z.string().regex(/^[a-z0-9_]{1,64}$/), paramValue)]).optional().describe("Body placeholder values: a list in order for {{1}}.., or an object name -> value for named placeholders"),
    buttons: z.array(paramValue).max(10).optional().describe("Values for link buttons whose URL ends in a variable, in button order"),
  },
  publishes: true,
  async plan({ api, config }, a) {
    const p = await checkSender(api, config.phoneNumberId ?? "");
    const t = await findTemplate(api, config.wabaId ?? "", a.name, a.language);
    if (t.status?.toUpperCase() !== "APPROVED") throw new Error(`Template "${a.name}" (${a.language}) has status ${t.status ?? "unknown"}; only APPROVED templates can be sent. Nothing was sent.`);
    const components = buildComponents(t, a);
    const n = components.reduce((k, c) => k + ((c.parameters as unknown[] | undefined)?.length ?? 0), 0);
    return {
      summary: `Send the ${(t.category ?? "").toLowerCase() || "template"} template "${a.name}" (${a.language}, ${n} value${n === 1 ? "" : "s"}) from ${senderName(p)} to ${maskNumber(a.to)}. Meta may charge for it.`,
      details: { category: t.category ?? null, pricing: `Meta charges template messages per delivered message by category and recipient country (${PRICING_URL}).` },
    };
  },
  async run({ api, config }, a) {
    const t = await findTemplate(api, config.wabaId ?? "", a.name, a.language);
    const components = buildComponents(t, a);
    const r = await graph<SendResult>(api, "sending the template message", `${config.phoneNumberId}/messages`, {
      json: { messaging_product: "whatsapp", recipient_type: "individual", to: a.to, type: "template", template: { name: a.name, language: { code: a.language }, ...(components.length ? { components } : {}) } },
    });
    return sentResult(r, a.to, { template: a.name, language: a.language, category: t.category ?? null, charges: `Meta may charge for this ${(t.category ?? "template").toLowerCase()} message (per delivered message; ${PRICING_URL}).` });
  },
  audit: (a, r) => ({ target: `${maskNumber(a.to)}#${r.messageId ?? "?"}`, summary: `sent template ${a.name} (${a.language}) to ${maskNumber(a.to)}` }),
});

export const whatsappMessageMarkRead = writeTool({
  name: "whatsapp_message_mark_read",
  title: "Mark an incoming message as read",
  description: "Mark an incoming message (and the earlier ones in that chat) as read: the customer sees blue ticks. WhatsApp accepts this for messages received in the last 30 days.",
  input: { messageId: messageIdArg },
  idempotent: true,
  async plan({ api, config }, a) {
    const p = await checkSender(api, config.phoneNumberId ?? "");
    return `Mark message ${a.messageId.slice(0, 24)}… as read on ${senderName(p)}.`;
  },
  async run({ api, config }, a) {
    const r = await graph<{ success?: boolean }>(api, "marking the message as read", `${config.phoneNumberId}/messages`, { json: { messaging_product: "whatsapp", status: "read", message_id: a.messageId } });
    return { messageId: a.messageId, read: r.success === true };
  },
  audit: (a) => ({ target: a.messageId, summary: "marked a message as read" }),
});

export const WHATSAPP_WRITE_TOOLS = [whatsappTextSend, whatsappMediaSend, whatsappTemplateSend, whatsappMessageMarkRead];
