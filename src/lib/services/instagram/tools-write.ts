/**
 * Write tools of the Instagram service: publish a photo, a carousel or a reel from https media URLs (Meta downloads
 * them; Crossdrive never fetches them), finish a publish that was still processing, reply to a comment, hide or
 * unhide a comment. Instagram has no text-only posts, no scheduling and no drafts through the API, so on "Ask me
 * first" the outbox is the draft. Deliberately absent: deleting media or comments, DMs, stories publishing, shopping
 * tags, ads. Audit entries carry the account, container, media and comment ids and permalinks, never captions or text.
 */
import { z } from "zod";
import { mediaArg, type MediaRef } from "../args";
import { graph } from "../facebook/graph";
import { writeTool, type ServiceCtx } from "../types";
import {
  captionArg,
  checkCaption,
  checkQuota,
  commentIdArg,
  containerIdArg,
  containerStatus,
  createContainer,
  IG,
  igAccount,
  igLabel,
  jpegWarning,
  ownComment,
  publishContainer,
  stillProcessing,
  waitFinished,
  type PublishResult,
} from "./api";

const IMAGE_POLL_MS = 3_000;
const VIDEO_POLL_MS = 10_000;

const publishNote = "Instagram cannot schedule or keep drafts through the API: on an Ask me first label the call waits on /outbox, and approving it publishes at once.";

/** Describe a media argument for the plan; Drive images must be JPEG (Instagram refuses other formats). */
async function mediaText(ctx: ServiceCtx, ref: MediaRef, kind: "image" | "video"): Promise<string> {
  const m = await ctx.media!.describe(ref, [kind]);
  if (m.source === "drive" && kind === "image" && m.mimeType !== "image/jpeg") throw new Error(`${IG}: ${m.name} is ${m.mimeType}; Instagram publishes JPEG images only. Nothing was done.`);
  return m.source === "url" ? `${kind === "image" ? "a photo" : "a video"} from ${m.url ? new URL(m.url).hostname : ""}` : m.text;
}

const urls = (refs: (MediaRef | undefined)[]) => refs.filter((r): r is string => typeof r === "string");

async function publishPlan(ctx: ServiceCtx, what: string, caption: string | undefined, imageUrls: string[]) {
  checkCaption(caption);
  const acct = await igAccount(ctx.api, ctx.config);
  const q = await checkQuota(ctx.api, acct.id);
  const warning = jpegWarning(imageUrls);
  return {
    summary: `Publish ${what} on ${igLabel(acct)}${caption ? ` with a caption (${caption.length} characters)` : ""}; ${q.used} of ${q.total} API posts used in the last 24 hours.`,
    details: { note: publishNote, ...(warning ? { warning } : {}) },
  };
}

function publishAudit(kind: string) {
  return (_a: unknown, r: PublishResult) => ({
    target: `${r.account} ${r.published ? `media ${r.mediaId}${r.permalink ? ` ${r.permalink}` : ""}` : r.containerId ? `container ${r.containerId}` : `child containers ${(r.childContainerIds ?? []).join(",")}`}`,
    summary: r.published ? `published ${kind}` : `created ${kind} container(s), still processing`,
  });
}

export const instagramPhotoPublish = writeTool({
  name: "instagram_photo_publish",
  title: "Publish a photo",
  description: `Publish one photo with an optional caption. imageUrl is a public https JPEG URL the user gave you (Meta downloads it; Crossdrive never fetches it) or a JPEG on a connected Google Drive ({"account", "fileId"}; made public at a random link for 24 hours when sent). ${publishNote} Media cannot be deleted through Crossdrive.`,
  input: { imageUrl: mediaArg("Photo (JPEG only)", ["image"]), caption: captionArg },
  publishes: true,
  async plan(ctx, a) {
    return publishPlan(ctx, await mediaText(ctx, a.imageUrl, "image"), a.caption, urls([a.imageUrl]));
  },
  async run(ctx, a) {
    const acct = await igAccount(ctx.api, ctx.config);
    const imageUrl = await ctx.media!.publicUrl(a.imageUrl, ["image"]);
    const id = await createContainer(ctx.api, acct.id, { image_url: imageUrl, ...(a.caption ? { caption: a.caption } : {}) });
    if (!(await waitFinished(ctx.api, [id], { intervalMs: IMAGE_POLL_MS }))) return stillProcessing(acct, id);
    return publishContainer(ctx.api, acct, id);
  },
  audit: publishAudit("a photo"),
});

const carouselItem = z.object({ type: z.enum(["image", "video"]), url: mediaArg("Carousel item (JPEG image or MP4/MOV video)", ["image", "video"]) });

export const instagramCarouselPublish = writeTool({
  name: "instagram_carousel_publish",
  title: "Publish a carousel",
  description: `Publish a carousel of 2 to 20 images and/or videos with one caption (it counts as one post against the publishing limit). Each url must be a public https URL the user gave you; Meta downloads them, Crossdrive never fetches them. Videos can take minutes to process: if they are not ready in time, the result says so and names the follow-up call. ${publishNote}`,
  input: { items: z.array(carouselItem).min(2).max(20), caption: captionArg },
  publishes: true,
  async plan(ctx, a) {
    const images = a.items.filter((i) => i.type === "image").map((i) => i.url);
    const fromDrive: string[] = [];
    for (const it of a.items) if (typeof it.url !== "string") fromDrive.push(await mediaText(ctx, it.url, it.type));
    return publishPlan(ctx, `a carousel of ${a.items.length} items (${images.length} images, ${a.items.length - images.length} videos)${fromDrive.length ? `; ${fromDrive.join("; ")}` : ""}`, a.caption, urls(images));
  },
  async run(ctx, a) {
    const acct = await igAccount(ctx.api, ctx.config);
    const children: string[] = [];
    for (const it of a.items) {
      const url = await ctx.media!.publicUrl(it.url, [it.type]);
      children.push(await createContainer(ctx.api, acct.id, it.type === "image" ? { image_url: url, is_carousel_item: true } : { media_type: "VIDEO", video_url: url, is_carousel_item: true }));
    }
    const hasVideo = a.items.some((i) => i.type === "video");
    if (!(await waitFinished(ctx.api, children, { intervalMs: hasVideo ? VIDEO_POLL_MS : IMAGE_POLL_MS }))) {
      return {
        account: igLabel(acct),
        published: false,
        mediaId: null,
        permalink: null,
        containerId: null,
        childContainerIds: children,
        note: `Still processing; call instagram_media_publish_finish with childContainerIds ${JSON.stringify(children)} and the same caption in a minute or two (Meta keeps containers for 24 hours). Nothing is visible yet.`,
      } satisfies PublishResult;
    }
    const parent = await createContainer(ctx.api, acct.id, { media_type: "CAROUSEL", children: children.join(","), ...(a.caption ? { caption: a.caption } : {}) });
    if (!(await waitFinished(ctx.api, [parent], { intervalMs: IMAGE_POLL_MS, budgetMs: 30_000 }))) return stillProcessing(acct, parent);
    return publishContainer(ctx.api, acct, parent);
  },
  audit: publishAudit("a carousel"),
});

export const instagramReelPublish = writeTool({
  name: "instagram_reel_publish",
  title: "Publish a reel",
  description: `Publish a reel (video) with an optional caption and cover image. videoUrl (and coverUrl) are public https URLs the user gave you (Meta downloads them, Crossdrive never fetches them) or files on a connected Google Drive ({"account", "fileId"}; made public at a random link for 24 hours when sent). Processing often takes longer than one call may wait: the result then says "still processing" and gives the container id for instagram_media_publish_finish. ${publishNote}`,
  input: {
    videoUrl: mediaArg("Reel video (MP4 or MOV)", ["video"]),
    caption: captionArg,
    coverUrl: mediaArg("Cover image (JPEG)", ["image"]).optional(),
    shareToFeed: z.boolean().default(true).describe("Also show the reel in the main feed grid"),
  },
  publishes: true,
  async plan(ctx, a) {
    const video = typeof a.videoUrl === "string" ? `a reel from ${new URL(a.videoUrl).hostname}` : `a reel: ${await mediaText(ctx, a.videoUrl, "video")}`;
    const cover = a.coverUrl && typeof a.coverUrl !== "string" ? `; cover ${await mediaText(ctx, a.coverUrl, "image")}` : "";
    return publishPlan(ctx, `${video}${a.shareToFeed ? "" : " (not shared to the feed)"}${cover}`, a.caption, urls([a.coverUrl]));
  },
  async run(ctx, a) {
    const acct = await igAccount(ctx.api, ctx.config);
    const videoUrl = await ctx.media!.publicUrl(a.videoUrl, ["video"]);
    const coverUrl = a.coverUrl ? await ctx.media!.publicUrl(a.coverUrl, ["image"]) : undefined;
    const id = await createContainer(ctx.api, acct.id, { media_type: "REELS", video_url: videoUrl, share_to_feed: a.shareToFeed, ...(a.caption ? { caption: a.caption } : {}), ...(coverUrl ? { cover_url: coverUrl } : {}) });
    if (!(await waitFinished(ctx.api, [id], { intervalMs: VIDEO_POLL_MS }))) return stillProcessing(acct, id);
    return publishContainer(ctx.api, acct, id);
  },
  audit: publishAudit("a reel"),
});

export const instagramMediaPublishFinish = writeTool({
  name: "instagram_media_publish_finish",
  title: "Finish a publish that was still processing",
  description:
    "Publish a container that an earlier instagram_photo_publish, instagram_reel_publish or instagram_carousel_publish left still processing. Pass containerId, or for a carousel whose items were still processing, childContainerIds plus the caption. Refused while Meta is still processing; containers expire after 24 hours.",
  input: {
    containerId: containerIdArg.optional().describe("Container id from the earlier result"),
    childContainerIds: z.array(containerIdArg).min(2).max(20).optional().describe("Carousel item container ids from the earlier result"),
    caption: captionArg.describe("Carousel caption (only with childContainerIds)"),
  },
  publishes: true,
  async plan(ctx, a) {
    if (!!a.containerId === !!a.childContainerIds) throw new Error(`${IG}: give either containerId or childContainerIds. Nothing was done.`);
    if (a.containerId && a.caption) throw new Error(`${IG}: the caption was set when the container was created; leave caption out with containerId. Nothing was done.`);
    checkCaption(a.caption);
    const acct = await igAccount(ctx.api, ctx.config);
    const q = await checkQuota(ctx.api, acct.id);
    for (const id of a.containerId ? [a.containerId] : a.childContainerIds!) {
      const s = await containerStatus(ctx.api, id);
      if (s.status !== "FINISHED") throw new Error(`${IG}: container ${id} is ${s.status}${s.detail ? ` (${s.detail})` : ""}, not ready to publish.${s.status === "IN_PROGRESS" ? " Try again in a minute." : ""} Nothing was done.`);
    }
    return `Publish ${a.containerId ? `container ${a.containerId}` : `a carousel of ${a.childContainerIds!.length} processed items`} on ${igLabel(acct)}; ${q.used} of ${q.total} API posts used in the last 24 hours.`;
  },
  async run(ctx, a) {
    const acct = await igAccount(ctx.api, ctx.config);
    let id = a.containerId;
    if (!id) {
      id = await createContainer(ctx.api, acct.id, { media_type: "CAROUSEL", children: a.childContainerIds!.join(","), ...(a.caption ? { caption: a.caption } : {}) });
      if (!(await waitFinished(ctx.api, [id], { intervalMs: IMAGE_POLL_MS, budgetMs: 30_000 }))) return stillProcessing(acct, id);
    }
    return publishContainer(ctx.api, acct, id);
  },
  audit: publishAudit("media"),
});

const MAX_REPLY = 2200;

export const instagramCommentReply = writeTool({
  name: "instagram_comment_reply",
  title: "Reply to a comment",
  description: "Reply to a comment on one of the account's posts or reels, as the account. Replies cannot be deleted through Crossdrive.",
  input: { commentId: commentIdArg, message: z.string().min(1).max(MAX_REPLY).describe(`Reply text, at most ${MAX_REPLY} characters`) },
  publishes: true,
  async plan(ctx, a) {
    const acct = await igAccount(ctx.api, ctx.config);
    const c = await ownComment(ctx.api, acct, a.commentId);
    return `Reply as ${igLabel(acct)} to comment ${a.commentId}${c.username ? ` by @${c.username}` : ""} on media ${c.mediaId} (${a.message.length} characters).`;
  },
  async run(ctx, a) {
    const acct = await igAccount(ctx.api, ctx.config);
    const c = await ownComment(ctx.api, acct, a.commentId);
    const r = await graph<{ id: string }>(ctx.api, IG, `${a.commentId}/replies`, { method: "POST", body: { message: a.message }, need: "instagram_manage_comments", what: "the reply" });
    return { account: igLabel(acct), mediaId: c.mediaId, permalink: c.permalink, inReplyTo: a.commentId, commentId: r.id };
  },
  audit: (_a, r) => ({ target: `${r.account} media ${r.mediaId}${r.permalink ? ` ${r.permalink}` : ""} comment ${r.inReplyTo} reply ${r.commentId}`, summary: "replied to a comment" }),
});

export const instagramCommentHide = writeTool({
  name: "instagram_comment_hide",
  title: "Hide or unhide a comment",
  description: "Hide a comment on one of the account's posts or reels, or show it again with hidden=false. Reversible; nothing is deleted. Instagram always shows the account's own comments and cannot hide comments on live videos.",
  input: { commentId: commentIdArg, hidden: z.boolean().default(true).describe("true hides, false shows it again") },
  idempotent: true,
  async plan(ctx, a) {
    const acct = await igAccount(ctx.api, ctx.config);
    const c = await ownComment(ctx.api, acct, a.commentId);
    if (c.username && acct.username && c.username === acct.username && a.hidden) throw new Error(`${IG}: comment ${a.commentId} is the account's own; Instagram always shows those. Nothing was done.`);
    return `${a.hidden ? "Hide" : "Unhide"} comment ${a.commentId} on media ${c.mediaId} of ${igLabel(acct)}${c.hidden === a.hidden ? ` (it is already ${a.hidden ? "hidden" : "visible"})` : ""}.`;
  },
  async run(ctx, a) {
    const acct = await igAccount(ctx.api, ctx.config);
    const c = await ownComment(ctx.api, acct, a.commentId);
    await graph(ctx.api, IG, a.commentId, { method: "POST", body: { hide: a.hidden }, need: "instagram_manage_comments", what: `comment ${a.commentId}` });
    return { account: igLabel(acct), mediaId: c.mediaId, commentId: a.commentId, hidden: a.hidden };
  },
  audit: (_a, r) => ({ target: `${r.account} media ${r.mediaId} comment ${r.commentId}`, summary: r.hidden ? "hid a comment" : "unhid a comment" }),
});

export const INSTAGRAM_WRITE_TOOLS = [instagramPhotoPublish, instagramCarouselPublish, instagramReelPublish, instagramMediaPublishFinish, instagramCommentReply, instagramCommentHide];
