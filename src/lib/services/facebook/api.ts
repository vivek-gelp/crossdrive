/**
 * Facebook Pages helpers. One label is bound to one Page: the Page id from the connect form, or, when the form left
 * it empty, the one Page the token can see (checked on every call, so a token that later sees a second Page is
 * refused until the owner enters the id). Page-scoped calls (feed, comments, insights, publishing) need a Page access
 * token: pageAccess() asks Meta for it with the pasted token (`GET /{page-id}?fields=access_token`, which works for a
 * System User or user token with the Page assigned) and falls back to the pasted token when it already is a Page
 * token. The derived token is only ever put in the Authorization header; it is never returned, logged or audited.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";
import type { ServiceCtx } from "../types";
import { COMPOSITE_ID, graph, GraphError, type Obj, type Paged } from "./graph";

export const FB = "Facebook Pages";

export const postIdArg = z.string().trim().regex(COMPOSITE_ID, "a Page post id like 1234567890_9876543210").describe("Post id as the facebook_posts tool returns it (<pageId>_<postId>)");
export const commentIdArg = z.string().trim().regex(COMPOSITE_ID, "a comment id like 9876543210_1122334455").describe("Comment id as facebook_comments returns it");

export interface BoundPage {
  id: string;
  name: string | null;
}

/** The Page this label is bound to. */
export async function boundPage(api: ServiceApi, config: Record<string, string>): Promise<BoundPage> {
  if (config.pageId) return { id: config.pageId, name: null };
  let pages: { id: string; name?: string }[];
  try {
    pages = (await graph<Paged<{ id: string; name?: string }>>(api, FB, "me/accounts", { query: { fields: "id,name", limit: 5 }, need: "pages_show_list", what: "the list of Pages this token can manage" })).data ?? [];
  } catch (e) {
    // A Page access token is the Page itself: it has no accounts edge (code 100), and /me is the Page.
    if (!(e instanceof GraphError && e.code === 100)) throw e;
    const me = await graph<{ id: string; name?: string }>(api, FB, "me", { query: { fields: "id,name" } });
    return { id: me.id, name: me.name ?? null };
  }
  if (pages.length === 1) return { id: pages[0]!.id, name: pages[0]!.name ?? null };
  if (pages.length === 0) throw new Error(`${FB}: this token cannot see any Page. Assign the Page to the System User (Business settings, System users, Assign assets) with pages_show_list, then reconnect.`);
  throw new Error(`${FB}: this token can see ${pages.length >= 5 ? "several" : pages.length} Pages, so the label is not bound to one. Reconnect the label on /connect and enter the Page id. Nothing was done.`);
}

export interface PageAccess extends BoundPage {
  /** Page access token for Page-scoped calls; undefined = use the pasted token as is. */
  token?: string;
}

/** The bound Page and a Page access token for it. */
export async function pageAccess(ctx: Pick<ServiceCtx, "api" | "config">): Promise<PageAccess> {
  const page = await boundPage(ctx.api, ctx.config);
  const p = await graph<{ id: string; name?: string; access_token?: string }>(ctx.api, FB, page.id, { query: { fields: "id,name,access_token" }, need: "pages_show_list", what: `Page ${page.id}` });
  if (String(p.id) !== page.id) throw new Error(`${FB}: Meta answered for a different object than Page ${page.id}. Nothing was done.`);
  return { id: page.id, name: p.name ?? page.name, ...(typeof p.access_token === "string" && p.access_token ? { token: p.access_token } : {}) };
}

/** "Acme Cafe (Page 1234)" */
export function pageLabel(p: BoundPage): string {
  return p.name ? `${p.name} (Page ${p.id})` : `Page ${p.id}`;
}

/** Refuse a post id that is not one of the bound Page's posts. */
export function assertOwnPost(page: BoundPage, postId: string): void {
  if (!postId.startsWith(`${page.id}_`)) throw new Error(`${FB}: post ${postId} is not a post of ${pageLabel(page)}, the only Page this label may act on. Nothing was done.`);
}

/**
 * Refuse a comment that is not on the given post of the bound Page. Meta's comment ids are `<post object id>_<comment
 * id>` (replies too), where the post object id is the part of the post id after the Page id.
 */
export function assertOwnComment(page: BoundPage, postId: string, commentId: string): void {
  assertOwnPost(page, postId);
  const postObject = postId.slice(page.id.length + 1);
  if (!commentId.startsWith(`${postObject}_`)) throw new Error(`${FB}: comment ${commentId} is not a comment on post ${postId}. Nothing was done.`);
}

export const POST_FIELDS = "id,message,created_time,permalink_url,status_type,shares,reactions.limit(0).summary(total_count),comments.limit(0).summary(total_count)";

export const SCHEDULE_MIN_MS = 10 * 60_000;
export const SCHEDULE_MAX_MS = 30 * 86400_000;

/** A schedule time Meta accepts: 10 minutes to 30 days from now. Returns unix seconds. */
export function scheduleTime(iso: string, now = Date.now()): number {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new Error(`"${iso}" is not a date and time (ISO 8601, e.g. 2026-12-01T09:00:00+05:30).`);
  if (t - now < SCHEDULE_MIN_MS) throw new Error(`${FB}: the schedule time must be at least 10 minutes from now (Meta's rule); ${new Date(t).toISOString()} is too soon. Nothing was done.`);
  if (t - now > SCHEDULE_MAX_MS) throw new Error(`${FB}: the schedule time may be at most 30 days ahead (Meta's rule). Nothing was done.`);
  return Math.floor(t / 1000);
}

export const scheduleArg = z
  .string()
  .trim()
  .max(40)
  .describe("Publish later at this time (ISO 8601 with offset, 10 minutes to 30 days ahead). The post is created as a scheduled, unpublished post: it shows in Meta Business Suite's Planner, where it can be cancelled or changed");

export interface FbPost {
  id: string;
  message?: string;
  created_time?: string;
  updated_time?: string;
  permalink_url?: string;
  status_type?: string;
  is_published?: boolean;
  scheduled_publish_time?: number;
  shares?: { count?: number };
  reactions?: unknown;
  comments?: unknown;
}

export function unixToIso(v: unknown): string | null {
  return typeof v === "number" ? new Date(v * 1000).toISOString() : typeof v === "string" && v ? v : null;
}

export type { Obj };
