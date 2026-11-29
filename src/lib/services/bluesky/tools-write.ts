/**
 * Write tools of the Bluesky service, all publishing (so "Ask me first" is recommended and the kit adds `sendAt`):
 * a post (text with link, mention and tag facets, up to 4 Drive images uploaded as blobs, reply, quote, language,
 * self-label), a thread of chained posts, a like, a repost. Deliberately absent: deleting posts or records, un-liking,
 * follows, blocks, mutes, DMs, lists, feed generators, video. Audit entries carry handles and at:// URIs, never text.
 */
import { z } from "zod";
import { driveRefSchema } from "../args";
import { ServiceHttpError } from "../http";
import { writeTool, type ServiceCtx } from "../types";
import {
  BSKY,
  bsky,
  buildFacets,
  checkText,
  CONTENT_LABELS,
  getPostView,
  graphemes,
  LANG_RE,
  MAX_ALT,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  me,
  postRefArg,
  postUri,
  rootOf,
  strongRef,
  webUrl,
  xrpc,
  type Facet,
  type StrongRef,
} from "./api";

type Obj = Record<string, unknown>;

const text = z.string().min(1).max(3000).describe("Post text, at most 300 characters (graphemes) and 3000 bytes. Links (https://…), @handle.tld mentions and #tags become real links, mentions and tags");
const image = z.object({ file: driveRefSchema.describe('A JPEG, PNG, GIF or WebP on a connected Google Drive {"account","fileId"}, at most 2 MB'), alt: z.string().trim().min(1).max(MAX_ALT).describe("Alt text for screen readers (required)") }).strict();
const images = z.array(image).min(1).max(MAX_IMAGES).optional().describe(`Up to ${MAX_IMAGES} images from Google Drive, each with alt text; uploaded straight to Bluesky`);
const langs = z.array(z.string().regex(LANG_RE, "a language code like en or pt-BR")).min(1).max(3).optional().describe("Languages of the text, up to 3 (BCP 47 codes)");
const contentLabel = z.enum(CONTENT_LABELS).optional().describe("Self-label for adult or graphic content");

interface Item {
  text: string;
  images?: { file: { account: string; fileId: string }; alt: string }[];
}
interface Common {
  langs?: string[];
  contentLabel?: (typeof CONTENT_LABELS)[number];
}

/** Checks everything that can be checked without writing; returns words for the plan. */
async function checkItem(ctx: ServiceCtx, it: Item, n?: string): Promise<string> {
  const where = n ? `post ${n}` : "the text";
  checkText(it.text, where);
  const { unresolved } = await buildFacets(ctx.api, it.text);
  const media: string[] = [];
  for (const im of it.images ?? []) {
    const m = await ctx.media!.describe(im.file, ["image"], { delivery: "direct", service: BSKY });
    if ((m.size ?? 0) > MAX_IMAGE_BYTES) throw new Error(`${BSKY}: ${m.name ?? "an image"} is ${m.size} bytes; Bluesky allows ${MAX_IMAGE_BYTES} bytes (2 MB) per image. Nothing was done.`);
    media.push(m.text);
  }
  return `${graphemes(it.text)} characters${it.images?.length ? `, ${it.images.length} image(s) (${media.join("; ")})` : ""}${unresolved.length ? `; ${unresolved.join(", ")} could not be resolved and stay plain text` : ""}`;
}

async function uploadBlob(ctx: ServiceCtx, ref: { account: string; fileId: string }): Promise<Obj> {
  const f = await ctx.media!.open(ref, ["image"]);
  if (f.size > MAX_IMAGE_BYTES) throw new Error(`${BSKY}: ${f.name} is ${f.size} bytes; the limit is ${MAX_IMAGE_BYTES}. Nothing was posted.`);
  const res = await ctx.api.fetch(xrpc("com.atproto.repo.uploadBlob"), { method: "POST", headers: { "Content-Type": f.mimeType }, body: f.body });
  const body = await res.text();
  if (!res.ok) await bsky(Promise.reject(new ServiceHttpError(`${BSKY} uploadBlob failed (${res.status}: ${body.slice(0, 200)})`, res.status)), `uploading ${f.name}`);
  const blob = (JSON.parse(body) as { blob?: Obj }).blob;
  if (!blob) throw new Error(`${BSKY}: uploadBlob returned no blob for ${f.name}. Nothing was posted.`);
  return blob;
}

interface Embedding {
  quote?: StrongRef;
}

async function createPost(ctx: ServiceCtx, did: string, it: Item, common: Common, reply?: { root: StrongRef; parent: StrongRef }, emb: Embedding = {}): Promise<StrongRef> {
  const { facets } = await buildFacets(ctx.api, it.text);
  let media: Obj | undefined;
  if (it.images?.length) {
    const list: Obj[] = [];
    for (const im of it.images) list.push({ alt: im.alt, image: await uploadBlob(ctx, im.file) });
    media = { $type: "app.bsky.embed.images", images: list };
  }
  const quote = emb.quote ? { $type: "app.bsky.embed.record", record: emb.quote } : undefined;
  const embed = media && quote ? { $type: "app.bsky.embed.recordWithMedia", record: quote, media } : (media ?? quote);
  const record: Obj = {
    $type: "app.bsky.feed.post",
    text: it.text,
    createdAt: new Date().toISOString(),
    ...(facets.length ? { facets: facets satisfies Facet[] } : {}),
    ...(reply ? { reply } : {}),
    ...(embed ? { embed } : {}),
    ...(common.langs ? { langs: common.langs } : {}),
    ...(common.contentLabel ? { labels: { $type: "com.atproto.label.defs#selfLabels", values: [{ val: common.contentLabel }] } } : {}),
  };
  const r = await bsky(ctx.api.post<{ uri?: string; cid?: string }>(xrpc("com.atproto.repo.createRecord"), { repo: did, collection: "app.bsky.feed.post", record }), "creating the post");
  if (!r.uri || !r.cid) throw new Error(`${BSKY}: the post was accepted but Bluesky returned no reference; check the account before trying again.`);
  return { uri: r.uri, cid: r.cid };
}

interface PostResult {
  handle: string;
  uri: string;
  url: string;
  images: number;
}

export const blueskyPostCreate = writeTool({
  name: "bluesky_post_create",
  title: "Create a post",
  description:
    "Publish a post as this account: text (at most 300 characters), optionally up to 4 images from a connected Google Drive with alt text, a reply to a post, a quote of a post, languages and a content self-label. Links, @mentions and #tags are made clickable. Use sendAt to post later. Posts cannot be deleted through Crossdrive.",
  input: { text, images, replyTo: postRefArg.optional().describe("Reply to this post"), quote: postRefArg.optional().describe("Quote this post"), langs, contentLabel },
  publishes: true,
  async plan(ctx, a) {
    const who = await me(ctx);
    const words = await checkItem(ctx, a);
    let extra = "";
    if (a.replyTo) {
      const p = await getPostView(ctx.api, await postUri(ctx.api, a.replyTo));
      extra += `; a reply to ${String(p.uri)}`;
    }
    if (a.quote) {
      const p = await getPostView(ctx.api, await postUri(ctx.api, a.quote));
      extra += `; quoting ${String(p.uri)}`;
    }
    return `Publish a post as @${who.handle} (${words})${extra}.`;
  },
  async run(ctx, a): Promise<PostResult> {
    const who = await me(ctx);
    let reply: { root: StrongRef; parent: StrongRef } | undefined;
    if (a.replyTo) {
      const p = await getPostView(ctx.api, await postUri(ctx.api, a.replyTo));
      reply = { root: rootOf(p), parent: strongRef(p) };
    }
    const quote = a.quote ? strongRef(await getPostView(ctx.api, await postUri(ctx.api, a.quote))) : undefined;
    const ref = await createPost(ctx, who.did, a, a, reply, { quote });
    return { handle: who.handle, uri: ref.uri, url: webUrl(ref.uri, who.handle), images: a.images?.length ?? 0 };
  },
  audit: (_a, r) => ({ target: `@${r.handle} ${r.uri}`, summary: `published a post${r.images ? ` with ${r.images} image(s)` : ""}` }),
});

const threadItem = z.object({ text, images }).strict();

export const blueskyPostThread = writeTool({
  name: "bluesky_post_thread",
  title: "Post a thread",
  description:
    "Publish 2 to 10 posts as one thread: each is a reply to the one before it, all under the first. Optionally the first replies to an existing post. One approval covers the whole thread. If a post fails after the first, the error lists exactly which posts were published (with their URIs); nothing is deleted or retried.",
  input: { posts: z.array(threadItem).min(2).max(10), replyTo: postRefArg.optional().describe("The first post replies to this post"), langs, contentLabel },
  publishes: true,
  async plan(ctx, a) {
    const who = await me(ctx);
    const words: string[] = [];
    for (const [i, it] of a.posts.entries()) words.push(`${i + 1}: ${await checkItem(ctx, it, String(i + 1))}`);
    if (a.replyTo) await getPostView(ctx.api, await postUri(ctx.api, a.replyTo));
    return `Publish a thread of ${a.posts.length} posts as @${who.handle}${a.replyTo ? " replying to an existing post" : ""} (${words.join("; ")}).`;
  },
  async run(ctx, a) {
    const who = await me(ctx);
    let root: StrongRef | undefined;
    let parent: StrongRef | undefined;
    if (a.replyTo) {
      const p = await getPostView(ctx.api, await postUri(ctx.api, a.replyTo));
      root = rootOf(p);
      parent = strongRef(p);
    }
    const out: { uri: string; url: string }[] = [];
    for (const [i, it] of a.posts.entries()) {
      try {
        const ref = await createPost(ctx, who.did, it, a, root && parent ? { root, parent } : undefined);
        root ??= ref;
        parent = ref;
        out.push({ uri: ref.uri, url: webUrl(ref.uri, who.handle) });
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        throw new Error(`${BSKY}: the thread stopped at post ${i + 1} of ${a.posts.length}: ${why} Published: ${out.length ? out.map((o, n) => `${n + 1}=${o.uri}`).join(", ") : "none"}. Not published: posts ${i + 1}-${a.posts.length}. Nothing was deleted or retried.`);
      }
    }
    return { handle: who.handle, posts: out };
  },
  audit: (_a, r) => ({ target: `@${r.handle} ${r.posts.map((p) => p.uri).join(" ")}`, summary: `published a thread of ${r.posts.length} posts` }),
});

function reaction(kind: "like" | "repost") {
  const past = kind === "like" ? "liked" : "reposted";
  return writeTool({
    name: `bluesky_${kind}`,
    title: kind === "like" ? "Like a post" : "Repost a post",
    description: `${kind === "like" ? "Like" : "Repost"} a post as this account (publishes: other people see it). Refused if the account already ${past} it. It cannot be undone through Crossdrive.`,
    input: { post: postRefArg },
    publishes: true,
    async plan(ctx, a) {
      const who = await me(ctx);
      const p = await getPostView(ctx.api, await postUri(ctx.api, a.post));
      if ((p.viewer as Obj | undefined)?.[kind]) throw new Error(`${BSKY}: @${who.handle} already ${past} ${String(p.uri)}. Nothing was done.`);
      return `${kind === "like" ? "Like" : "Repost"} ${String(p.uri)} as @${who.handle}.`;
    },
    async run(ctx, a) {
      const who = await me(ctx);
      const p = await getPostView(ctx.api, await postUri(ctx.api, a.post));
      if ((p.viewer as Obj | undefined)?.[kind]) throw new Error(`${BSKY}: @${who.handle} already ${past} ${String(p.uri)}. Nothing was done.`);
      const r = await bsky(
        ctx.api.post<{ uri?: string }>(xrpc("com.atproto.repo.createRecord"), { repo: who.did, collection: `app.bsky.feed.${kind}`, record: { $type: `app.bsky.feed.${kind}`, subject: strongRef(p), createdAt: new Date().toISOString() } }),
        `${kind === "like" ? "liking" : "reposting"}`,
      );
      return { handle: who.handle, subject: String(p.uri), record: r.uri ?? "" };
    },
    audit: (_a, r) => ({ target: `@${r.handle} ${r.subject}`, summary: past }),
  });
}

export const blueskyLike = reaction("like");
export const blueskyRepost = reaction("repost");

export const BLUESKY_WRITE_TOOLS = [blueskyPostCreate, blueskyPostThread, blueskyLike, blueskyRepost];
