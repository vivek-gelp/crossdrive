/**
 * Telegram personal accounts (MTProto): the operations the guarded connection offers (declared on the transport in
 * service.ts), their plain-JSON shapes, argument schemas and error wording. Shared by the real connection
 * (mtproto.ts), the test double (testing/fakeTelegramUser.ts) and the tools.
 */
import { z } from "zod";
import type { ServiceCtx } from "../types";

/** Operations, by kind. Nothing else can be called (rpc.ts refuses undeclared names). */
export const READ_OPS = ["me", "dialogs", "chat", "relation", "history", "message", "search", "searchGlobal", "contacts"] as const;
export const WRITE_OPS = ["send", "markRead"] as const;
export const REVOKE_OPS = ["logOut"] as const;

export type ChatType = "user" | "bot" | "group" | "supergroup" | "channel";

export interface ChatRef {
  /** Telegram's marked id: users positive, basic groups negative, supergroups and channels -100... */
  chatId: string;
  type: ChatType;
  title: string;
  username?: string;
}

export interface DialogItem extends ChatRef {
  unread: number;
  mentions: number;
  pinned: boolean;
  muted: boolean;
  archived: boolean;
  /** Absent for broadcast channels (their posts are not read here; see docs). */
  lastMessage?: { id: number; date: string; out: boolean; text: string; media?: string };
}

export interface ChatInfo extends ChatRef {
  members?: number;
  contact: boolean;
  inDialogs: boolean;
  unread?: number;
}

export interface Relation {
  inDialogs: boolean;
  contact: boolean;
  chat?: ChatRef;
}

export interface Msg {
  id: number;
  date: string;
  out: boolean;
  from?: { id: string; name: string };
  text: string;
  truncated?: boolean;
  /** Media kind only (photo, video, voice, document, ...); media is never downloaded. */
  media?: string;
  replyTo?: number;
  chat?: ChatRef;
}

export interface Person {
  id: string;
  name: string;
  username?: string;
  contact: boolean;
  bot: boolean;
}

export interface Me {
  id: string;
  name: string;
  username?: string;
}

export const MAX_TEXT = 4000;
export const SEND_MAX = 4096;
export const DIALOG_SCAN_MAX = 1000;
export const DIALOG_OFFSET_MAX = 500;

export function capText(s: string | undefined | null): { text: string; truncated?: boolean } {
  const t = s ?? "";
  return t.length > MAX_TEXT ? { text: t.slice(0, MAX_TEXT), truncated: true } : { text: t };
}

/** A single chat id: one recipient per call by construction (no lists, usernames or phone numbers). */
export const chatIdArg = z
  .string()
  .trim()
  .regex(/^-?\d{1,20}$/, "a numeric chat id from telegramuser_dialogs or telegramuser_contacts_search")
  .describe("Chat id (numeric, from telegramuser_dialogs or telegramuser_contacts_search). Exactly one chat.");

export const messageIdArg = z.number().int().positive().max(2 ** 31).describe("Message id from telegramuser_messages");

export const sendTextArg = z
  .string()
  .min(1)
  .max(SEND_MAX)
  .refine((s) => s.trim().length > 0, "text must not be blank")
  .describe(`Message text, plain (up to ${SEND_MAX} characters). Formatting is sent as typed.`);

/** The guarded connection of this call (the kit always supplies it for this service). */
export function rpcOf(ctx: ServiceCtx) {
  if (!ctx.rpc) throw new Error("Telegram (personal account): no connection for this call.");
  return ctx.rpc;
}

/** Plain words for a Telegram error text (`FLOOD_WAIT_30`, `PHONE_CODE_INVALID`, ...). Never contains a secret. */
export function describeTelegramError(text: string, op: string, seconds?: number): string {
  const flood = /^FLOOD_WAIT_(\d+)$/.exec(text);
  const wait = seconds ?? (flood ? Number(flood[1]) : undefined);
  const sending = op === "send";
  const nothing = sending ? "The message was NOT sent and Crossdrive does not retry it." : "Nothing was changed.";
  if (flood || text === "FLOOD_WAIT_%d" || text === "FLOOD_PREMIUM_WAIT_%d") return `Telegram asks to wait ${wait ?? "some"} seconds before this account makes that request again (flood limit). ${nothing} Wait, then try once more; repeated floods can get the account limited.`;
  switch (text) {
    case "PEER_FLOOD":
      return `Telegram has limited this account for sending to people who are not its contacts (PEER_FLOOD). ${nothing} Stop sending; see @SpamBot in Telegram.`;
    case "PHONE_CODE_INVALID":
      return "The login code is wrong. Check the code Telegram sent (in the Telegram app, not SMS, usually) and enter it again.";
    case "PHONE_CODE_EXPIRED":
      return "The login code expired. Start again from /connect to get a new code.";
    case "PHONE_CODE_EMPTY":
      return "Enter the login code Telegram sent.";
    case "SESSION_PASSWORD_NEEDED":
      return "This account has a two-step verification password. Enter it to finish signing in.";
    case "PASSWORD_HASH_INVALID":
      return "The two-step verification password is wrong. Enter it again.";
    case "PHONE_NUMBER_INVALID":
      return "Telegram does not accept this phone number. Use international format, e.g. +44 7700 900123.";
    case "PHONE_NUMBER_BANNED":
      return "Telegram says this phone number is banned. Nothing was connected.";
    case "PHONE_NUMBER_UNOCCUPIED":
      return "No Telegram account uses this phone number. Sign up in an official Telegram app first.";
    case "API_ID_INVALID":
    case "API_ID_PUBLISHED_FLOOD":
      return "Telegram rejected the api_id / api_hash pair. Copy both again from my.telegram.org, API development tools.";
    case "AUTH_KEY_UNREGISTERED":
    case "SESSION_REVOKED":
    case "SESSION_EXPIRED":
    case "USER_DEACTIVATED":
    case "USER_DEACTIVATED_BAN":
    case "AUTH_KEY_DUPLICATED":
      return `Telegram ended this sign-in (${text}), for example because the session was terminated in Settings, Devices. Disconnect and connect the account again on /connect.`;
    case "CHAT_WRITE_FORBIDDEN":
    case "USER_IS_BLOCKED":
    case "YOU_BLOCKED_USER":
    case "USER_BANNED_IN_CHANNEL":
    case "CHAT_RESTRICTED":
      return `Telegram does not let this account write there (${text}). ${nothing}`;
    case "PEER_ID_INVALID":
    case "CHANNEL_PRIVATE":
    case "CHANNEL_INVALID":
    case "CHAT_ID_INVALID":
      return `Telegram does not know that chat for this account (${text}).`;
    case "MESSAGE_ID_INVALID":
      return "That message does not exist in this chat.";
    case "MESSAGE_TOO_LONG":
      return `The message is too long for Telegram (${SEND_MAX} characters at most). ${nothing}`;
    case "SEARCH_QUERY_EMPTY":
      return "Give a search text.";
    default:
      return `Telegram refused the request (${text.replace(/[^A-Z0-9_%]/g, "").slice(0, 60) || "unknown error"}). ${nothing}`;
  }
}

export class TelegramUserError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "TelegramUserError";
  }
}
