/**
 * Telegram Bot API helpers (https://core.telegram.org/bots/api). Every call goes through the kit's ServiceApi: the bot
 * token sits in the URL path (`/bot<token>/<method>`), which the kit inserts and redacts (TokenAuth.pathSecret), so
 * this module only ever names the method. Reads are GETs with a query string (the Bot API accepts GET for every
 * method); writes are JSON POSTs. Telegram answers `{ ok, result }` or `{ ok: false, error_code, description,
 * parameters }`; tg() maps the failures to plain sentences.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";

export const TELEGRAM_API = "https://api.telegram.org";
export const TELEGRAM_HOST = "api.telegram.org";
export const MAX_TEXT = 4096;
export const MAX_CAPTION = 1024;
/** BotFather tokens: the bot's numeric id, a colon, then 35 characters (we accept a little more either way). */
export const BOT_TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{30,64}$/;

type Obj = Record<string, unknown>;

export class TelegramError extends Error {
  constructor(
    message: string,
    public readonly code: number,
    public readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

export const chatArg = z
  .string()
  .trim()
  .regex(/^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/, "a numeric chat id (channels and supergroups start with -100) or @channelusername")
  .describe("Chat: numeric id (e.g. -1001234567890 for a channel or supergroup, a user's id for a private chat) or @channelusername");

export const messageIdArg = z.number().int().positive().describe("Message id (message_id) in that chat");

function failure(method: string, j: Obj, status: number): TelegramError {
  const code = typeof j.error_code === "number" ? j.error_code : status;
  const desc = typeof j.description === "string" ? j.description.slice(0, 300) : `HTTP ${status}`;
  const params = (j.parameters ?? {}) as { retry_after?: number; migrate_to_chat_id?: number };
  if (code === 401) return new TelegramError("Telegram rejected the bot token (401 Unauthorized). It may have been revoked or regenerated in @BotFather; paste the current token with Replace token on /connect.", 401);
  if (code === 403) {
    return new TelegramError(
      `Telegram refused this (${desc}). The bot is not a member of that chat, was removed or blocked by the user, or lacks the administrator right it needs; add it to the chat (for a channel: as an administrator that may post).`,
      403,
    );
  }
  if (code === 429) {
    const wait = typeof params.retry_after === "number" ? params.retry_after : undefined;
    return new TelegramError(`Telegram is rate limiting this bot${wait !== undefined ? `; it asks to wait ${wait} seconds` : ""}. Nothing was done; try again later.`, 429, wait);
  }
  if (code === 409) return new TelegramError(`Telegram answered 409 (${desc}). A webhook is set for this bot, or another program is reading its updates at the same time.`, 409);
  if (params.migrate_to_chat_id !== undefined) return new TelegramError(`This group was upgraded to a supergroup; use chat id ${params.migrate_to_chat_id} instead.`, code);
  return new TelegramError(`Telegram ${method} failed (${code}: ${desc}).`, code);
}

/** Call one Bot API method. GET with a query string, or (post) a JSON body. Resolves to `result`. */
export async function tg<T = unknown>(api: ServiceApi, method: string, params: Obj = {}, opts: { post?: boolean } = {}): Promise<T> {
  let res: Response;
  if (opts.post) {
    res = await api.fetch(method, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) });
  } else {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    const qs = q.toString();
    res = await api.fetch(qs ? `${method}?${qs}` : method);
  }
  const text = await res.text();
  let j: Obj;
  try {
    j = JSON.parse(text) as Obj;
  } catch {
    throw new TelegramError(`Telegram ${method}: unexpected answer (HTTP ${res.status}).`, res.status);
  }
  if (j.ok === true) return j.result as T;
  throw failure(method, j, res.status);
}

/** Telegram's 429 body: `{ parameters: { retry_after } }` in seconds. */
export function retryAfterInBody(body: unknown): number | undefined {
  const r = (body as { parameters?: { retry_after?: unknown } } | undefined)?.parameters?.retry_after;
  return typeof r === "number" ? r : undefined;
}

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
  can_join_groups?: boolean;
  can_read_all_group_messages?: boolean;
  supports_inline_queries?: boolean;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  description?: string;
  linked_chat_id?: number;
  [k: string]: unknown;
}

export interface TgMember {
  status: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";
  user: TgUser;
  custom_title?: string;
  [k: string]: unknown;
}

export function userName(u: TgUser | undefined): string {
  if (!u) return "";
  return [u.first_name, u.last_name].filter(Boolean).join(" ") || (u.username ? `@${u.username}` : String(u.id));
}

/** "Acme news (channel @acmenews, -1001...)" */
export function chatLabel(c: Pick<TgChat, "id" | "type" | "title" | "username" | "first_name" | "last_name">): string {
  const name = c.title ?? ([c.first_name, c.last_name].filter(Boolean).join(" ") || c.username || String(c.id));
  return `${name} (${c.type}${c.username ? ` @${c.username}` : ""}, ${c.id})`;
}

/** The can_* flags of a member, as a plain object. */
export function rightsOf(m: TgMember | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(m ?? {})) if (k.startsWith("can_") && typeof v === "boolean") out[k] = v;
  return out;
}

export async function getMe(api: ServiceApi): Promise<TgUser> {
  return tg<TgUser>(api, "getMe");
}

/** The bot's own membership in a chat, or undefined where Telegram will not say (some private chats). */
export async function botMember(api: ServiceApi, chat: string, me?: TgUser): Promise<TgMember | undefined> {
  const bot = me ?? (await getMe(api));
  try {
    return await tg<TgMember>(api, "getChatMember", { chat_id: chat, user_id: bot.id });
  } catch (e) {
    if (e instanceof TelegramError && (e.code === 400 || e.code === 403)) return undefined;
    throw e;
  }
}

export type Need = "post" | "edit" | "pin";

/**
 * The checks every write runs in plan(): the chat exists and the bot may act there. Channels: the bot must be an
 * administrator that may post (edit and pin need can_edit_messages). Groups: the bot must be a member that may send;
 * pinning needs an administrator with can_pin_messages.
 */
export async function checkChat(api: ServiceApi, chat: string, need: Need): Promise<{ chat: TgChat; where: string }> {
  const c = await tg<TgChat>(api, "getChat", { chat_id: chat });
  const where = chatLabel(c);
  if (c.type === "private") return { chat: c, where };
  const m = await botMember(api, chat);
  if (!m || m.status === "left" || m.status === "kicked") throw new Error(`The bot is not a member of ${where}. Add it to the ${c.type === "channel" ? "channel as an administrator" : "group"} first. Nothing was done.`);
  const admin = m.status === "administrator" || m.status === "creator";
  const right = (k: string) => m.status === "creator" || m[k] === true;
  if (c.type === "channel") {
    if (!admin) throw new Error(`The bot is not an administrator of ${where}; only administrators can post in a channel. Nothing was done.`);
    if (need === "post" && !right("can_post_messages")) throw new Error(`The bot may not post in ${where} (the administrator right "Post messages" is off). Nothing was done.`);
    if ((need === "edit" || need === "pin") && !right("can_edit_messages") && !(need === "edit" && right("can_post_messages"))) {
      throw new Error(`The bot lacks the administrator right "Edit messages of others" in ${where}, which ${need === "pin" ? "pinning" : "editing"} needs. Nothing was done.`);
    }
    return { chat: c, where };
  }
  if (m.status === "restricted" && m.can_send_messages === false && need !== "pin") throw new Error(`The bot is restricted in ${where} and may not send messages. Nothing was done.`);
  if (need === "pin" && !(admin && right("can_pin_messages"))) throw new Error(`Pinning in ${where} needs the bot to be an administrator with the right "Pin messages". Nothing was done.`);
  return { chat: c, where };
}

export type Format = "plain" | "basic";

export const formatArg = z
  .enum(["plain", "basic"])
  .default("plain")
  .describe('"plain" sends the text exactly as written. "basic" allows **bold**, _italic_, `code` and [text](https://link); everything else is escaped');

/** Escape for Telegram's HTML parse mode: every <, > and & that is not a tag must be an entity. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The "basic" subset, as Telegram HTML. The input is escaped first, so it cannot carry tags of its own. */
export function basicToHtml(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?:;])/g, "$1<i>$2</i>")
    .replace(/\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
}

/** sendMessage-style text fields for a format. */
export function textFields(text: string, format: Format, field: "text" | "caption" = "text"): Obj {
  return format === "basic" ? { [field]: basicToHtml(text), parse_mode: "HTML" } : { [field]: text };
}

export interface TgMessage {
  message_id: number;
  date?: number;
  chat: TgChat;
  [k: string]: unknown;
}

export function sentResult(m: TgMessage) {
  return { chatId: m.chat.id, where: chatLabel(m.chat), messageId: m.message_id, date: m.date ? new Date(m.date * 1000).toISOString() : null };
}
