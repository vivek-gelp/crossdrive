/**
 * Write tools of Telegram personal accounts: send a text message, reply to a message, mark a chat read.
 *
 * The anti-cold-outreach gate: plan() refuses any chat the account has no existing chat with and that is not a saved
 * contact (no sending to phone numbers, no resolving a username to message a stranger), and the connection that sends
 * checks the same again (mtproto.ts). One chat per call by construction (a single numeric chatId). The kit adds the
 * per-account send limit (ServiceDef.sendLimit: 20 an hour, one per 3 seconds) and queues every call on an "Ask me
 * first" account. Flood waits are reported, never retried. Audit: chat id and title, message id; never the text.
 * Deliberately absent: forwarding, editing or deleting messages, media, groups and channels management, contacts.
 */
import { writeTool, type ServiceCtx } from "../types";
import { chatIdArg, messageIdArg, rpcOf, sendTextArg, type Msg, type Relation } from "./api";

type Sent = { messageId: number; chatId: string; title: string; date: string };

const chatTarget = (r: { chatId: string; title: string }) => `${r.title.slice(0, 80)} (chat ${r.chatId})`;

/** The gate every write passes in plan(): an existing chat or a saved contact, and not a broadcast channel. */
export async function checkRecipient(ctx: ServiceCtx, chatId: string, what: "send" | "read"): Promise<{ where: string; title: string }> {
  if (!/^-?\d{1,20}$/.test(chatId)) throw new Error("Exactly one numeric chatId is allowed per call.");
  const r = await rpcOf(ctx).call<Relation>("relation", { chatId });
  if (!r.chat || (!r.inDialogs && !r.contact)) {
    throw new Error(
      `Chat ${chatId} is not among this account's chats and is not a saved contact. Crossdrive only ${what === "send" ? "sends to" : "marks"} chats the owner already has; it never starts conversations with strangers. Nothing was ${what === "send" ? "sent" : "changed"}.`,
    );
  }
  if (what === "send" && r.chat.type === "channel") throw new Error("Posting to broadcast channels is not included. Nothing was sent.");
  return { where: `${r.chat.title} (${r.chat.type} ${chatId})`, title: r.chat.title };
}

const chars = (t: string) => `${t.length} character${t.length === 1 ? "" : "s"}`;

export const telegramuserMessageSend = writeTool({
  name: "telegramuser_message_send",
  title: "Send a message",
  description:
    "Send a text message AS THE OWNER to one chat the account already has (from telegramuser_dialogs) or to a saved contact. Strangers, phone numbers and usernames without an existing chat are refused. One chat per call, at most 20 messages an hour per account. Never use for bulk, repeated or unsolicited messages. Messages cannot be edited or deleted through Crossdrive.",
  input: { chatId: chatIdArg, text: sendTextArg },
  publishes: true,
  async plan(ctx, a) {
    const { where } = await checkRecipient(ctx, a.chatId, "send");
    return { summary: `Send a message (${chars(a.text)}) as the owner to ${where}.`, details: { chatId: a.chatId } };
  },
  async run(ctx, a) {
    const r = await rpcOf(ctx).call<Sent>("send", { chatId: a.chatId, text: a.text });
    return r;
  },
  audit: (_a, r) => ({ target: `${chatTarget(r)}#${r.messageId}`, summary: "sent a message" }),
});

export const telegramuserMessageReply = writeTool({
  name: "telegramuser_message_reply",
  title: "Reply to a message",
  description:
    "Reply AS THE OWNER to one message (messageId from telegramuser_messages) in a chat the account already has or with a saved contact. Same gate and limits as telegramuser_message_send.",
  input: { chatId: chatIdArg, messageId: messageIdArg, text: sendTextArg },
  publishes: true,
  async plan(ctx, a) {
    const { where } = await checkRecipient(ctx, a.chatId, "send");
    const m = await rpcOf(ctx).call<Msg | null>("message", { chatId: a.chatId, messageId: a.messageId });
    if (!m) throw new Error(`Message ${a.messageId} does not exist in chat ${a.chatId}. Nothing was sent.`);
    return { summary: `Reply (${chars(a.text)}) as the owner to message ${a.messageId} in ${where}.`, details: { chatId: a.chatId, messageId: a.messageId } };
  },
  async run(ctx, a) {
    return rpcOf(ctx).call<Sent>("send", { chatId: a.chatId, text: a.text, replyTo: a.messageId });
  },
  audit: (a, r) => ({ target: `${chatTarget(r)}#${r.messageId}`, summary: `replied to message ${a.messageId}` }),
});

export const telegramuserChatMarkRead = writeTool({
  name: "telegramuser_chat_mark_read",
  title: "Mark a chat read",
  description: "Mark one chat of the account as read (up to maxMessageId, or all of it). The other side sees read receipts as usual. Reversible in the Telegram app (Mark as unread).",
  input: { chatId: chatIdArg, maxMessageId: messageIdArg.optional().describe("Read up to this message id (default: everything)") },
  idempotent: true,
  async plan(ctx, a) {
    const { where } = await checkRecipient(ctx, a.chatId, "read");
    return `Mark ${where} as read${a.maxMessageId ? ` up to message ${a.maxMessageId}` : ""}.`;
  },
  async run(ctx, a) {
    return rpcOf(ctx).call<{ chatId: string; title: string; read: boolean }>("markRead", { chatId: a.chatId, ...(a.maxMessageId ? { maxId: a.maxMessageId } : {}) });
  },
  audit: (a, r) => ({ target: chatTarget(r), summary: a.maxMessageId ? `marked read up to ${a.maxMessageId}` : "marked read" }),
});

export const TELEGRAMUSER_WRITE_TOOLS = [telegramuserMessageSend, telegramuserMessageReply, telegramuserChatMarkRead];
