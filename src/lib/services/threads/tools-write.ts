/**
 * Write tools of the Threads service, all publishing: a post (text, or one image, one video or a carousel of 2 to 20,
 * from https URLs or Google Drive files that Threads fetches from a temporary public link), a reply inside the
 * profile's own threads, and finishing a publish that was still processing. Threads has no scheduling or drafts, so
 * the kit's sendAt and the outbox provide them. Deliberately absent: deleting posts, hiding replies, mentions search,
 * DMs, polls, GIFs. Audit entries carry the username, container and thread ids and permalinks, never the text.
 */
import { z } from "zod";
import { mediaArg, type MediaRef } from "../args";
import { writeTool, type ServiceCtx } from "../types";
import {
  checkQuota,
  checkText,
  containerStatus,
  createContainer,
  IMAGE_MAX_BYTES,
  MAX_ALT,
  me,
  publishContainer,
  quota,
  stillProcessing,
  THREADS,
  thr,
  waitFinished,
  type PublishResult,
} from "./api";

const IMAGE_POLL_MS = 3_000;
const VIDEO_POLL_MS = 10_000;

const text = z.string().max(5000).describe("Post text, at most 500 characters (an emoji counts its UTF-8 bytes), at most 5 different links");
const replyControl = z.enum(["everyone", "accounts_you_follow", "mentioned_only", "parent_post_author_only", "followers_only"]).optional().describe("Who may reply");
const topicTag = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .regex(/^[^.&]+$/, "no periods or ampersands")
  .optional()
  .describe("One topic tag, 1 to 50 characters, no periods or ampersands");
const containerId = z.string().regex(/^\d{5,30}$/, "a container id (digits)");
const publishNote = "Threads publishes at once and cannot schedule or keep drafts: on an Ask me first label the call waits on /outbox, and sendAt posts later.";


/** Describe a media argument for the plan; Drive images must be JPEG or PNG within 8 MB, video MP4 or MOV. */
async function mediaText(ctx: ServiceCtx, ref: MediaRef, kind: "image" | "video"): Promise<string> {
  const m = await ctx.media!.describe(ref, [kind]);
  if (m.source === "drive" && kind === "image") {
    if (m.mimeType !== "image/jpeg" && m.mimeType !== "image/png") throw new Error(`${THREADS}: ${m.name} is ${m.mimeType}; Threads takes JPEG or PNG images. Nothing was done.`);
    if ((m.size ?? 0) > IMAGE_MAX_BYTES) throw new Error(`${THREADS}: ${m.name} is ${m.size} bytes; Threads allows 8 MB per image. Nothing was done.`);
  }
  return m.source === "url" ? `${kind === "image" ? "an image" : "a video"} from ${m.url ? new URL(m.url).hostname : ""}` : m.text;
}

const extra = (a: { replyControl?: string; topicTag?: string; linkAttachment?: string }) => ({
  ...(a.replyControl ? { reply_control: a.replyControl } : {}),
  ...(a.topicTag ? { topic_tag: a.topicTag } : {}),
  ...(a.linkAttachment ? { link_attachment: a.linkAttachment } : {}),
});

function audit(kind: string) {
  return (_a: unknown, r: PublishResult) => ({
    target: `@${r.username} ${r.published ? `thread ${r.threadId}${r.permalink ? ` ${r.permalink}` : ""}` : r.containerId ? `container ${r.containerId}` : `child containers ${(r.childContainerIds ?? []).join(",")}`}`,
    summary: r.published ? `published ${kind}` : `created ${kind} container(s), still processing`,
  });
}

const carouselItem = z.object({ type: z.enum(["image", "video"]), url: mediaArg("Carousel item (JPEG/PNG image or MP4/MOV video)", ["image", "video"]) }).strict();

export const threadsPostCreate = writeTool({
  name: "threads_post_create",
  title: "Create a post",
  description: `Publish a post as this profile: text (at most 500 characters), or text with one image, one video, or a carousel of 2 to 20 images and videos. Media are https URLs the user gave you or files on a connected Google Drive ({"account","fileId"}; made public at a random link for 24 hours when sent): Threads downloads them, Crossdrive never fetches them. Processing can outlast one call: the result then says "still processing" and gives what to pass to threads_post_publish_finish. Counts against 250 posts per 24 hours. ${publishNote} Posts cannot be deleted through Crossdrive.`,
  input: {
    text: text.optional(),
    image: mediaArg("Image (JPEG or PNG, at most 8 MB)", ["image"]).optional(),
    video: mediaArg("Video (MP4 or MOV)", ["video"]).optional(),
    carousel: z.array(carouselItem).min(2).max(20).optional(),
    altText: z.string().trim().max(MAX_ALT).optional().describe("Alt text for a single image or video (at most 1,000 characters)"),
    linkAttachment: z.string().max(2048).regex(/^https:\/\/\S+$/, "an https URL").optional().describe("A link preview for a text-only post"),
    replyControl,
    topicTag,
  },
  publishes: true,
  async plan(ctx, a) {
    const media = [a.image, a.video, a.carousel].filter(Boolean).length;
    if (media > 1) throw new Error(`${THREADS}: give at most one of image, video or carousel. Nothing was done.`);
    if (!a.text && !media) throw new Error(`${THREADS}: give text, or media. Nothing was done.`);
    if (a.linkAttachment && media) throw new Error(`${THREADS}: a link preview is only for text-only posts. Nothing was done.`);
    const n = a.text ? checkText(a.text) : 0;
    const who = await me(ctx);
    const q = await quota(ctx);
    checkQuota(q, "posts");
    const parts: string[] = [];
    if (a.image) parts.push(await mediaText(ctx, a.image, "image"));
    if (a.video) parts.push(await mediaText(ctx, a.video, "video"));
    for (const it of a.carousel ?? []) parts.push(await mediaText(ctx, it.url, it.type));
    return {
      summary: `Publish a ${a.carousel ? `carousel of ${a.carousel.length} items` : a.image ? "image post" : a.video ? "video post" : "text post"} as @${who.username}${a.text ? ` (${n}/500 characters)` : ""}${parts.length ? `; ${parts.join("; ")}` : ""}; ${q.posts.used} of ${q.posts.total} API posts used in the last 24 hours.`,
      details: { note: publishNote },
    };
  },
  async run(ctx, a): Promise<PublishResult> {
    const who = await me(ctx);
    const base = { ...(a.text ? { text: a.text } : {}), ...extra(a) };
    if (a.carousel) {
      const children: string[] = [];
      for (const it of a.carousel) {
        const url = await ctx.media!.publicUrl(it.url, [it.type]);
        children.push(await createContainer(ctx, it.type === "image" ? { media_type: "IMAGE", image_url: url, is_carousel_item: true } : { media_type: "VIDEO", video_url: url, is_carousel_item: true }));
      }
      const interval = a.carousel.some((i) => i.type === "video") ? VIDEO_POLL_MS : IMAGE_POLL_MS;
      if (!(await waitFinished(ctx.api, children, { intervalMs: interval }))) return stillProcessing(who.username, "", children);
      const parent = await createContainer(ctx, { media_type: "CAROUSEL", children: children.join(","), ...base });
      if (!(await waitFinished(ctx.api, [parent], { intervalMs: IMAGE_POLL_MS, budgetMs: 30_000 }))) return stillProcessing(who.username, parent);
      return publishContainer(ctx, who.username, parent);
    }
    let body: Record<string, unknown>;
    if (a.image) body = { media_type: "IMAGE", image_url: await ctx.media!.publicUrl(a.image, ["image"]), ...(a.altText ? { alt_text: a.altText } : {}), ...base };
    else if (a.video) body = { media_type: "VIDEO", video_url: await ctx.media!.publicUrl(a.video, ["video"]), ...(a.altText ? { alt_text: a.altText } : {}), ...base };
    else body = { media_type: "TEXT", ...base };
    const id = await createContainer(ctx, body);
    if (!(await waitFinished(ctx.api, [id], { intervalMs: a.video ? VIDEO_POLL_MS : IMAGE_POLL_MS }))) return stillProcessing(who.username, id);
    return publishContainer(ctx, who.username, id);
  },
  audit: audit("a post"),
});

/** A reply may go to this profile's own threads, or to a reply inside one of them. Returns the words for the plan. */
async function replyTarget(ctx: ServiceCtx, id: string): Promise<string> {
  const who = await me(ctx);
  const t = await thr<{ id?: string; username?: string; is_reply?: boolean; root_post?: { id?: string } }>(ctx.api, id, { query: { fields: "id,username,is_reply,root_post" }, need: "threads_basic", what: `post ${id}` });
  if (t.username === who.username) return `its own ${t.is_reply ? "reply" : "thread"} ${id}`;
  const root = t.root_post?.id;
  if (t.is_reply && root) {
    const r = await thr<{ username?: string }>(ctx.api, root, { query: { fields: "id,username" }, need: "threads_basic", what: `thread ${root}` });
    if (r.username === who.username) return `a reply by @${t.username ?? "someone"} (${id}) in its own thread ${root}`;
  }
  throw new Error(`${THREADS}: post ${id} is not in a thread owned by @${who.username}; this label only replies inside its own threads. Nothing was done.`);
}

export const threadsReplyCreate = writeTool({
  name: "threads_reply_create",
  title: "Reply in one of the profile's threads",
  description: `Reply with text to one of this profile's own threads, or to a reply inside one of them. Replies elsewhere are refused (Meta allows them only with extra permissions Crossdrive does not use). Counts against 1,000 replies per 24 hours. ${publishNote}`,
  input: { replyToId: containerId.describe("Id of the thread or reply to answer (from threads_posts or threads_thread)"), text: text.min(1), replyControl },
  publishes: true,
  async plan(ctx, a) {
    const n = checkText(a.text);
    const who = await me(ctx);
    const q = await quota(ctx);
    checkQuota(q, "replies");
    const target = await replyTarget(ctx, a.replyToId);
    return { summary: `Reply as @${who.username} (${n}/500 characters) to ${target}; ${q.replies.used} of ${q.replies.total} replies used in the last 24 hours.`, details: { note: publishNote } };
  },
  async run(ctx, a): Promise<PublishResult> {
    const who = await me(ctx);
    await replyTarget(ctx, a.replyToId);
    const id = await createContainer(ctx, { media_type: "TEXT", text: a.text, reply_to_id: a.replyToId, ...extra(a) });
    if (!(await waitFinished(ctx.api, [id], { intervalMs: IMAGE_POLL_MS }))) return stillProcessing(who.username, id);
    return publishContainer(ctx, who.username, id);
  },
  audit: audit("a reply"),
});

export const threadsPostPublishFinish = writeTool({
  name: "threads_post_publish_finish",
  title: "Finish a publish that was still processing",
  description:
    "Publish a container that an earlier threads_post_create left still processing. Pass containerId, or for a carousel whose items were still processing, childContainerIds plus the same text, replyControl and topicTag. Refused while Meta is still processing; containers expire after 24 hours.",
  input: { containerId: containerId.optional(), childContainerIds: z.array(containerId).min(2).max(20).optional(), text: text.optional(), replyControl, topicTag },
  publishes: true,
  async plan(ctx, a) {
    if (!!a.containerId === !!a.childContainerIds) throw new Error(`${THREADS}: give either containerId or childContainerIds. Nothing was done.`);
    if (a.containerId && (a.text || a.replyControl || a.topicTag)) throw new Error(`${THREADS}: text, replyControl and topicTag were set when the container was created; leave them out with containerId. Nothing was done.`);
    if (a.text) checkText(a.text);
    const who = await me(ctx);
    const q = await quota(ctx);
    checkQuota(q, "posts");
    for (const id of a.containerId ? [a.containerId] : a.childContainerIds!) {
      const s = await containerStatus(ctx.api, id);
      if (s.status !== "FINISHED") throw new Error(`${THREADS}: container ${id} is ${s.status}${s.detail ? ` (${s.detail})` : ""}, not ready to publish.${s.status === "IN_PROGRESS" ? " Try again in a minute." : ""} Nothing was done.`);
    }
    return `Publish ${a.containerId ? `container ${a.containerId}` : `a carousel of ${a.childContainerIds!.length} processed items`} as @${who.username}; ${q.posts.used} of ${q.posts.total} API posts used in the last 24 hours.`;
  },
  async run(ctx, a) {
    const who = await me(ctx);
    let id = a.containerId;
    if (!id) {
      id = await createContainer(ctx, { media_type: "CAROUSEL", children: a.childContainerIds!.join(","), ...(a.text ? { text: a.text } : {}), ...extra(a) });
      if (!(await waitFinished(ctx.api, [id], { intervalMs: IMAGE_POLL_MS, budgetMs: 30_000 }))) return stillProcessing(who.username, id);
    }
    return publishContainer(ctx, who.username, id);
  },
  audit: audit("a post"),
});

export const THREADS_WRITE_TOOLS = [threadsPostCreate, threadsReplyCreate, threadsPostPublishFinish];
