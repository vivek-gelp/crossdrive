/**
 * Postiz public API helpers (https://docs.postiz.com/public-api/introduction, OpenAPI at
 * https://docs.postiz.com/public-api/openapi.json). Crossdrive only calls the HTTP API of the owner's own self-hosted
 * Postiz; no Postiz code is used. Base URL `https://<host>/api/public/v1`; the API key goes in the `Authorization` header
 * as is (no "Bearer"). A key belongs to one Postiz organisation, so every list below is that organisation's.
 *
 * Every request goes through the kit's ServiceApi (host allowlist = the one host the owner entered, no DELETE,
 * read-only views); call() maps Postiz's answers to plain sentences and passes its validation messages on verbatim.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";

type Obj = Record<string, unknown>;

export const POSTIZ = "Postiz";
/** Postiz's own floor is "in the future"; we ask for five minutes so the owner has time and clocks may differ. */
export const MIN_LEAD_MS = 5 * 60_000;
/** Nothing is planned further ahead than this. */
export const MAX_AHEAD_MS = 400 * 86_400_000;
export const MAX_CHANNELS = 20;
export const MAX_TEXT = 20_000;

// ---------------------------------------------------------------------------------------------------------------
// The Postiz address: one https host, public, no IP literal, no internal name. It is the label's only API host.

/** Whole-field check for the connect form (bare host or https URL); postizHost() applies the remaining rules. */
export const ADDRESS_FIELD_RE = /^(?:https:\/\/)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,63}\.?(?::443)?(?:\/\S*)?$/i;

const INTERNAL_SUFFIXES = ["localhost", "local", "internal", "intranet", "lan", "home", "corp", "private", "localdomain", "home.arpa", "test", "invalid", "onion"];

/** Normalise the stored address to its lower-case host; throws unless it is a dotted public DNS name. */
export function postizHost(config: Record<string, string>): string {
  const raw = (config.address ?? "").trim().toLowerCase();
  if (/^http:\/\//.test(raw)) throw new Error("Postiz: the address must use https (put Postiz behind a reverse proxy with a certificate).");
  if (!ADDRESS_FIELD_RE.test(raw)) throw new Error("Postiz: the address must be your Postiz host name, such as social.example.com (https, no IP address).");
  const host = (raw.replace(/^https:\/\//, "").split(/[/?#]/)[0] ?? "").replace(/:443$/, "").replace(/\.$/, "");
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((l) => !l)) throw new Error("Postiz: the address needs a dotted host name, such as social.example.com.");
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) throw new Error("Postiz: give the host name, not an IP address.");
  if (INTERNAL_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) throw new Error(`Postiz: ${host} is a private or internal name; Crossdrive only reaches Postiz on a public https host name.`);
  return host;
}

export const postizBase = (config: Record<string, string>) => `https://${postizHost(config)}/api/public/v1`;

// ---------------------------------------------------------------------------------------------------------------
// Requests and errors

export class PostizError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "PostizError";
  }
}

/** Postiz (NestJS) errors: `{ message: string | string[], error?, statusCode }`, sometimes `{ errors }`. Verbatim, capped. */
function postizMessage(text: string): string {
  try {
    const j = JSON.parse(text) as Obj;
    const parts: string[] = [];
    for (const v of [j.message, j.errors, j.error]) {
      if (typeof v === "string" && v) parts.push(v);
      else if (Array.isArray(v)) parts.push(v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("; "));
      else if (v && typeof v === "object") parts.push(JSON.stringify(v));
    }
    return [...new Set(parts)].join(": ").slice(0, 1000);
  } catch {
    return text.replace(/\s+/g, " ").trim().slice(0, 500);
  }
}

function waitWords(res: Response): string {
  const h = res.headers.get("retry-after");
  const sec = h && /^\d+$/.test(h.trim()) ? Number(h) : undefined;
  if (sec === undefined) return "wait up to an hour";
  return sec >= 120 ? `wait about ${Math.ceil(sec / 60)} minutes` : `wait ${sec} seconds`;
}

function failure(method: string, path: string, res: Response, text: string): PostizError {
  const msg = postizMessage(text);
  const s = res.status;
  if (s === 401) return new PostizError("Postiz rejected the API key (401). It may have been rotated in Postiz (Settings, Developers); paste the current key with Replace token on /connect.", 401);
  if (s === 403) return new PostizError(`Postiz refused this (403${msg ? `: ${msg}` : ""}): the API key's organisation does not own it. Each label reaches one Postiz organisation.`, 403);
  if (s === 404) return new PostizError(`Postiz has no such item (404 on ${method} ${path}${msg ? `: ${msg}` : ""}). Check the id with postiz_channels or postiz_posts.`, 404);
  if (s === 429) {
    return new PostizError(
      `Postiz's hourly limit is used up (429${msg ? `: ${msg}` : ""}). Creating posts is limited per hour for the whole instance (API_LIMIT, 90 by default; the official docker-compose sets 30). Nothing was created; ${waitWords(res)} and try again, or put several channels into one call.`,
      429,
    );
  }
  if (s === 400 || s === 422) return new PostizError(`Postiz refused the request (${s}): ${msg || "no reason given"}. Fix what it names and try again.`, s);
  if (s === 413) return new PostizError("Postiz refused the request as too large (413). Import media with postiz_media_import and pass media ids instead.", 413);
  return new PostizError(`Postiz ${method} ${path} failed (${s}${msg ? `: ${msg}` : ""}).`, s);
}

/** One request to the Postiz API. GET with a query, or a JSON body. Throws PostizError on a non-2xx answer. */
export async function call<T = unknown>(api: ServiceApi, method: "GET" | "POST" | "PUT", path: string, opts: { query?: Record<string, string | number | undefined>; json?: unknown } = {}): Promise<T> {
  const u = api.url(path, opts.query);
  const res = await api.fetch(u.toString(), {
    method,
    ...(opts.json !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(opts.json) } : {}),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw failure(method, u.pathname.replace(/^\/api\/public\/v1/, ""), res, text);
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new PostizError(`Postiz answered ${method} ${path} with something that is not JSON; is the address the Postiz host itself (not another site)?`, res.status);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Channels (Postiz "integrations") and customers

export interface Channel {
  id: string;
  platform: string;
  name: string;
  handle?: string;
  customer?: { id: string; name: string };
  disabled: boolean;
  /** Present when Postiz says the channel must be reconnected in Postiz. */
  needsReconnect?: boolean;
}

export function shapeChannel(raw: Obj): Channel {
  const c = raw.customer as { id?: unknown; name?: unknown } | null | undefined;
  const refresh = raw.refreshNeeded ?? raw.inBetweenSteps;
  return {
    id: String(raw.id ?? ""),
    platform: String(raw.identifier ?? raw.providerIdentifier ?? "unknown"),
    name: String(raw.name ?? ""),
    ...(typeof raw.profile === "string" && raw.profile ? { handle: raw.profile } : {}),
    ...(c && typeof c.id === "string" ? { customer: { id: c.id, name: String(c.name ?? "") } } : {}),
    disabled: raw.disabled === true,
    ...(typeof refresh === "boolean" ? { needsReconnect: refresh } : {}),
  };
}

export async function listChannels(api: ServiceApi, customer?: string): Promise<Channel[]> {
  const rows = await call<unknown>(api, "GET", "integrations", { query: { group: customer } });
  return (Array.isArray(rows) ? rows : []).map((r) => shapeChannel(r as Obj));
}

export const channelWords = (c: Channel) => `${c.platform} "${c.name}"${c.customer?.name ? ` (${c.customer.name})` : ""}`;

/**
 * Every id must be a channel of this label's organisation, enabled and not waiting for a reconnect. Returns the
 * channels in the order asked. Refuses with the list of what is there.
 */
export async function checkChannels(api: ServiceApi, ids: readonly string[]): Promise<Channel[]> {
  const all = await listChannels(api);
  const out: Channel[] = [];
  for (const id of ids) {
    const c = all.find((x) => x.id === id);
    if (!c) {
      const have = all.slice(0, 12).map((x) => `${x.id} (${x.platform} ${x.name})`).join(", ");
      throw new PostizError(`Channel ${id} is not in this label's Postiz organisation; nothing was done. Channels here: ${have || "none"}. Use postiz_channels.`, 404);
    }
    if (c.disabled) throw new PostizError(`Channel ${channelWords(c)} is disabled in Postiz; enable it there first. Nothing was done.`, 409);
    if (c.needsReconnect) throw new PostizError(`Channel ${channelWords(c)} must be reconnected in Postiz (Preferences of the channel) before it can post. Nothing was done.`, 409);
    out.push(c);
  }
  return out;
}

export const channelArg = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "a Postiz channel id from postiz_channels").describe("Postiz channel (integration) id from postiz_channels");
export const postIdArg = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "a Postiz post id from postiz_posts").describe("Postiz post id from postiz_posts");
export const customerArg = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "a customer id from postiz_customers").describe("Postiz customer (group) id from postiz_customers");

// ---------------------------------------------------------------------------------------------------------------
// Posts

export type PostState = "QUEUE" | "PUBLISHED" | "ERROR" | "DRAFT";

export interface PostRow {
  id: string;
  state: string;
  publishDate: string;
  channel: { id: string; platform: string; name: string };
  group?: string;
  url?: string;
  error?: string;
  text: string;
  textTruncated?: boolean;
  settings?: Obj;
}

/** Postiz stores post text as HTML; give the assistant readable text (it stays untrusted content). */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*\/\s*(p|h[1-6]|li|div)\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "- ")
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function shapePost(raw: Obj, maxText: number, withSettings = false): PostRow {
  const integ = (raw.integration ?? {}) as Obj;
  const text = htmlToText(typeof raw.content === "string" ? raw.content : "");
  const state = String(raw.state ?? "");
  return {
    id: String(raw.id ?? ""),
    state,
    publishDate: String(raw.publishDate ?? ""),
    channel: { id: String(integ.id ?? ""), platform: String(integ.providerIdentifier ?? integ.identifier ?? ""), name: String(integ.name ?? "") },
    ...(typeof raw.group === "string" ? { group: raw.group } : {}),
    ...(typeof raw.releaseURL === "string" && raw.releaseURL ? { url: raw.releaseURL } : {}),
    ...(state === "ERROR" ? { error: typeof raw.error === "string" && raw.error ? raw.error.slice(0, 1000) : "Postiz recorded no message for this failure." } : {}),
    text: text.slice(0, maxText),
    ...(text.length > maxText ? { textTruncated: true } : {}),
    ...(withSettings && raw.settings && typeof raw.settings === "object" ? { settings: raw.settings as Obj } : {}),
  };
}

export async function listPosts(api: ServiceApi, from: Date, to: Date, customer?: string): Promise<Obj[]> {
  const r = await call<{ posts?: unknown }>(api, "GET", "posts", { query: { startDate: from.toISOString(), endDate: to.toISOString(), customer } });
  return Array.isArray(r?.posts) ? (r.posts as Obj[]) : [];
}

/** The window postiz_post and the status tools search when no dates are given. */
export const DEFAULT_LOOKBACK_DAYS = 90;
export const DEFAULT_LOOKAHEAD_DAYS = 400;

/** Find one post by id. The public API lists posts by date only, so we search a window (default 90 days back, 400 ahead). */
export async function findPost(api: ServiceApi, id: string, window?: { from?: string; to?: string }): Promise<Obj> {
  const now = Date.now();
  const from = window?.from ? new Date(window.from) : new Date(now - DEFAULT_LOOKBACK_DAYS * 86_400_000);
  const to = window?.to ? new Date(window.to) : new Date(now + DEFAULT_LOOKAHEAD_DAYS * 86_400_000);
  const p = (await listPosts(api, from, to)).find((x) => String(x.id) === id);
  if (!p) throw new PostizError(`No post ${id} between ${from.toISOString().slice(0, 10)} and ${to.toISOString().slice(0, 10)} in this label's Postiz organisation. Give from/to around its date, or find it with postiz_posts.`, 404);
  return p;
}

// ---------------------------------------------------------------------------------------------------------------
// Publish time

/** An ISO-8601 time with a time zone (Z or +hh:mm), or "next_slot". */
export const whenArg = z
  .string()
  .trim()
  .refine((v) => v === "next_slot" || (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v))), 'an ISO-8601 time with a time zone (e.g. 2026-12-01T09:30:00Z or 2026-12-01T15:00:00+05:30), or "next_slot"')
  .describe('When Postiz should publish: an ISO-8601 time with a time zone (Z or +hh:mm), at least 5 minutes ahead, or "next_slot" for the first channel\'s next free posting slot in Postiz (worked out again when the owner approves)');

/** Resolve `when` to a Date at least MIN_LEAD_MS ahead. Runs in plan() and again in run(), so an approval days later re-checks. */
export async function resolveWhen(api: ServiceApi, when: string, firstChannel: string, now = Date.now()): Promise<{ at: Date; source: "given" | "next_slot" }> {
  let at: Date;
  let source: "given" | "next_slot" = "given";
  if (when === "next_slot") {
    const r = await call<{ date?: unknown }>(api, "GET", `find-slot/${encodeURIComponent(firstChannel)}`);
    if (typeof r?.date !== "string" || !Number.isFinite(Date.parse(r.date))) throw new PostizError("Postiz did not return a free slot for that channel; give an explicit time instead.", 502);
    at = new Date(r.date);
    source = "next_slot";
  } else {
    at = new Date(when);
  }
  if (at.getTime() < now + MIN_LEAD_MS) {
    throw new PostizError(
      `The publish time ${at.toISOString()} is ${at.getTime() <= now ? "in the past" : "less than 5 minutes away"}; Crossdrive never asks Postiz to publish immediately. Nothing was sent. If this was waiting on /outbox, reject it there and ask the assistant to plan it again with a new time.`,
      409,
    );
  }
  if (at.getTime() > now + MAX_AHEAD_MS) throw new PostizError(`The publish time ${at.toISOString()} is more than 400 days ahead; pick a nearer date.`, 400);
  return { at, source };
}

// ---------------------------------------------------------------------------------------------------------------
// Text to the HTML Postiz expects (docs: <p> per line, <h1>-<h3>, <strong>, <u>, <ul><li>; nothing else)

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function inline(s: string): string {
  // Escape first: everything the user wrote is text. Only our own tags are added afterwards.
  return escapeHtml(s)
    .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)([^_]*?\S)__/g, "<u>$1</u>");
}

/**
 * Plain text with a little markdown (`**bold**`, `__underline__`, `# `/`## `/`### ` headings, `- ` or `* ` list items)
 * to Postiz's HTML. Every other character is escaped, so no markup, script or attribute from the input survives.
 */
export function toPostizHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) out.push(`<ul>${list.map((l) => `<li>${l}</li>`).join("")}</ul>`);
    list = [];
  };
  for (const line of lines) {
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item) {
      list.push(inline(item[1] ?? ""));
      continue;
    }
    flush();
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) out.push(`<h${h[1]!.length}>${inline(h[2] ?? "")}</h${h[1]!.length}>`);
    else out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return out.join("");
}

// ---------------------------------------------------------------------------------------------------------------
// Channel rules and settings (GET /integration-settings/{id})

export interface ChannelRules {
  rules?: string;
  maxLength?: number;
  /** JSON schema of the platform settings, or a sentence when none are needed. */
  settings?: unknown;
  tools?: string[];
}

export async function channelRules(api: ServiceApi, id: string): Promise<ChannelRules> {
  const r = await call<{ output?: Obj } & Obj>(api, "GET", `integration-settings/${encodeURIComponent(id)}`);
  const o = (r?.output ?? r ?? {}) as Obj;
  return {
    ...(typeof o.rules === "string" ? { rules: o.rules.slice(0, 4000) } : {}),
    ...(typeof o.maxLength === "number" ? { maxLength: o.maxLength } : {}),
    ...(o.settings !== undefined ? { settings: o.settings } : {}),
    ...(Array.isArray(o.tools) ? { tools: (o.tools as Obj[]).map((t) => String(t.methodName ?? "")).filter(Boolean) } : {}),
  };
}

type Schema = { type?: unknown; properties?: Record<string, Schema>; required?: unknown; enum?: unknown; items?: Schema };

function typeOk(v: unknown, t: unknown): boolean {
  const types = Array.isArray(t) ? t : [t];
  return types.some((x) => {
    if (x === undefined) return true;
    if (x === "string") return typeof v === "string";
    if (x === "boolean") return typeof v === "boolean";
    if (x === "number") return typeof v === "number" && Number.isFinite(v);
    if (x === "integer") return Number.isInteger(v);
    if (x === "array") return Array.isArray(v);
    if (x === "object") return v !== null && typeof v === "object" && !Array.isArray(v);
    if (x === "null") return v === null;
    return true;
  });
}

/**
 * Check settings against the channel's settings schema: required keys, top-level types and enums. Returns the
 * problems in words (empty when fine). Postiz validates again on create and its messages are passed on verbatim.
 */
export function settingsProblems(schema: unknown, settings: Obj): string[] {
  if (!schema || typeof schema !== "object") return [];
  const s = schema as Schema;
  const out: string[] = [];
  const props = s.properties ?? {};
  const required = Array.isArray(s.required) ? (s.required as unknown[]).filter((k): k is string => typeof k === "string" && k !== "__type") : [];
  for (const k of required) if (settings[k] === undefined) out.push(`"${k}" is required`);
  for (const [k, v] of Object.entries(settings)) {
    if (k === "__type") continue;
    const p = props[k];
    if (!p) continue;
    if (!typeOk(v, p.type)) out.push(`"${k}" must be ${Array.isArray(p.type) ? p.type.join(" or ") : String(p.type)}`);
    else if (Array.isArray(p.enum) && !p.enum.some((e) => e === v)) out.push(`"${k}" must be one of ${p.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Media

export interface MediaRef {
  id: string;
  path: string;
}

/** Look a media id up in the organisation's library (GET /media/{id}/status). It must be ready. */
export async function mediaRef(api: ServiceApi, id: string): Promise<MediaRef> {
  const m = await call<Obj>(api, "GET", `media/${encodeURIComponent(id)}/status`);
  const status = String(m?.status ?? "ready");
  if (status === "processing") throw new PostizError(`Media ${id} is still being adjusted by Postiz; try again in a minute (postiz_media shows the library).`, 409);
  if (status === "failed") throw new PostizError(`Postiz could not adjust media ${id}${typeof m?.error === "string" ? ` (${m.error.slice(0, 300)})` : ""}; import it again.`, 409);
  if (typeof m?.path !== "string" || !m.path) throw new PostizError(`Postiz returned no file for media ${id}.`, 502);
  return { id, path: m.path };
}

export const mediaIdArg = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "a media id from postiz_media or postiz_media_import").describe("Media id from postiz_media or postiz_media_import");

// ---------------------------------------------------------------------------------------------------------------
// The create-post body. The only place a Postiz post is created: `type` can be "schedule" or "draft", never "now".

export type CreateKind = "schedule" | "draft";
const ALLOWED_KINDS: readonly string[] = ["schedule", "draft"];

export interface ChannelPost {
  channel: Channel;
  text: string;
  thread: string[];
  settings: Obj;
}

export function createBody(kind: CreateKind, at: Date, posts: ChannelPost[], media: MediaRef[], shortLink: boolean): Obj {
  return {
    type: kind,
    date: at.toISOString(),
    shortLink,
    tags: [],
    posts: posts.map((p) => ({
      integration: { id: p.channel.id },
      value: [
        { content: toPostizHtml(p.text), image: media.map((m) => ({ id: m.id, path: m.path })) },
        ...p.thread.map((t) => ({ content: toPostizHtml(t), image: [] })),
      ],
      settings: { ...p.settings, __type: p.channel.platform },
    })),
  };
}

/** POST /posts, refusing any body whose type is not schedule or draft (there is no way to publish "now"). */
export async function createPosts(api: ServiceApi, body: Obj): Promise<{ postId: string; integration: string }[]> {
  if (!ALLOWED_KINDS.includes(String(body.type))) throw new PostizError(`Refusing to create a Postiz post of type "${String(body.type)}": Crossdrive only creates drafts and scheduled posts.`, 400);
  const at = Date.parse(String(body.date));
  if (body.type === "schedule" && !(at >= Date.now() + MIN_LEAD_MS - 60_000)) throw new PostizError("Refusing to schedule a post for a time that has passed.", 400);
  const r = await call<unknown>(api, "POST", "posts", { json: body });
  const rows = Array.isArray(r) ? r : [];
  return rows.map((x) => ({ postId: String((x as Obj).postId ?? ""), integration: String((x as Obj).integration ?? "") }));
}
