/**
 * Write tools of the Telegram service: send text, a photo or a document (by an https URL that Telegram fetches
 * itself; Crossdrive never downloads it), edit the text of a message, pin a message. All of them publish: other people
 * see the result, so "approve" (Ask me first) is the recommended level. Deliberately absent: deleting messages,
 * banning or restricting members, chat settings, invite links, payments, inline mode, webhook management.
 * Audit entries carry the chat and the message id, never the text, caption or URL.
 */
import { z } from "zod";
import { mediaArg } from "../args";
import { writeTool } from "../types";
import { chatArg, chatLabel, checkChat, formatArg, MAX_CAPTION, MAX_TEXT, messageIdArg, sentResult, textFields, tg, type TgChat, type TgMessage } from "./api";

const text = z.string().min(1).max(MAX_TEXT).describe(`Message text, at most ${MAX_TEXT} characters`);
const caption = z.string().max(MAX_CAPTION).optional().describe(`Caption, at most ${MAX_CAPTION} characters`);
const silent = z.boolean().default(false).describe("Send without a notification sound");
const replyTo = messageIdArg.optional().describe("Reply to this message id in the same chat");

const target = (where: string, m: { messageId: number }) => `${where}#${m.messageId}`;

export const telegramMessageSend = writeTool({
  name: "telegram_message_send",
  title: "Send a message",
  description:
    "Send a text message as the bot to a channel (the bot must be an administrator that may post), a group the bot is in, or a person who has started a chat with the bot. Address the chat by numeric id or @channelusername. Messages cannot be deleted through Crossdrive.",
  input: { chat: chatArg, text, format: formatArg, replyTo, silent, linkPreview: z.boolean().default(true).describe("Show a preview of the first link") },
  publishes: true,
  async plan({ api }, a) {
    const { where } = await checkChat(api, a.chat, "post");
    return `Send a message (${a.text.length} characters${a.format === "basic" ? ", basic formatting" : ""}) to ${where}${a.replyTo ? ` as a reply to ${a.replyTo}` : ""}${a.silent ? ", silently" : ""}.`;
  },
  async run({ api }, a) {
    const m = await tg<TgMessage>(
      api,
      "sendMessage",
      {
        chat_id: a.chat,
        ...textFields(a.text, a.format),
        ...(a.replyTo ? { reply_parameters: { message_id: a.replyTo } } : {}),
        disable_notification: a.silent,
        ...(a.linkPreview ? {} : { link_preview_options: { is_disabled: true } }),
      },
      { post: true },
    );
    return sentResult(m);
  },
  audit: (_a, r) => ({ target: target(r.where, r), summary: "sent a message" }),
});

const PHOTO_URL = mediaArg("Photo (JPEG or PNG, at most 5 MB when sent by URL)", ["image"]);
const DOC_URL = mediaArg("Document (Telegram currently accepts only PDF and ZIP files by URL, at most 20 MB; from Drive: PDF)", ["pdf"]);

export const telegramPhotoSend = writeTool({
  name: "telegram_photo_send",
  title: "Send a photo by URL",
  description:
    "Send a photo with an optional caption. Pass an https URL the user gave you (Telegram downloads the image itself, at most 5 MB; Crossdrive never fetches it) or a JPEG/PNG on a connected Google Drive ({account, fileId}; made public at a random link for 24 hours when sent). Same chat rules as telegram_message_send.",
  input: { chat: chatArg, photoUrl: PHOTO_URL, caption, format: formatArg, silent },
  publishes: true,
  async plan({ api, media }, a) {
    const { where } = await checkChat(api, a.chat, "post");
    const photo = typeof a.photoUrl === "string" ? `the photo at ${new URL(a.photoUrl).hostname}` : `the ${(await media!.describe(a.photoUrl, ["image"])).text}`;
    return `Send ${photo} to ${where}${a.caption ? ` with a caption (${a.caption.length} characters)` : ""}.`;
  },
  async run({ api, media }, a) {
    const photo = await media!.publicUrl(a.photoUrl, ["image"]);
    const m = await tg<TgMessage>(api, "sendPhoto", { chat_id: a.chat, photo, ...(a.caption ? textFields(a.caption, a.format, "caption") : {}), disable_notification: a.silent }, { post: true });
    return sentResult(m);
  },
  audit: (_a, r) => ({ target: target(r.where, r), summary: "sent a photo" }),
});

export const telegramDocumentSend = writeTool({
  name: "telegram_document_send",
  title: "Send a document by URL",
  description:
    "Send a file with an optional caption. Pass an https URL the user gave you: Telegram downloads it itself (by URL Telegram currently accepts only PDF and ZIP files, at most 20 MB); Crossdrive never fetches it; or a PDF on a connected Google Drive ({account, fileId}; made public at a random link for 24 hours when sent). Same chat rules as telegram_message_send.",
  input: { chat: chatArg, documentUrl: DOC_URL, caption, format: formatArg, silent },
  publishes: true,
  async plan(ctx, a) {
    const { where } = await checkChat(ctx.api, a.chat, "post");
    if (typeof a.documentUrl !== "string") {
      const d = await ctx.media!.describe(a.documentUrl, ["pdf"]);
      return `Send the ${d.text} to ${where}${a.caption ? ` with a caption (${a.caption.length} characters)` : ""}.`;
    }
    const u = new URL(a.documentUrl);
    const name = decodeURIComponent(u.pathname.split("/").pop() ?? "") || u.hostname;
    const odd = !/\.(pdf|zip)$/i.test(u.pathname);
    return {
      summary: `Send the document ${name} (from ${u.hostname}) to ${where}${a.caption ? ` with a caption (${a.caption.length} characters)` : ""}.`,
      ...(odd ? { details: { warning: "The URL does not end in .pdf or .zip; Telegram may refuse other files sent by URL." } } : {}),
    };
  },
  async run(ctx, a) {
    const document = await ctx.media!.publicUrl(a.documentUrl, ["pdf"]);
    const m = await tg<TgMessage>(ctx.api, "sendDocument", { chat_id: a.chat, document, ...(a.caption ? textFields(a.caption, a.format, "caption") : {}), disable_notification: a.silent }, { post: true });
    return sentResult(m);
  },
  audit: (_a, r) => ({ target: target(r.where, r), summary: "sent a document" }),
});

export const telegramMessageEdit = writeTool({
  name: "telegram_message_edit",
  title: "Edit a message's text",
  description:
    "Replace the text of a message the bot itself sent (in a channel, an administrator bot with \"Edit messages of others\" may also edit other posts). Telegram shows the message as edited. Telegram does not let a bot read a message by id, so the check can only confirm the chat and the bot's rights; Telegram refuses messages the bot may not edit.",
  input: { chat: chatArg, messageId: messageIdArg, text, format: formatArg, linkPreview: z.boolean().default(true) },
  publishes: true,
  async plan({ api }, a) {
    const { where } = await checkChat(api, a.chat, "edit");
    return `Replace the text of message ${a.messageId} in ${where} (new text: ${a.text.length} characters).`;
  },
  async run({ api }, a) {
    const r = await tg<TgMessage | true>(
      api,
      "editMessageText",
      { chat_id: a.chat, message_id: a.messageId, ...textFields(a.text, a.format), ...(a.linkPreview ? {} : { link_preview_options: { is_disabled: true } }) },
      { post: true },
    );
    return r === true ? { chatId: a.chat, where: a.chat, messageId: a.messageId, date: null } : sentResult(r);
  },
  audit: (_a, r) => ({ target: target(r.where, r), summary: "edited a message's text" }),
});

export const telegramMessagePin = writeTool({
  name: "telegram_message_pin",
  title: "Pin a message",
  description: "Pin a message in a chat (groups: the bot needs the administrator right \"Pin messages\"; channels: \"Edit messages of others\"). Silent by default; with silent=false members are notified.",
  input: { chat: chatArg, messageId: messageIdArg, silent: z.boolean().default(true).describe("Pin without notifying members (default true)") },
  idempotent: true,
  publishes: true,
  async plan({ api }, a) {
    const { where } = await checkChat(api, a.chat, "pin");
    return `Pin message ${a.messageId} in ${where}${a.silent ? " without a notification" : ", notifying members"}.`;
  },
  async run({ api }, a) {
    await tg<boolean>(api, "pinChatMessage", { chat_id: a.chat, message_id: a.messageId, disable_notification: a.silent }, { post: true });
    const c = await tg<TgChat>(api, "getChat", { chat_id: a.chat }).catch(() => undefined);
    return { chatId: c?.id ?? a.chat, where: c ? chatLabel(c) : a.chat, messageId: a.messageId, pinned: true };
  },
  audit: (_a, r) => ({ target: target(r.where, r), summary: "pinned a message" }),
});

export const TELEGRAM_WRITE_TOOLS = [telegramMessageSend, telegramPhotoSend, telegramDocumentSend, telegramMessageEdit, telegramMessagePin];
