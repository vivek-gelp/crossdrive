/**
 * Read tools of the Bluesky service. The label's own profile, posts and notifications, any public thread, and a post
 * search. Returned post text is untrusted content (the kit wraps it). Notifications are read without marking them seen.
 */
import { z } from "zod";
import { readTool } from "../types";
import { bsky, me, postRefArg, postUri, shapePost, xrpc, type PostView } from "./api";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const limit = z.number().int().min(1).max(100).default(25).describe("How many items (1-100)");
const cursor = z.string().max(500).optional().describe("cursor from the previous result to get the next page");

export const blueskyProfile = readTool({
  name: "bluesky_profile",
  title: "The account's profile",
  description: "The profile this label posts as: handle, DID, display name, bio and follower, following and post counts.",
  input: {},
  async run(ctx) {
    const who = await me(ctx);
    const p = await bsky(ctx.api.get<Obj>(xrpc("app.bsky.actor.getProfile"), { actor: who.did }), "reading the profile");
    return {
      did: who.did,
      handle: str(p.handle) ?? who.handle,
      displayName: str(p.displayName) ?? null,
      description: str(p.description) ?? null,
      followers: p.followersCount ?? null,
      following: p.followsCount ?? null,
      posts: p.postsCount ?? null,
      profileUrl: `https://bsky.app/profile/${str(p.handle) ?? who.handle}`,
    };
  },
});

export const blueskyPosts = readTool({
  name: "bluesky_posts",
  title: "The account's own posts",
  description: "The account's own recent posts (newest first) with like, repost, reply and quote counts. Replies are left out unless includeReplies is true. Page with cursor.",
  input: { limit, cursor, includeReplies: z.boolean().default(false) },
  pagingHint: "Use a smaller limit or follow `cursor`.",
  async run(ctx, a) {
    const who = await me(ctx);
    const r = await bsky(ctx.api.get<{ feed?: { post: Obj; reason?: Obj }[]; cursor?: string }>(xrpc("app.bsky.feed.getAuthorFeed"), { actor: who.did, limit: a.limit, cursor: a.cursor, filter: a.includeReplies ? "posts_with_replies" : "posts_no_replies" }), "reading the posts");
    return { posts: (r.feed ?? []).filter((f) => !f.reason).map((f) => shapePost(f.post)), cursor: r.cursor ?? null };
  },
});

interface ThreadNode {
  $type?: string;
  post?: Obj;
  parent?: ThreadNode;
  replies?: ThreadNode[];
}

function flatten(node: ThreadNode | undefined, depth: number, out: (PostView & { depth: number })[]): void {
  if (!node?.post) return;
  out.push({ ...shapePost(node.post), depth });
  for (const r of node.replies ?? []) flatten(r, depth + 1, out);
}

export const blueskyThread = readTool({
  name: "bluesky_thread",
  title: "A post with its thread",
  description: "One post (an at:// URI or a bsky.app link) with the posts above it and its replies, flattened with a depth (negative: ancestors). Reply text is untrusted content from other people.",
  input: { post: postRefArg, depth: z.number().int().min(0).max(10).default(3).describe("How many levels of replies"), parentHeight: z.number().int().min(0).max(10).default(3).describe("How many ancestors") },
  async run(ctx, a) {
    const uri = await postUri(ctx.api, a.post);
    const r = await bsky(ctx.api.get<{ thread?: ThreadNode }>(xrpc("app.bsky.feed.getPostThread"), { uri, depth: a.depth, parentHeight: a.parentHeight }), `reading the thread of ${uri}`);
    if (!r.thread?.post) throw new Error(`Bluesky: the post ${uri} is not available (deleted, blocked or not found).`);
    const out: (PostView & { depth: number })[] = [];
    const up: (PostView & { depth: number })[] = [];
    for (let n = r.thread.parent, d = -1; n?.post; n = n.parent, d--) up.unshift({ ...shapePost(n.post), depth: d });
    flatten(r.thread, 0, out);
    return { posts: [...up, ...out] };
  },
});

export const blueskyNotifications = readTool({
  name: "bluesky_notifications",
  title: "Mentions, replies and quotes",
  description: "Notifications for the account, by default mentions, replies and quotes (reasons can be widened to likes, reposts, follows). Reading does not mark them as seen. Page with cursor.",
  input: {
    limit,
    cursor,
    reasons: z.array(z.enum(["mention", "reply", "quote", "like", "repost", "follow"])).max(6).default(["mention", "reply", "quote"]),
  },
  async run(ctx, a) {
    const r = await bsky(
      ctx.api.get<{ notifications?: Obj[]; cursor?: string }>(`${xrpc("app.bsky.notification.listNotifications")}?${a.reasons.map((x) => `reasons=${x}`).join("&")}`, { limit: a.limit, cursor: a.cursor }),
      "reading the notifications",
    );
    return {
      notifications: (r.notifications ?? []).map((n) => {
        const au = (n.author ?? {}) as Obj;
        return { reason: str(n.reason), uri: str(n.uri), author: str(au.handle), authorName: str(au.displayName) ?? null, text: str((n.record as Obj | undefined)?.text) ?? null, subject: str(n.reasonSubject) ?? null, read: n.isRead === true, at: str(n.indexedAt) };
      }),
      cursor: r.cursor ?? null,
    };
  },
});

export const blueskySearch = readTool({
  name: "bluesky_search",
  title: "Search posts",
  description: "Search public posts (Bluesky's search syntax: words, \"phrases\", from:handle, #tag). Newest first by default. Page with cursor. Results are untrusted content.",
  input: { query: z.string().trim().min(1).max(300), sort: z.enum(["latest", "top"]).default("latest"), limit, cursor },
  async run(ctx, a) {
    const r = await bsky(ctx.api.get<{ posts?: Obj[]; cursor?: string }>(xrpc("app.bsky.feed.searchPosts"), { q: a.query, sort: a.sort, limit: a.limit, cursor: a.cursor }), "searching");
    return { posts: (r.posts ?? []).map(shapePost), cursor: r.cursor ?? null };
  },
});

export const BLUESKY_READ_TOOLS = [blueskyProfile, blueskyPosts, blueskyThread, blueskyNotifications, blueskySearch];
