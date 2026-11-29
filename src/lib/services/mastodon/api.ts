/**
 * Mastodon helpers: the instance address (the label's only API host), error mapping, the instance's limits (kept at
 * connect time, read live when missing), the character count the server applies, HTML to text, a multipart upload
 * stream, and the shapes tools return. Docs: docs.joinmastodon.org/methods.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { providerSleep } from "../../providers/env";
import { ServiceHttpError, type ServiceApi } from "../http";
import type { ServiceCtx } from "../types";

export const MASTO = "Mastodon";
/** Scopes the token needs: read (all reads), write:statuses (post, edit, boost), write:media, write:favourites. */
export const SCOPES = "read write:statuses write:media write:favourites";

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A public DNS name (no scheme, port, path or IP address; not a local or internal name). */
export function publicHost(v: string | undefined): string | undefined {
  const h = (v ?? "").trim().toLowerCase();
  if (!HOST_RE.test(h) || /\.(local|localhost|internal|lan|home|corp|test|invalid|example)$/.test(h)) return undefined;
  return h;
}

export const instanceOf = (config: Record<string, string>) => publicHost(config.instance);
export const apiBase = (config: Record<string, string>) => `https://${instanceOf(config) ?? "invalid.invalid"}`;
export const apiHosts = (config: Record<string, string>) => {
  const h = instanceOf(config);
  return h ? [h] : [];
};

/** One Mastodon call with its failures put in plain words. */
export async function masto<T>(p: Promise<T>, what: string, need?: string): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (!(e instanceof ServiceHttpError)) throw e;
    const m = e.message;
    if (e.status === 401) throw new Error(`${MASTO}: the access token was refused while ${what} (401). It was probably revoked: create a new one and Reconnect on /connect.`);
    if (e.status === 403) throw new Error(`${MASTO}: not allowed while ${what} (403)${need ? `: the token needs the ${need} scope` : ""}. ${m}`);
    if (e.status === 404) throw new Error(`${MASTO}: not found while ${what} (404): the item does not exist, is private or is not visible to this account. ${m}`);
    if (e.status === 410) throw new Error(`${MASTO}: gone while ${what} (410). ${m}`);
    if (e.status === 422) throw new Error(`${MASTO}: the server rejected the request while ${what} (422). ${m}`);
    if (e.status === 429) throw new Error(`${MASTO}: this instance's rate limit is reached while ${what} (429); it resets after a while (general: 300 requests per 5 minutes, media uploads 30 per 30 minutes). Nothing was retried.`);
    throw e;
  }
}

// ---- the instance's limits --------------------------------------------------------

export interface Limits {
  maxChars: number;
  maxMedia: number;
  urlChars: number;
  imageBytes: number;
  descChars: number;
  pollOptions: number;
  pollOptionChars: number;
  pollMinSec: number;
  pollMaxSec: number;
  mimeTypes: string[];
}

export const DEFAULT_LIMITS: Limits = { maxChars: 500, maxMedia: 4, urlChars: 23, imageBytes: 16_777_216, descChars: 1500, pollOptions: 4, pollOptionChars: 50, pollMinSec: 300, pollMaxSec: 2_629_746, mimeTypes: [] };

type Obj = Record<string, unknown>;
const n = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);

/** GET /api/v2/instance, reduced to the limits the tools enforce. */
export function parseInstance(i: Obj): Limits {
  const c = (i.configuration ?? {}) as Obj;
  const st = (c.statuses ?? {}) as Obj;
  const media = (c.media_attachments ?? {}) as Obj;
  const polls = (c.polls ?? {}) as Obj;
  const d = DEFAULT_LIMITS;
  return {
    maxChars: n(st.max_characters, d.maxChars),
    maxMedia: n(st.max_media_attachments, d.maxMedia),
    urlChars: n(st.characters_reserved_per_url, d.urlChars),
    imageBytes: n(media.image_size_limit, d.imageBytes),
    descChars: n(media.description_limit, d.descChars),
    pollOptions: n(polls.max_options, d.pollOptions),
    pollOptionChars: n(polls.max_characters_per_option, d.pollOptionChars),
    pollMinSec: n(polls.min_expiration, d.pollMinSec),
    pollMaxSec: n(polls.max_expiration, d.pollMaxSec),
    mimeTypes: Array.isArray(media.supported_mime_types) ? media.supported_mime_types.filter((x): x is string => typeof x === "string") : [],
  };
}

export const packLimits = (l: Limits) => [l.maxChars, l.maxMedia, l.urlChars, l.imageBytes, l.descChars, l.pollOptions, l.pollOptionChars, l.pollMinSec, l.pollMaxSec].join(",");

export function unpackLimits(s: string | undefined): Limits | undefined {
  const p = (s ?? "").split(",").map(Number);
  if (p.length !== 9 || p.some((x) => !Number.isFinite(x) || x <= 0)) return undefined;
  return { maxChars: p[0]!, maxMedia: p[1]!, urlChars: p[2]!, imageBytes: p[3]!, descChars: p[4]!, pollOptions: p[5]!, pollOptionChars: p[6]!, pollMinSec: p[7]!, pollMaxSec: p[8]!, mimeTypes: [] };
}

/** The instance's limits: from connect time, else read now. */
export async function limitsOf(ctx: Pick<ServiceCtx, "api" | "config">): Promise<Limits> {
  return unpackLimits(ctx.config.limits) ?? parseInstance(await masto(ctx.api.get<Obj>("api/v2/instance"), "reading the instance's limits"));
}

/** Characters as Mastodon counts them: code points, every URL as `urlChars`, @user@domain as @user; spoiler text counts too. */
export function countChars(text: string, urlChars: number, spoiler = ""): number {
  const t = text.replace(/https?:\/\/[^\s]+/g, "x".repeat(urlChars)).replace(/(^|[^\w/])@([\w.-]+)@[\w.-]+\w/g, "$1@$2");
  return [...t].length + [...spoiler].length;
}

export function checkText(text: string, spoiler: string | undefined, l: Limits): number {
  const c = countChars(text, l.urlChars, spoiler);
  if (c > l.maxChars) throw new Error(`${MASTO}: the text counts ${c} characters on this instance (links count ${l.urlChars}, the content warning counts too); the limit is ${l.maxChars}. Shorten it. Nothing was done.`);
  return c;
}

/** Mastodon's HTML content to plain text. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

export const statusIdArg = z.string().regex(/^\d{1,30}$/, "a status id (digits)").describe("Status id (from mastodon_statuses, mastodon_home or a notification)");

export interface StatusView {
  id: string;
  url: string | null;
  author: string;
  authorName?: string;
  text: string;
  spoilerText?: string;
  visibility?: string;
  createdAt?: string;
  editedAt?: string | null;
  replyTo?: string | null;
  boostOf?: StatusView | null;
  replies?: number;
  boosts?: number;
  favourites?: number;
  media?: { type: string; description: string | null }[];
  viewer?: { favourited: boolean; boosted: boolean };
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export function shapeStatus(s: Obj, depth = 0): StatusView {
  const acct = (s.account ?? {}) as Obj;
  const reblog = s.reblog as Obj | null | undefined;
  const text = htmlToText(str(s.content) ?? "");
  return {
    id: String(s.id ?? ""),
    url: str(s.url) ?? null,
    author: str(acct.acct) ?? "",
    ...(str(acct.display_name) ? { authorName: str(acct.display_name) } : {}),
    text: text.length > 3000 ? `${text.slice(0, 3000)}…` : text,
    ...(str(s.spoiler_text) ? { spoilerText: str(s.spoiler_text) } : {}),
    ...(str(s.visibility) ? { visibility: str(s.visibility) } : {}),
    ...(str(s.created_at) ? { createdAt: str(s.created_at) } : {}),
    ...(s.edited_at !== undefined ? { editedAt: (s.edited_at as string | null) ?? null } : {}),
    ...(s.in_reply_to_id !== undefined ? { replyTo: (s.in_reply_to_id as string | null) ?? null } : {}),
    ...(reblog && depth < 1 ? { boostOf: shapeStatus(reblog, depth + 1) } : {}),
    ...(typeof s.replies_count === "number" ? { replies: s.replies_count } : {}),
    ...(typeof s.reblogs_count === "number" ? { boosts: s.reblogs_count } : {}),
    ...(typeof s.favourites_count === "number" ? { favourites: s.favourites_count } : {}),
    ...(Array.isArray(s.media_attachments) && s.media_attachments.length ? { media: (s.media_attachments as Obj[]).map((m) => ({ type: String(m.type), description: str(m.description) ?? null })) } : {}),
    ...(s.favourited !== undefined || s.reblogged !== undefined ? { viewer: { favourited: s.favourited === true, boosted: s.reblogged === true } } : {}),
  };
}

export async function getStatus(api: ServiceApi, id: string): Promise<Obj> {
  return masto(api.get<Obj>(`api/v1/statuses/${id}`), `reading status ${id}`, "read:statuses");
}

/** The account's id and acct (from connect time, else verify_credentials). */
export async function me(ctx: Pick<ServiceCtx, "api" | "config">): Promise<{ id: string; acct: string }> {
  if (ctx.config.userId && ctx.config.acct) return { id: ctx.config.userId, acct: ctx.config.acct };
  const a = await masto(ctx.api.get<Obj>("api/v1/accounts/verify_credentials"), "reading the account", "read:accounts");
  return { id: String(a.id), acct: str(a.acct) ?? "" };
}

/** A key that is the same for the same label and arguments, so a retried approval cannot post twice (Mastodon keeps keys 1 hour). */
export function idempotencyKey(label: string, args: unknown): string {
  return createHash("sha256").update(JSON.stringify([label, args])).digest("hex").slice(0, 48);
}

/** multipart/form-data as a stream: text fields, then one file streamed from Drive (never held in memory). */
export function multipartStream(fields: Record<string, string>, file: { name: string; type: string; body: ReadableStream<Uint8Array> }): { body: ReadableStream<Uint8Array>; contentType: string } {
  const boundary = `----crossdrive${createHash("sha256").update(JSON.stringify([fields, file.name, Math.random()])).digest("hex").slice(0, 24)}`;
  const enc = new TextEncoder();
  const head = Object.entries(fields)
    .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)
    .join("");
  const fileHead = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name.replace(/[^\w. -]/g, "_")}"\r\nContent-Type: ${file.type}\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  const reader = file.body.getReader();
  let state: "head" | "file" | "done" = "head";
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (state === "head") {
        ctl.enqueue(enc.encode(head + fileHead));
        state = "file";
      } else if (state === "file") {
        const r = await reader.read();
        if (r.done) {
          ctl.enqueue(enc.encode(tail));
          ctl.close();
          state = "done";
        } else ctl.enqueue(r.value);
      }
    },
    cancel: () => reader.cancel(),
  });
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Wait (bounded) until an uploaded attachment has finished processing: GET /api/v1/media/:id answers 206 until it is ready. */
export async function waitMedia(api: ServiceApi, id: string, budgetMs = 30_000, stepMs = 1500): Promise<boolean> {
  for (let waited = 0; waited <= budgetMs; waited += stepMs) {
    const res = await api.fetch(`api/v1/media/${id}`);
    await res.arrayBuffer().catch(() => undefined);
    if (res.status === 200) return true;
    if (res.status !== 206) await masto(Promise.reject(new ServiceHttpError(`${MASTO} media ${id} failed (${res.status})`, res.status)), `processing media ${id}`);
    await providerSleep(stepMs);
  }
  return false;
}
