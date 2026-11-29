/**
 * Write tools of the Facebook Pages service, all acting as the bound Page with a Page access token: create a post
 * (text, link or photo by URL; now or scheduled), change a scheduled post, reply to a comment, like a comment, hide
 * or unhide a comment. Everything but hiding publishes, so "Ask me first" is suggested. Deliberately absent: deleting
 * posts or comments, ads, Page settings and roles, Messenger, events, shops. Audit entries carry the Page, post and
 * comment ids and permalinks, never the text.
 * https://developers.facebook.com/docs/pages-api/posts, .../graph-api/reference/object/comments
 */
import { z } from "zod";
import { mediaArg } from "../args";
import { writeTool } from "../types";
import { assertOwnComment, assertOwnPost, commentIdArg, FB, pageAccess, pageLabel, postIdArg, scheduleArg, scheduleTime, unixToIso, type FbPost } from "./api";
import { graph, type Obj } from "./graph";

const MAX_MESSAGE = 5000;
const messageArg = z.string().min(1).max(MAX_MESSAGE).describe(`Text, at most ${MAX_MESSAGE} characters`);

function hostOf(u: string): string {
  return new URL(u).hostname;
}

export const facebookPostCreate = writeTool({
  name: "facebook_post_create",
  title: "Create a Page post",
  description:
    "Post on the Page as the Page: text, optionally with a link (Facebook builds the preview) or one photo by an https URL the user gave you (Facebook downloads it; Crossdrive never fetches it). With schedule, the post is created unpublished and scheduled 10 minutes to 30 days ahead: it is visible and cancellable in Meta Business Suite, Planner, and listed by facebook_scheduled_posts. Posts cannot be deleted through Crossdrive.",
  input: {
    message: messageArg,
    link: z.string().url().max(2048).refine((v) => v.startsWith("https://"), "an https URL").optional().describe("Link to attach (https). Not together with photoUrl"),
    photoUrl: mediaArg("Photo for the post (JPEG or PNG)", ["image"]).optional(),
    schedule: scheduleArg.optional(),
  },
  publishes: true,
  nativeSchedule: true,
  async plan(ctx, a) {
    if (a.link && a.photoUrl) throw new Error(`${FB}: give either link or photoUrl, not both (a photo post has no link preview). Nothing was done.`);
    const when = a.schedule ? scheduleTime(a.schedule) : undefined;
    const page = await pageAccess(ctx);
    const kind = a.photoUrl ? (typeof a.photoUrl === "string" ? `a photo post (photo from ${hostOf(a.photoUrl)})` : `a photo post (${(await ctx.media!.describe(a.photoUrl, ["image"])).text})`) : a.link ? `a link post (${hostOf(a.link)})` : "a text post";
    return `Create ${kind} on ${pageLabel(page)} (${a.message.length} characters), ${when ? `scheduled for ${new Date(when * 1000).toISOString()} (unpublished until then; visible and cancellable in Meta Business Suite, Planner)` : "published now"}.`;
  },
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    const when = a.schedule ? scheduleTime(a.schedule) : undefined;
    const sched = when ? { published: false, scheduled_publish_time: when } : {};
    let postId: string;
    if (a.photoUrl) {
      const url = await ctx.media!.publicUrl(a.photoUrl, ["image"]);
      const r = await graph<{ id: string; post_id?: string }>(ctx.api, FB, `${page.id}/photos`, { method: "POST", body: { url, caption: a.message, ...sched }, token: page.token, need: "pages_manage_posts", what: "the photo post" });
      postId = r.post_id ?? `${page.id}_${r.id}`;
    } else {
      const r = await graph<{ id: string }>(ctx.api, FB, `${page.id}/feed`, { method: "POST", body: { message: a.message, ...(a.link ? { link: a.link } : {}), ...sched }, token: page.token, need: "pages_manage_posts", what: "the post" });
      postId = r.id;
    }
    const p = await graph<FbPost>(ctx.api, FB, postId, { query: { fields: "id,permalink_url" }, token: page.token }).catch(() => undefined);
    return {
      page: pageLabel(page),
      postId,
      permalink: p?.permalink_url ?? null,
      scheduledFor: when ? new Date(when * 1000).toISOString() : null,
      note: when ? "Scheduled, not yet published: visible and cancellable in Meta Business Suite, Planner; facebook_post_update can change its text or time." : "Published.",
    };
  },
  audit: (_a, r) => ({ target: `${r.page} post ${r.postId}${r.permalink ? ` ${r.permalink}` : ""}`, summary: r.scheduledFor ? `scheduled a post for ${r.scheduledFor}` : "published a post" }),
});

export const facebookPostUpdate = writeTool({
  name: "facebook_post_update",
  title: "Change a scheduled post",
  description: "Change the text and/or the time of a post that is scheduled and not yet published (see facebook_scheduled_posts). Meta only lets an app change posts that were created through the same app. Published posts are not changed by this tool.",
  input: { postId: postIdArg, message: messageArg.optional(), schedule: scheduleArg.optional() },
  publishes: true,
  nativeSchedule: true,
  async plan(ctx, a) {
    if (!a.message && !a.schedule) throw new Error(`${FB}: give a new message, a new schedule, or both. Nothing was done.`);
    const when = a.schedule ? scheduleTime(a.schedule) : undefined;
    const page = await pageAccess(ctx);
    assertOwnPost(page, a.postId);
    const p = await graph<FbPost>(ctx.api, FB, a.postId, { query: { fields: "id,is_published,scheduled_publish_time" }, token: page.token, need: "pages_read_engagement", what: `post ${a.postId}` });
    if (p.is_published !== false || !p.scheduled_publish_time) throw new Error(`${FB}: post ${a.postId} is not a scheduled post (it is already published or a draft); only scheduled posts can be changed here. Nothing was done.`);
    return `Change scheduled post ${a.postId} on ${pageLabel(page)}: ${[a.message ? `new text (${a.message.length} characters)` : "", when ? `new time ${new Date(when * 1000).toISOString()} (was ${unixToIso(p.scheduled_publish_time)})` : ""].filter(Boolean).join(", ")}.`;
  },
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    assertOwnPost(page, a.postId);
    const when = a.schedule ? scheduleTime(a.schedule) : undefined;
    const body: Obj = { ...(a.message ? { message: a.message } : {}), ...(when ? { scheduled_publish_time: when } : {}) };
    await graph(ctx.api, FB, a.postId, { method: "POST", body, token: page.token, need: "pages_manage_posts", what: `post ${a.postId}` });
    return { page: pageLabel(page), postId: a.postId, scheduledFor: when ? new Date(when * 1000).toISOString() : null, changed: Object.keys(body) };
  },
  audit: (_a, r) => ({ target: `${r.page} post ${r.postId}`, summary: `changed a scheduled post (${r.changed.join(", ")})` }),
});

const commentTarget = { postId: postIdArg.describe("The post the comment is on"), commentId: commentIdArg };

interface CommentInfo {
  id: string;
  can_comment?: boolean;
  can_hide?: boolean;
  is_hidden?: boolean;
  permalink_url?: string;
}

async function checkComment(ctx: Parameters<typeof pageAccess>[0], postId: string, commentId: string) {
  const page = await pageAccess(ctx);
  assertOwnComment(page, postId, commentId);
  const c = await graph<CommentInfo>(ctx.api, FB, commentId, { query: { fields: "id,can_comment,can_hide,is_hidden,permalink_url" }, token: page.token, need: "pages_read_engagement, pages_read_user_content", what: `comment ${commentId}` });
  return { page, c };
}

export const facebookCommentReply = writeTool({
  name: "facebook_comment_reply",
  title: "Reply to a comment",
  description: "Reply to a comment on one of the Page's posts, as the Page. Replies cannot be deleted through Crossdrive.",
  input: { ...commentTarget, message: messageArg },
  publishes: true,
  async plan(ctx, a) {
    const { page, c } = await checkComment(ctx, a.postId, a.commentId);
    if (c.can_comment === false) throw new Error(`${FB}: Meta does not allow replies to comment ${a.commentId}. Nothing was done.`);
    return `Reply as ${pageLabel(page)} to comment ${a.commentId} (${a.message.length} characters).`;
  },
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    const r = await graph<{ id: string }>(ctx.api, FB, `${a.commentId}/comments`, { method: "POST", body: { message: a.message }, token: page.token, need: "pages_manage_engagement", what: "the reply" });
    return { page: pageLabel(page), postId: a.postId, inReplyTo: a.commentId, commentId: r.id };
  },
  audit: (_a, r) => ({ target: `${r.page} post ${r.postId} comment ${r.inReplyTo} reply ${r.commentId}`, summary: "replied to a comment" }),
});

export const facebookCommentHide = writeTool({
  name: "facebook_comment_hide",
  title: "Hide or unhide a comment",
  description: "Hide a comment on one of the Page's posts (the author and their friends still see it; everyone else does not), or unhide it with hidden=false. Reversible; nothing is deleted.",
  input: { ...commentTarget, hidden: z.boolean().default(true).describe("true hides, false shows it again") },
  idempotent: true,
  async plan(ctx, a) {
    const { page, c } = await checkComment(ctx, a.postId, a.commentId);
    if (c.can_hide === false) throw new Error(`${FB}: Meta does not allow the Page to hide comment ${a.commentId} (for example the Page's own comments). Nothing was done.`);
    return `${a.hidden ? "Hide" : "Unhide"} comment ${a.commentId} on ${pageLabel(page)}${c.is_hidden === a.hidden ? ` (it is already ${a.hidden ? "hidden" : "visible"})` : ""}.`;
  },
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    await graph(ctx.api, FB, a.commentId, { method: "POST", body: { is_hidden: a.hidden }, token: page.token, need: "pages_manage_engagement", what: `comment ${a.commentId}` });
    return { page: pageLabel(page), postId: a.postId, commentId: a.commentId, hidden: a.hidden };
  },
  audit: (_a, r) => ({ target: `${r.page} post ${r.postId} comment ${r.commentId}`, summary: r.hidden ? "hid a comment" : "unhid a comment" }),
});

export const facebookCommentLike = writeTool({
  name: "facebook_comment_like",
  title: "Like a comment as the Page",
  description: "Like a comment on one of the Page's posts, as the Page (people see the Page's like).",
  input: commentTarget,
  idempotent: true,
  publishes: true,
  async plan(ctx, a) {
    const { page } = await checkComment(ctx, a.postId, a.commentId);
    return `Like comment ${a.commentId} as ${pageLabel(page)}.`;
  },
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    await graph(ctx.api, FB, `${a.commentId}/likes`, { method: "POST", body: {}, token: page.token, need: "pages_manage_engagement", what: `a like on comment ${a.commentId}` });
    return { page: pageLabel(page), postId: a.postId, commentId: a.commentId, liked: true };
  },
  audit: (_a, r) => ({ target: `${r.page} post ${r.postId} comment ${r.commentId}`, summary: "liked a comment as the Page" }),
});

export const FACEBOOK_WRITE_TOOLS = [facebookPostCreate, facebookPostUpdate, facebookCommentReply, facebookCommentHide, facebookCommentLike];
