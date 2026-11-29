/**
 * Slack Web API helpers for the slack_* tools: argument schemas, the request wrapper (Slack answers HTTP 200 with
 * `{ok:false, error}`; those codes become specific errors here), user-name resolution and result shaping.
 * Docs: https://docs.slack.dev/apis/web-api/ (methods at https://slack.com/api/<method>, bearer token in the
 * Authorization header, cursor pagination via response_metadata.next_cursor, HTTP 429 with Retry-After).
 */
import { z } from "zod";
import { ServiceHttpError, type ServiceApi } from "../http";

export const SLACK_API = "https://slack.com/api";
/** Longest message text returned per message; Slack truncates posted text above 40,000 characters. */
export const MAX_TEXT = 8000;
export const MAX_POST_CHARS = 40_000;
/** Most distinct users resolved to names in one call (users.info, Tier 4). */
export const MAX_NAME_LOOKUPS = 50;

type Obj = Record<string, unknown>;

export const channelArg = z
  .string()
  .regex(/^[CGD][A-Z0-9]{1,30}$/, "channel must be a Slack conversation id such as C0123ABCD (slack_conversations lists them)")
  .describe("Conversation id (C… channel, G… private channel, D… direct message), from slack_conversations");
export const tsArg = z
  .string()
  .regex(/^\d{9,11}\.\d{6}$/, "ts must be a Slack message timestamp such as 1730000000.123456")
  .describe("Message timestamp (ts), e.g. 1730000000.123456");
export const userIdArg = z.string().regex(/^[UW][A-Z0-9]{1,30}$/, "user must be a Slack user id such as U0123ABCD");
export const cursorArg = z.string().min(1).max(1000).optional().describe("nextCursor from the previous page");
export const timeArg = z
  .string()
  .max(40)
  .refine((v) => toSlackTs(v) !== undefined, "give an ISO 8601 time (2026-11-01T09:00:00Z) or a Slack ts");
export const pageLimit = (def: number, max: number) => z.number().int().min(1).max(max).default(def).describe(`Items per page (max ${max})`);

/** ISO 8601 or a Unix/Slack timestamp -> Slack ts string. */
export function toSlackTs(v: string): string | undefined {
  if (/^\d{1,11}(\.\d{1,6})?$/.test(v)) return v;
  if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? undefined : (ms / 1000).toFixed(6);
}

export function tsToIso(ts: unknown): string | null {
  const n = Number(ts);
  return ts !== undefined && ts !== null && Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null;
}

export type TokenKind = "user" | "bot";

export function tokenKind(token: string): TokenKind | undefined {
  return token.startsWith("xoxp-") ? "user" : token.startsWith("xoxb-") ? "bot" : undefined;
}

/** The identity recorded at connect time carries the token kind, so tools can refuse before any request. */
export const identityFor = (name: string, kind: TokenKind) => `${name} (${kind} token)`;
export function kindFromIdentity(identity: string | undefined): TokenKind | undefined {
  const m = /\((user|bot) token\)$/.exec(identity ?? "");
  return m ? (m[1] as TokenKind) : undefined;
}

const AUTH_ERRORS = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive"]);
const FORBIDDEN = new Set(["missing_scope", "not_in_channel", "no_permission", "access_denied", "not_allowed_token_type", "is_archived", "channel_is_archived", "ekm_access_denied", "team_access_not_granted"]);

/** Map a Slack `{ok:false, error}` answer to a specific error. Never contains the token. */
export function slackError(method: string, j: Obj, context?: string): ServiceHttpError {
  const code = String(j.error ?? "unknown_error");
  const what = context ?? "the conversation";
  if (AUTH_ERRORS.has(code)) return new ServiceHttpError(`Slack rejected the token (${code}); replace it on /connect (Replace token…).`, 401);
  if (code === "missing_scope") {
    const needed = typeof j.needed === "string" && j.needed ? j.needed : "(Slack did not name it)";
    return new ServiceHttpError(
      `Slack ${method}: the token is missing the scope ${needed}. In api.slack.com/apps open the app, OAuth & Permissions, add ${needed} to the scopes of this token type, reinstall the app to the workspace, then Replace token on /connect.`,
      403,
    );
  }
  if (code === "not_in_channel") return new ServiceHttpError(`Slack ${method}: the token's user or bot is not a member of ${what}. In Slack, open it and invite the app (/invite @your-app), then try again.`, 403);
  if (code === "not_allowed_token_type") return new ServiceHttpError(`Slack ${method} does not accept this kind of token (${code}); connect a user token (xoxp-) for it.`, 403);
  if (code === "channel_not_found") return new ServiceHttpError(`Slack ${method}: ${what} was not found, or this token cannot see it (a bot token sees only conversations it was added to).`, 404);
  if (code === "is_archived" || code === "channel_is_archived") return new ServiceHttpError(`Slack ${method}: ${what} is archived; nothing can be posted there.`, 403);
  if (code === "thread_not_found" || code === "message_not_found") return new ServiceHttpError(`Slack ${method}: no message with that ts in ${what} (${code}).`, 404);
  if (code === "user_not_found" || code === "users_not_found") return new ServiceHttpError(`Slack ${method}: no such user in this workspace (${code}).`, 404);
  if (code === "ratelimited" || code === "rate_limited") return new ServiceHttpError(`Slack ${method}: rate limited; wait a minute and try again.`, 429);
  if (code.startsWith("restricted_action")) return new ServiceHttpError(`Slack ${method}: the workspace does not allow this (${code}).`, 403);
  return new ServiceHttpError(`Slack ${method} failed: ${code}`.slice(0, 300), FORBIDDEN.has(code) ? 403 : 400);
}

async function parse(res: Response, method: string, context: string | undefined, accept: readonly string[]): Promise<Obj> {
  const text = await res.text().catch(() => "");
  let j: Obj | undefined;
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object") j = v as Obj;
  } catch {
    j = undefined;
  }
  if (res.status === 429) {
    const ra = res.headers.get("retry-after");
    throw new ServiceHttpError(`Slack ${method}: rate limited (429)${ra ? `; Slack asks to retry after ${ra} s` : ""}. Limits apply per method, per workspace, per minute.`, 429);
  }
  if (j && j.ok === false && typeof j.error === "string") {
    if (accept.includes(j.error)) return j;
    throw slackError(method, j, context);
  }
  if (!res.ok) {
    if (res.status === 401) throw new ServiceHttpError(`Slack rejected the token (401); replace it on /connect (Replace token…).`, 401);
    if (res.status === 403) throw new ServiceHttpError(`Slack ${method}: forbidden (403).`, 403);
    if (res.status === 404) throw new ServiceHttpError(`Slack has no method ${method} (404).`, 404);
    throw new ServiceHttpError(`Slack ${method} failed (${res.status}${res.statusText ? ` ${res.statusText}` : ""}).`, res.status);
  }
  if (!j || j.ok !== true) throw new ServiceHttpError(`Slack ${method}: unexpected answer (not a Slack API response).`, 502);
  return j;
}

export interface CallOpts {
  /** Names the conversation in error messages. */
  context?: string;
  /** Slack error codes returned as data instead of thrown (e.g. already_reacted). */
  accept?: readonly string[];
}

/** GET a Web API method with query arguments. */
export async function slackGet<T = Obj>(api: ServiceApi, method: string, query: Record<string, string | number | boolean | undefined> = {}, o: CallOpts = {}): Promise<T & Obj> {
  const res = await api.fetch(api.url(method, query).toString(), { method: "GET" });
  return (await parse(res, method, o.context, o.accept ?? [])) as T & Obj;
}

/** POST a Web API write method with a JSON body. */
export async function slackPost<T = Obj>(api: ServiceApi, method: string, body: Obj, o: CallOpts = {}): Promise<T & Obj> {
  const res = await api.fetch(api.url(method).toString(), { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
  return (await parse(res, method, o.context, o.accept ?? [])) as T & Obj;
}

export function nextCursor(j: Obj): string | undefined {
  const c = (j.response_metadata as Obj | undefined)?.next_cursor;
  return typeof c === "string" && c ? c : undefined;
}

export function pageOf(j: Obj) {
  const c = nextCursor(j);
  return { hasMore: c !== undefined || j.has_more === true, ...(c ? { nextCursor: c } : {}) };
}

export function displayName(u: Obj): string {
  const p = (u.profile ?? {}) as Obj;
  for (const v of [p.display_name, p.real_name, u.real_name, u.name]) if (typeof v === "string" && v.trim()) return v.trim();
  return String(u.id ?? "");
}

export function shapeUser(u: Obj) {
  const p = (u.profile ?? {}) as Obj;
  return {
    id: u.id,
    name: displayName(u),
    username: u.name,
    realName: (p.real_name as string | undefined) ?? (u.real_name as string | undefined) ?? null,
    title: (p.title as string | undefined) || null,
    email: (p.email as string | undefined) ?? null,
    isBot: u.is_bot === true,
    deleted: u.deleted === true,
    isAdmin: u.is_admin === true,
    tz: (u.tz as string | undefined) ?? null,
  };
}

/** Resolves user ids to display names, cached for one tool call. Lookups that fail leave the id unresolved. */
export class UserNames {
  private readonly cache = new Map<string, string | null>();
  private lookups = 0;
  constructor(private readonly api: ServiceApi) {}

  seed(users: Obj[]): void {
    for (const u of users) if (typeof u.id === "string") this.cache.set(u.id, displayName(u));
  }

  async resolve(ids: Iterable<string>): Promise<Record<string, string>> {
    const todo = [...new Set(ids)].filter((id) => /^[UW][A-Z0-9]+$/.test(id) && !this.cache.has(id));
    const batch = todo.slice(0, Math.max(0, MAX_NAME_LOOKUPS - this.lookups));
    this.lookups += batch.length;
    for (let i = 0; i < batch.length; i += 5) {
      await Promise.all(
        batch.slice(i, i + 5).map(async (id) => {
          try {
            const r = await slackGet<{ user: Obj }>(this.api, "users.info", { user: id });
            this.cache.set(id, displayName(r.user));
          } catch {
            this.cache.set(id, null);
          }
        }),
      );
    }
    const out: Record<string, string> = {};
    for (const [id, name] of this.cache) if (name) out[id] = name;
    return out;
  }
}

const MENTION_RE = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

export function mentionIds(text: string): string[] {
  return [...text.matchAll(MENTION_RE)].map((m) => m[1]!);
}

function cap(text: string, max = MAX_TEXT): { text: string; textTruncated?: true } {
  return text.length > max ? { text: text.slice(0, max), textTruncated: true } : { text };
}

function messageText(m: Obj): string {
  if (typeof m.text === "string" && m.text) return m.text;
  const att = Array.isArray(m.attachments) ? (m.attachments as Obj[]).map((a) => a.text ?? a.fallback).filter((x): x is string => typeof x === "string") : [];
  return att.join("\n");
}

export function shapeMessage(m: Obj, names: Record<string, string>) {
  const user = typeof m.user === "string" ? m.user : undefined;
  const bot = (m.bot_profile as Obj | undefined)?.name ?? (m.bot_id ? m.username : undefined);
  return {
    ts: m.ts,
    time: tsToIso(m.ts),
    user: user ?? null,
    userName: (user ? names[user] : undefined) ?? (typeof bot === "string" ? bot : null),
    ...(m.bot_id ? { bot: true } : {}),
    ...(typeof m.subtype === "string" ? { subtype: m.subtype } : {}),
    ...cap(messageText(m)),
    ...(typeof m.thread_ts === "string" ? { threadTs: m.thread_ts } : {}),
    ...(typeof m.reply_count === "number" ? { replyCount: m.reply_count, latestReply: m.latest_reply ?? null } : {}),
    ...(Array.isArray(m.reactions) && m.reactions.length ? { reactions: (m.reactions as Obj[]).map((r) => ({ name: r.name, count: r.count })) } : {}),
    ...(Array.isArray(m.files) && m.files.length ? { files: (m.files as Obj[]).map((f) => ({ id: f.id, name: f.name, title: f.title, filetype: f.filetype, size: f.size })) } : {}),
    ...(m.edited ? { edited: true } : {}),
  };
}

/** Shape a page of messages with user ids resolved to names (`users` maps every id seen to its name). */
export async function shapeMessages(names: UserNames, msgs: Obj[]) {
  const ids: string[] = [];
  for (const m of msgs) {
    if (typeof m.user === "string") ids.push(m.user);
    ids.push(...mentionIds(messageText(m)));
  }
  const users = await names.resolve(ids);
  return { messages: msgs.map((m) => shapeMessage(m, users)), users };
}

export function conversationType(c: Obj): "im" | "mpim" | "private" | "public" {
  if (c.is_im) return "im";
  if (c.is_mpim) return "mpim";
  if (c.is_private || c.is_group) return "private";
  return "public";
}

export function shapeConversation(c: Obj, names: Record<string, string> = {}) {
  const type = conversationType(c);
  const user = typeof c.user === "string" ? c.user : undefined;
  return {
    id: c.id,
    name: type === "im" ? (user ? (names[user] ?? user) : null) : (c.name ?? null),
    type,
    ...(user ? { user, userName: names[user] ?? null } : {}),
    isMember: type === "im" ? true : c.is_member === true,
    isArchived: c.is_archived === true,
    ...(c.is_general ? { isGeneral: true } : {}),
    ...(c.is_ext_shared ? { sharedExternally: true } : {}),
    topic: ((c.topic as Obj | undefined)?.value as string | undefined) || null,
    purpose: ((c.purpose as Obj | undefined)?.value as string | undefined) || null,
    ...(typeof c.num_members === "number" ? { members: c.num_members } : {}),
    created: tsToIso(c.created),
  };
}

/** A readable name for a conversation in plans and audit targets: `C123 (#general)`. */
export function conversationLabel(c: Obj): string {
  const type = conversationType(c);
  if (type === "im") return `${String(c.id)} (direct message)`;
  if (type === "mpim") return `${String(c.id)} (group message)`;
  return `${String(c.id)} (#${String(c.name ?? "?")})`;
}

export async function getConversation(api: ServiceApi, channel: string): Promise<Obj> {
  const r = await slackGet<{ channel: Obj }>(api, "conversations.info", { channel, include_num_members: true }, { context: channel });
  return r.channel;
}

/** The message at `ts` (top level or in a thread), or a 404 error. */
export async function findMessage(api: ServiceApi, channel: string, ts: string): Promise<Obj> {
  const h = await slackGet<{ messages?: Obj[] }>(api, "conversations.history", { channel, latest: ts, oldest: ts, inclusive: true, limit: 1 }, { context: channel });
  const top = h.messages?.find((m) => m.ts === ts);
  if (top) return top;
  const r = await slackGet<{ messages?: Obj[] }>(api, "conversations.replies", { channel, ts, latest: ts, oldest: ts, inclusive: true, limit: 5 }, { context: channel });
  const reply = r.messages?.find((m) => m.ts === ts);
  if (!reply) throw new ServiceHttpError(`Slack: no message with ts ${ts} in ${channel}.`, 404);
  return reply;
}

/** `@channel`, `@here`, `@everyone` (raw or as Slack's <!…> tokens) and user-group mentions notify many people. */
const BROADCAST_RE = /<!(channel|here|everyone)(\|[^>]*)?>|<!subteam\^[^>]+>|(^|[^\w@])@(channel|here|everyone)\b/i;

export function hasBroadcast(text: string): boolean {
  return BROADCAST_RE.test(text);
}
