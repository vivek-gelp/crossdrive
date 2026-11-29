/**
 * Threads (Meta) helpers: hosts, token steps (short-lived to 60-day, refresh by GET), the 500-character count, the
 * profile's publishing quotas, containers (create, wait, publish) and the shapes tools return. Calls use the shared
 * Meta Graph client (../facebook/graph.ts), which turns Meta's error bodies into plain sentences.
 * Docs: developers.facebook.com/documentation/threads (hosts graph.threads.com and graph.threads.net, version v1.0).
 */
import { providerSleep } from "../../providers/env";
import { graph, nextCursor, type Obj, type Paged } from "../facebook/graph";
import type { ServiceApi } from "../http";
import type { OAuthCall, OAuthTokenSet, ServiceCtx } from "../types";

export const THREADS = "Threads";
export const THREADS_HOST = "graph.threads.com";
/** The same API on its older domain; both are accepted for redirects and calls. */
export const THREADS_HOST_NET = "graph.threads.net";
export const THREADS_VERSION = "v1.0";
export const THREADS_BASE = `https://${THREADS_HOST}/${THREADS_VERSION}`;
export const THREADS_AUTHORIZE = "https://threads.com/oauth/authorize";
export const THREADS_TOKEN = `https://${THREADS_HOST}/oauth/access_token`;
export const THREADS_SCOPES = ["threads_basic", "threads_content_publish", "threads_manage_replies", "threads_read_replies"];
export const MAX_TEXT = 500;
export const MAX_LINKS = 5;
export const MAX_ALT = 1000;
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
/** Refresh once a token is a week old (Meta allows it from 24 hours): one refresh per week keeps the 60 days rolling without a refresh on every cold start. */
export const REFRESH_AFTER_MS = 7 * 86_400_000;

export const thr = <T = Obj>(api: ServiceApi, path: string, o: Parameters<typeof graph>[3] = {}) => graph<T>(api, THREADS, path, o);

// ---- token steps -------------------------------------------------------------------

/** Short-lived token to the 60-day token (GET /access_token?grant_type=th_exchange_token). */
export async function exchangeForLongLived(t: OAuthTokenSet, call: OAuthCall): Promise<OAuthTokenSet> {
  const r = await call.get(`https://${THREADS_HOST}/access_token`, { grant_type: "th_exchange_token", client_secret: call.clientSecret, access_token: t.access_token });
  if (typeof r.access_token !== "string") throw new Error(`${THREADS} returned no long-lived token`);
  return { ...t, access_token: r.access_token, expires_in: typeof r.expires_in === "number" ? r.expires_in : 5_184_000 };
}

/** A long-lived token to a fresh 60-day one (GET /refresh_access_token); Meta needs it at least 24 hours old and unexpired. */
export async function refreshLongLived(accessToken: string, call: OAuthCall): Promise<OAuthTokenSet> {
  const r = await call.get(`https://${THREADS_HOST}/refresh_access_token`, { grant_type: "th_refresh_token", access_token: accessToken });
  if (typeof r.access_token !== "string") throw new Error(`${THREADS} returned no refreshed token`);
  return { access_token: r.access_token, expires_in: typeof r.expires_in === "number" ? r.expires_in : 5_184_000 };
}

// ---- text --------------------------------------------------------------------------

const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Emoji_Presentation}|⃣/u;

/** Length as Threads counts it: a character is 1, an emoji counts its UTF-8 bytes. */
export function threadsLength(text: string): number {
  let n = 0;
  for (const { segment } of segmenter.segment(text)) n += EMOJI_RE.test(segment) ? new TextEncoder().encode(segment).length : [...segment].length;
  return n;
}

export function checkText(text: string | undefined, what = "the text"): number {
  const n = threadsLength(text ?? "");
  if (n > MAX_TEXT) throw new Error(`${THREADS}: ${what} counts ${n} characters (an emoji counts its UTF-8 bytes); Threads allows ${MAX_TEXT}. Shorten it. Nothing was done.`);
  const links = new Set((text ?? "").match(/https?:\/\/[^\s]+/g) ?? []);
  if (links.size > MAX_LINKS) throw new Error(`${THREADS}: ${what} has ${links.size} different links; Threads allows ${MAX_LINKS}. Nothing was done.`);
  return n;
}

// ---- the profile and its quotas ------------------------------------------------------

export const uid = (ctx: Pick<ServiceCtx, "config">) => ctx.config.userId || "me";

export async function me(ctx: Pick<ServiceCtx, "api" | "config">): Promise<{ id: string; username: string }> {
  if (ctx.config.userId && ctx.config.username) return { id: ctx.config.userId, username: ctx.config.username };
  const p = await thr<{ id?: string; username?: string }>(ctx.api, "me", { query: { fields: "id,username" }, need: "threads_basic", what: "the profile" });
  return { id: String(p.id ?? ""), username: p.username ?? "" };
}

export interface Quota {
  posts: { used: number; total: number };
  replies: { used: number; total: number };
}

export async function quota(ctx: Pick<ServiceCtx, "api" | "config">): Promise<Quota> {
  const q = await thr<{ data?: { quota_usage?: number; config?: { quota_total?: number }; reply_quota_usage?: number; reply_config?: { quota_total?: number } }[] }>(ctx.api, `${uid(ctx)}/threads_publishing_limit`, {
    query: { fields: "quota_usage,config,reply_quota_usage,reply_config" },
    need: "threads_basic",
    what: "the publishing limit",
  });
  const d = q.data?.[0] ?? {};
  return { posts: { used: d.quota_usage ?? 0, total: d.config?.quota_total ?? 250 }, replies: { used: d.reply_quota_usage ?? 0, total: d.reply_config?.quota_total ?? 1000 } };
}

export function checkQuota(q: Quota, kind: "posts" | "replies"): void {
  if (q[kind].used >= q[kind].total) throw new Error(`${THREADS}: this profile has used its ${kind === "posts" ? "publishing" : "reply"} limit (${q[kind].used} of ${q[kind].total} in the last 24 hours, counted by Meta). Try again later. Nothing was done.`);
}

// ---- containers --------------------------------------------------------------------

export type ContainerStatus = "EXPIRED" | "ERROR" | "FINISHED" | "IN_PROGRESS" | "PUBLISHED";

export async function containerStatus(api: ServiceApi, id: string): Promise<{ status: ContainerStatus; detail: string | null }> {
  const r = await thr<{ status?: ContainerStatus; error_message?: string }>(api, id, { query: { fields: "id,status,error_message" }, need: "threads_content_publish", what: `container ${id}` });
  return { status: r.status ?? "IN_PROGRESS", detail: r.error_message ?? null };
}

export async function createContainer(ctx: Pick<ServiceCtx, "api" | "config">, body: Obj): Promise<string> {
  const r = await thr<{ id?: string }>(ctx.api, `${uid(ctx)}/threads`, { method: "POST", body, need: "threads_content_publish", what: "creating the container" });
  if (!r.id) throw new Error(`${THREADS}: Meta returned no container id. Nothing was published.`);
  return r.id;
}

/** The longest a publishing tool waits for Meta to process media (the route stops a slice at 240 s). */
export const MAX_WAIT_MS = 90_000;

/** Wait until every container is FINISHED, or the budget is spent (false). Throws on ERROR, EXPIRED or PUBLISHED. */
export async function waitFinished(api: ServiceApi, ids: string[], opts: { intervalMs: number; budgetMs?: number }): Promise<boolean> {
  const budget = opts.budgetMs ?? MAX_WAIT_MS;
  const pending = new Set(ids);
  for (let waited = 0; ; waited += opts.intervalMs) {
    for (const id of [...pending]) {
      const s = await containerStatus(api, id);
      if (s.status === "FINISHED") pending.delete(id);
      else if (s.status === "ERROR" || s.status === "EXPIRED") throw new Error(`${THREADS}: Meta could not process container ${id} (${s.status}${s.detail ? `: ${s.detail}` : ""}). Check that the media URL is public, https and in a supported format. Nothing was published.`);
      else if (s.status === "PUBLISHED") throw new Error(`${THREADS}: container ${id} is already published. Nothing was done.`);
    }
    if (!pending.size) return true;
    if (waited + opts.intervalMs > budget) return false;
    await providerSleep(opts.intervalMs);
  }
}

export interface PublishResult {
  username: string;
  published: boolean;
  threadId: string | null;
  permalink: string | null;
  containerId: string | null;
  childContainerIds?: string[];
  note: string;
}

export async function publishContainer(ctx: Pick<ServiceCtx, "api" | "config">, username: string, containerId: string): Promise<PublishResult> {
  const r = await thr<{ id?: string }>(ctx.api, `${uid(ctx)}/threads_publish`, { method: "POST", body: { creation_id: containerId }, need: "threads_content_publish", what: "publishing" });
  if (!r.id) throw new Error(`${THREADS}: Meta accepted the publish but returned no id; check the profile before trying again.`);
  const m = await thr<{ permalink?: string }>(ctx.api, r.id, { query: { fields: "id,permalink" } }).catch(() => undefined);
  return { username, published: true, threadId: r.id, permalink: m?.permalink ?? null, containerId, note: "Published." };
}

export function stillProcessing(username: string, containerId: string, children?: string[]): PublishResult {
  return {
    username,
    published: false,
    threadId: null,
    permalink: null,
    containerId: children ? null : containerId,
    ...(children ? { childContainerIds: children } : {}),
    note: `Still processing; call threads_post_publish_finish with ${children ? `childContainerIds ${JSON.stringify(children)} and the same text` : `containerId ${containerId}`} in a minute or two (Meta keeps containers for 24 hours). Nothing is visible yet.`,
  };
}

// ---- shapes ------------------------------------------------------------------------

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export const THREAD_FIELDS = "id,media_type,media_product_type,text,permalink,timestamp,username,is_quote_post,has_replies,reply_audience";
export const REPLY_FIELDS = "id,text,username,permalink,timestamp,media_type,has_replies,is_reply,root_post,replied_to";

export function shapeThread(t: Obj): Obj {
  const text = str(t.text);
  return { ...t, ...(text && text.length > 3000 ? { text: `${text.slice(0, 3000)}…` } : {}) };
}

export { nextCursor, type Paged };
