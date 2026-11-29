/**
 * Read tools of the Telegram service. A bot sees only what Telegram delivers to it: there is no way to read a chat's
 * history through the Bot API. telegram_updates reads the bot's pending update queue WITHOUT confirming anything (no
 * offset is ever sent), so another program polling the same bot still gets every update; Telegram keeps unconfirmed
 * updates for at most 24 hours.
 */
import { z } from "zod";
import { readTool } from "../types";
import { botMember, chatArg, chatLabel, getMe, rightsOf, tg, TelegramError, userName, type TgChat, type TgMember, type TgUser } from "./api";

type Obj = Record<string, unknown>;

interface WebhookInfo {
  url?: string;
  pending_update_count?: number;
  last_error_date?: number;
  last_error_message?: string;
}

function webhookHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return "(unparseable)";
  }
}

export const telegramMe = readTool({
  name: "telegram_me",
  title: "Bot identity",
  description: "The bot's identity (id, @username, name), what it may do (join groups, read all group messages or only commands and replies in privacy mode, inline mode) and how its updates are delivered (webhook or getUpdates, with the number waiting).",
  input: {},
  async run({ api }) {
    const me = await getMe(api);
    const hook = await tg<WebhookInfo>(api, "getWebhookInfo");
    return {
      id: me.id,
      username: me.username ? `@${me.username}` : null,
      name: userName(me),
      canJoinGroups: me.can_join_groups ?? null,
      readsAllGroupMessages: me.can_read_all_group_messages ?? null,
      privacyNote: me.can_read_all_group_messages ? "Privacy mode is off: the bot receives every message in groups it is in." : "Privacy mode is on: in groups the bot receives only commands, replies to it and mentions of it (channel posts are always delivered where it is an administrator).",
      supportsInlineQueries: me.supports_inline_queries ?? null,
      updates: hook.url
        ? { delivery: "webhook", webhookHost: webhookHost(hook.url), pending: hook.pending_update_count ?? 0, note: "telegram_updates cannot read updates while a webhook is set." }
        : { delivery: "getUpdates", pending: hook.pending_update_count ?? 0 },
    };
  },
});

export const telegramChat = readTool({
  name: "telegram_chat",
  title: "Chat details",
  description: "Details of one channel, group or private chat the bot can see, by numeric id or @channelusername: title, type, description, member count, linked discussion group, and the bot's own status and administrator rights there.",
  input: { chat: chatArg },
  async run({ api }, a) {
    const c = await tg<TgChat>(api, "getChat", { chat_id: a.chat });
    const count = c.type === "private" ? null : await tg<number>(api, "getChatMemberCount", { chat_id: a.chat }).catch(() => null);
    const me = await getMe(api);
    const m = c.type === "private" ? undefined : await botMember(api, a.chat, me);
    return {
      id: c.id,
      type: c.type,
      where: chatLabel(c),
      title: c.title ?? null,
      username: c.username ? `@${c.username}` : null,
      name: c.type === "private" ? [c.first_name, c.last_name].filter(Boolean).join(" ") : null,
      description: c.description ?? null,
      memberCount: count,
      linkedChatId: c.linked_chat_id ?? null,
      bot: c.type === "private" ? { status: "private chat" } : { status: m?.status ?? "unknown", rights: rightsOf(m) },
    };
  },
});

function summarizeMessage(kind: string, m: Obj) {
  const chat = m.chat as TgChat | undefined;
  const from = m.from as TgUser | undefined;
  const media = ["photo", "video", "document", "audio", "voice", "sticker", "animation", "video_note", "location", "poll", "contact"].filter((k) => m[k] !== undefined);
  return {
    kind,
    chat: chat ? { id: chat.id, type: chat.type, title: chat.title ?? null, username: chat.username ? `@${chat.username}` : null } : null,
    messageId: m.message_id ?? null,
    date: typeof m.date === "number" ? new Date(m.date * 1000).toISOString() : null,
    from: from ? { id: from.id, name: userName(from), username: from.username ? `@${from.username}` : null, isBot: from.is_bot === true } : m.sender_chat ? { chat: (m.sender_chat as TgChat).title ?? null } : null,
    text: typeof m.text === "string" ? m.text : typeof m.caption === "string" ? m.caption : null,
    media,
    replyTo: (m.reply_to_message as Obj | undefined)?.message_id ?? null,
  };
}

const KINDS = ["message", "edited_message", "channel_post", "edited_channel_post"] as const;

export const telegramUpdates = readTool({
  name: "telegram_updates",
  title: "Recent messages the bot received",
  description:
    "Messages and channel posts Telegram has delivered to the bot and nobody has confirmed yet (the oldest first, up to limit). Read-only: Crossdrive never confirms updates, so another program using this bot still receives them. Limits of the Bot API: a bot cannot read a chat's history; it only gets messages sent after it joined (in groups with privacy mode on only commands, replies and mentions); Telegram keeps unconfirmed updates for at most 24 hours; refused while a webhook is set.",
  input: {
    limit: z.number().int().min(1).max(100).default(50),
    chat: chatArg.optional().describe("Only updates from this chat (numeric id or @username)"),
    afterUpdateId: z.number().int().nonnegative().optional().describe("Only updates with a higher update_id (use the last one you saw)"),
  },
  pagingHint: "Use a smaller limit, filter by chat, or pass afterUpdateId.",
  async run({ api }, a) {
    const hook = await tg<WebhookInfo>(api, "getWebhookInfo");
    if (hook.url) throw new Error(`This bot delivers its updates to a webhook (${webhookHost(hook.url)}), so they cannot be read here. Crossdrive does not change webhooks; remove the webhook in the program that set it if you want this tool to work.`);
    let updates: Obj[];
    try {
      // No offset and no allowed_updates: either would change what the bot's queue delivers to other readers.
      updates = await tg<Obj[]>(api, "getUpdates", { limit: a.limit, timeout: 0 });
    } catch (e) {
      if (e instanceof TelegramError && e.code === 409) throw new Error("Telegram refused (409): another program is polling this bot's updates right now, or a webhook was just set. Try again in a moment.");
      throw e;
    }
    const want = a.chat;
    const items = updates
      .filter((u) => a.afterUpdateId === undefined || (u.update_id as number) > a.afterUpdateId)
      .flatMap((u) => {
        const kind = KINDS.find((k) => u[k] !== undefined);
        if (!kind) return [{ updateId: u.update_id as number, kind: Object.keys(u).find((k) => k !== "update_id") ?? "unknown" }];
        const s = summarizeMessage(kind, u[kind] as Obj);
        if (want && !(String(s.chat?.id) === want || (s.chat?.username ?? "").toLowerCase() === want.toLowerCase())) return [];
        return [{ updateId: u.update_id as number, ...s }];
      });
    return {
      updates: items,
      returned: updates.length,
      lastUpdateId: updates.length ? (updates[updates.length - 1]!.update_id as number) : null,
      note: "These are unconfirmed updates, oldest first; Crossdrive leaves them unconfirmed. If 100 are pending, newer ones appear only after the program that owns the bot confirms older ones. Updates older than 24 hours are gone.",
    };
  },
});

export const telegramChatAdmins = readTool({
  name: "telegram_chat_admins",
  title: "Chat administrators",
  description: "The administrators of a channel or group (people and bots), with their titles and rights. Needs the bot to be a member (for channels: an administrator).",
  input: { chat: chatArg },
  async run({ api }, a) {
    const list = await tg<TgMember[]>(api, "getChatAdministrators", { chat_id: a.chat });
    return {
      admins: list.map((m) => ({ userId: m.user.id, name: userName(m.user), username: m.user.username ? `@${m.user.username}` : null, isBot: m.user.is_bot === true, status: m.status, title: m.custom_title ?? null, rights: rightsOf(m) })),
    };
  },
});

export const TELEGRAM_READ_TOOLS = [telegramMe, telegramChat, telegramUpdates, telegramChatAdmins];
