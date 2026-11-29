/**
 * Read tools of Telegram personal accounts: who am I, the chat list, one chat, its messages, search, contacts.
 * Text and media KIND only: media is never downloaded, nothing is marked read by reading, and posts of broadcast
 * channels are not read (they are listed in the chat list without their last post).
 */
import { z } from "zod";
import { readTool } from "../types";
import { chatIdArg, DIALOG_OFFSET_MAX, rpcOf, type ChatInfo, type DialogItem, type Me, type Msg, type Person } from "./api";

const limit = (max: number, def: number) => z.number().int().min(1).max(max).default(def).describe(`How many (1-${max}, default ${def})`);
const isoDate = z.string().datetime({ offset: true }).describe("ISO 8601 date-time, e.g. 2026-11-20T00:00:00Z");

export const telegramuserMe = readTool({
  name: "telegramuser_me",
  title: "Who am I",
  description: "The Telegram account this label signs in as: user id, name and username (no phone number).",
  input: {},
  async run(ctx) {
    return rpcOf(ctx).call<Me>("me");
  },
});

export const telegramuserDialogs = readTool({
  name: "telegramuser_dialogs",
  title: "Recent chats",
  description:
    "The account's chats, newest activity first: private chats, bots, groups and channels, with unread and mention counts and the last message (text capped; not shown for broadcast channels). Archived chats are left out unless includeArchived=true. Page with offset (up to 500).",
  input: {
    limit: limit(50, 20),
    offset: z.number().int().min(0).max(DIALOG_OFFSET_MAX).default(0).describe("Skip this many chats (paging; next page = offset + limit)"),
    includeArchived: z.boolean().default(false).describe("Also list archived chats"),
    unreadOnly: z.boolean().default(false).describe("Only chats with unread messages"),
  },
  pagingHint: "Use a smaller limit or page with offset.",
  async run(ctx, a) {
    const r = await rpcOf(ctx).call<{ items: DialogItem[]; more: boolean }>("dialogs", { limit: a.limit, offset: a.offset, archived: a.includeArchived, unreadOnly: a.unreadOnly });
    const next = r.more && a.offset + a.limit <= DIALOG_OFFSET_MAX ? a.offset + a.limit : undefined;
    return { chats: r.items, ...(next !== undefined ? { nextOffset: next } : {}) };
  },
});

export const telegramuserChat = readTool({
  name: "telegramuser_chat",
  title: "Chat info",
  description: "One chat of the account by chatId: type, title, username, member count for groups, whether it is a saved contact and whether the account already has a chat with it (which sending requires).",
  input: { chatId: chatIdArg },
  async run(ctx, a) {
    return rpcOf(ctx).call<ChatInfo>("chat", { chatId: a.chatId });
  },
});

export const telegramuserMessages = readTool({
  name: "telegramuser_messages",
  title: "Messages of a chat",
  description:
    "Messages of one private chat or group, newest first: id, date, sender, text or caption (capped), media kind and reply target. Media is never downloaded. Page with offsetId (the nextOffsetId of the previous page) or start before a date. Reading does not mark anything read. Broadcast channels are not included.",
  input: {
    chatId: chatIdArg,
    limit: limit(50, 20),
    offsetId: z.number().int().positive().optional().describe("Return messages older than this message id (paging)"),
    before: isoDate.optional().describe("Return messages older than this date (ignored with offsetId)"),
  },
  pagingHint: "Use a smaller limit and page with offsetId.",
  async run(ctx, a) {
    const r = await rpcOf(ctx).call<{ messages: Msg[]; nextOffsetId?: number }>("history", { chatId: a.chatId, limit: a.limit, ...(a.offsetId ? { offsetId: a.offsetId } : {}), ...(a.before ? { before: a.before } : {}) });
    return { chatId: a.chatId, messages: r.messages, ...(r.nextOffsetId ? { nextOffsetId: r.nextOffsetId } : {}) };
  },
});

export const telegramuserSearch = readTool({
  name: "telegramuser_search",
  title: "Search messages",
  description:
    "Search message text in one chat (chatId) or across the account's chats (no chatId), newest first. Broadcast channel posts are left out. Telegram rate-limits search: when it answers with a flood wait, the error says how many seconds to wait; do not repeat searches in a loop.",
  input: {
    query: z.string().trim().min(1).max(200).describe("Text to look for"),
    chatId: chatIdArg.optional().describe("Only in this chat (numeric id)"),
    limit: limit(50, 20),
    offsetId: z.number().int().positive().optional().describe("In one chat: results older than this message id (paging)"),
    before: isoDate.optional().describe("Across chats: results older than this date (paging: the `before` of the previous page)"),
  },
  pagingHint: "Use a smaller limit and page with offsetId (one chat) or before (all chats).",
  async run(ctx, a) {
    const rpc = rpcOf(ctx);
    if (a.chatId) {
      const r = await rpc.call<{ messages: Msg[]; nextOffsetId?: number }>("search", { chatId: a.chatId, query: a.query, limit: a.limit, ...(a.offsetId ? { offsetId: a.offsetId } : {}) });
      return { chatId: a.chatId, messages: r.messages, ...(r.nextOffsetId ? { nextOffsetId: r.nextOffsetId } : {}) };
    }
    const r = await rpc.call<{ messages: Msg[]; before?: string }>("searchGlobal", { query: a.query, limit: a.limit, ...(a.before ? { before: a.before } : {}) });
    return { messages: r.messages, ...(r.before ? { before: r.before } : {}) };
  },
});

export const telegramuserContactsSearch = readTool({
  name: "telegramuser_contacts_search",
  title: "Find a contact",
  description:
    "Find people by name or username among the account's saved contacts, plus public usernames Telegram matches. Returns user id, name, username and whether they are a saved contact; never phone numbers. Finding a public username does not make it possible to message a stranger: sending needs an existing chat or a saved contact.",
  input: { query: z.string().trim().min(2).max(64).describe("Name or username (without @ is fine)"), limit: limit(20, 10) },
  async run(ctx, a) {
    return rpcOf(ctx).call<{ people: Person[] }>("contacts", { query: a.query.replace(/^@/, ""), limit: a.limit });
  },
});

export const TELEGRAMUSER_READ_TOOLS = [telegramuserMe, telegramuserDialogs, telegramuserChat, telegramuserMessages, telegramuserSearch, telegramuserContactsSearch];
