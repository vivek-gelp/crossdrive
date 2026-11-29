/**
 * Write tools of the YouTube service: answer and post comments, hold or release comments for review, edit a video's
 * title/description/tags/category, change a video's privacy or schedule it, create playlists and add or move their
 * items. Every target is checked against the label's bound channel in plan(). Deliberately absent: deleting videos,
 * comments, playlists or playlist items, rejecting comments or banning their authors, uploads (see
 * docs/services/youtube.md), live streaming, channel settings and branding, memberships, monetisation, Content ID.
 * Audit entries carry video, comment and playlist ids and titles, never comment text or descriptions.
 *
 * publishes: comment reply/post, metadata edits (they show on the watch page at once when the video is public),
 * privacy changes (making a video public is the publishing act), playlist creation and adding items (a public
 * playlist shows them). Moderation (held/published) and moving an item are reversible and not marked.
 */
import { z } from "zod";
import { writeTool } from "../types";
import {
  boundChannel,
  commentIdArg,
  commentTextArg,
  obj,
  ownComment,
  ownPlaylist,
  ownPlaylistItem,
  ownVideo,
  playlistIdArg,
  playlistItemIdArg,
  SCOPE_FORCE_SSL,
  str,
  videoIdArg,
  yt,
  type Obj,
} from "./api";

const q = (s: string | undefined | null) => (s ? `"${s.length > 80 ? `${s.slice(0, 80)}…` : s}"` : "(untitled)");

// ---------- comments ----------

export const youtubeCommentReply = writeTool({
  name: "youtube_comment_reply",
  title: "Reply to a comment",
  description:
    "Reply, as the channel, to a top-level comment on one of the channel's videos (threadId from youtube_comments; YouTube allows replies to top-level comments only). The reply is public. Quota: 53 units (50 for the reply, 3 for the checks).",
  input: { threadId: commentIdArg.describe("threadId (the top-level comment) from youtube_comments"), text: commentTextArg },
  publishes: true,
  async plan(ctx, a) {
    const own = await ownComment(ctx, a.threadId);
    if (own.isReply) throw new Error(`${a.threadId} is itself a reply; YouTube only takes replies to top-level comments. Reply to thread ${own.threadId} instead.`);
    return { summary: `Reply publicly to comment ${a.threadId} on ${q(own.videoTitle)} (${a.text.length} characters).`, details: { videoId: own.videoId ?? null } };
  },
  async run({ api }, a) {
    const c = await yt<Obj>(api, "POST", "comments", { what: "the reply", scope: SCOPE_FORCE_SSL }, { query: { part: "snippet" }, json: { snippet: { parentId: a.threadId, textOriginal: a.text } } });
    return { commentId: String(c.id), threadId: a.threadId, publishedAt: str(obj(c.snippet).publishedAt) ?? null };
  },
  audit: (a, r) => ({ target: `comment:${r.commentId}`, summary: `replied in thread ${a.threadId}` }),
});

export const youtubeCommentPost = writeTool({
  name: "youtube_comment_post",
  title: "Post a comment",
  description: "Post a new top-level comment, as the channel, on one of the channel's own videos. The comment is public. Quota: 51 units (50 for the comment, 1 for the check).",
  input: { videoId: videoIdArg, text: commentTextArg },
  publishes: true,
  async plan(ctx, a) {
    const { video } = await ownVideo(ctx, a.videoId, "snippet,status");
    return `Post a public comment (${a.text.length} characters) on ${q(str(obj(video.snippet).title))} (${a.videoId}, ${str(obj(video.status).privacyStatus) ?? "unknown privacy"}).`;
  },
  async run(ctx, a) {
    const ch = await boundChannel(ctx);
    const t = await yt<Obj>(ctx.api, "POST", "commentThreads", { what: "the comment", scope: SCOPE_FORCE_SSL }, { query: { part: "snippet" }, json: { snippet: { channelId: ch, videoId: a.videoId, topLevelComment: { snippet: { textOriginal: a.text } } } } });
    return { threadId: String(t.id), videoId: a.videoId };
  },
  audit: (a, r) => ({ target: `video:${a.videoId}`, summary: `posted comment ${r.threadId}` }),
});

export const youtubeCommentStatusSet = writeTool({
  name: "youtube_comment_status_set",
  title: "Hold or release comments",
  description:
    "Set comments on the channel's videos to heldForReview (hidden until released) or published (shown). Reversible either way; Crossdrive never rejects comments or bans authors. Up to 20 comment ids. Quota: 50 units plus 3 per comment for the checks.",
  input: {
    commentIds: z.array(commentIdArg).min(1).max(20).describe("Comment ids from youtube_comments (top-level or replies)"),
    status: z.enum(["heldForReview", "published"]).describe("heldForReview hides the comment for review; published shows it"),
  },
  idempotent: true,
  async plan(ctx, a) {
    const ids = [...new Set(a.commentIds)];
    const where: string[] = [];
    for (const id of ids) where.push((await ownComment(ctx, id)).videoTitle ?? "a video");
    const on = [...new Set(where)].map(q).join(", ");
    return `${a.status === "published" ? "Publish (show)" : "Hold for review (hide)"} ${ids.length} comment${ids.length === 1 ? "" : "s"} on ${on}.`;
  },
  async run({ api }, a) {
    const ids = [...new Set(a.commentIds)];
    await yt(api, "POST", "comments/setModerationStatus", { what: "the moderation change", scope: SCOPE_FORCE_SSL }, { query: { id: ids.join(","), moderationStatus: a.status } });
    return { commentIds: ids, status: a.status };
  },
  audit: (_a, r) => ({ target: r.commentIds.map((id) => `comment:${id}`).join(",").slice(0, 280), summary: `set ${r.commentIds.length} comment(s) to ${r.status}` }),
});

// ---------- videos ----------

const NO_ANGLE = (s: string) => !/[<>]/.test(s);
const tagsLength = (tags: string[]) => tags.reduce((n, t) => n + (/\s/.test(t) ? t.length + 2 : t.length), 0) + Math.max(tags.length - 1, 0);

export const youtubeVideoUpdate = writeTool({
  name: "youtube_video_update",
  title: "Edit a video's details",
  description:
    "Change the title, description, tags, category or language of one of the channel's videos; fields you leave out keep their current values (Crossdrive reads the video and sends the full set YouTube requires). On a public video the change is visible at once. Use youtube_video_privacy_set for privacy and youtube_playlist_item_add for playlists. Quota: 52 units (50 for the update, 2 for reading the video).",
  input: {
    videoId: videoIdArg,
    title: z.string().trim().min(1).max(100).refine(NO_ANGLE, "no < or > characters").optional().describe("New title (at most 100 characters, no < or >)"),
    description: z
      .string()
      .max(5000)
      .refine((s) => Buffer.byteLength(s, "utf8") <= 5000, "at most 5,000 bytes")
      .refine(NO_ANGLE, "no < or > characters")
      .optional()
      .describe("New description (at most 5,000 bytes, no < or >); replaces the old one"),
    tags: z
      .array(z.string().trim().min(1).max(100))
      .max(100)
      .refine((t) => tagsLength(t) <= 500, "tags may total at most 500 characters (commas count, tags with spaces count their quotes)")
      .optional()
      .describe("New tags; replace all current tags ([] removes them)"),
    categoryId: z.string().regex(/^\d{1,3}$/, "a numeric YouTube category id, e.g. 22").optional().describe("Category id, e.g. 22 People & Blogs, 27 Education, 28 Science & Technology"),
    defaultLanguage: z.string().regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "a BCP-47 language tag, e.g. en or en-GB").optional().describe("Language of the title and description"),
  },
  publishes: true,
  idempotent: true,
  async plan(ctx, a) {
    const changes = (["title", "description", "tags", "categoryId", "defaultLanguage"] as const).filter((k) => a[k] !== undefined);
    if (!changes.length) throw new Error("Nothing to change: give at least one of title, description, tags, categoryId, defaultLanguage.");
    const { video } = await ownVideo(ctx, a.videoId, "snippet,status");
    const privacy = str(obj(video.status).privacyStatus) ?? "unknown";
    return {
      summary: `Change ${changes.join(", ")} of ${q(str(obj(video.snippet).title))} (${a.videoId}, ${privacy}${privacy === "public" ? ": visible at once" : ""}).`,
      details: { privacy, changes },
    };
  },
  async run(ctx, a) {
    const { video } = await ownVideo(ctx, a.videoId, "snippet");
    const s = obj(video.snippet);
    const snippet: Obj = {
      title: a.title ?? s.title,
      categoryId: a.categoryId ?? s.categoryId,
      description: a.description ?? s.description ?? "",
      tags: a.tags ?? (Array.isArray(s.tags) ? s.tags : []),
    };
    const lang = a.defaultLanguage ?? str(s.defaultLanguage);
    if (lang) snippet.defaultLanguage = lang;
    const v = await yt<Obj>(ctx.api, "PUT", "videos", { what: "the video update", scope: SCOPE_FORCE_SSL }, { query: { part: "snippet" }, json: { id: a.videoId, snippet } });
    return { videoId: a.videoId, title: str(obj(v.snippet).title) ?? null };
  },
  audit: (a, r) => ({ target: `video:${a.videoId}`, summary: `updated ${(["title", "description", "tags", "categoryId", "defaultLanguage"] as const).filter((k) => a[k] !== undefined).join(", ")} of ${q(r.title)}` }),
});

const futureIso = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/, "an ISO 8601 date and time with a zone, e.g. 2026-12-24T09:00:00Z")
  .describe("When YouTube should make the video public (ISO 8601 with a zone, e.g. 2026-12-24T09:00:00+05:30)");

export const youtubeVideoPrivacySet = writeTool({
  name: "youtube_video_privacy_set",
  title: "Set a video's privacy or schedule it",
  description:
    "Make one of the channel's videos private, unlisted or public, or schedule it: privacy=private with publishAt makes YouTube publish it at that time (only for a private video that was never published). Making a video public is the publishing act. Setting a scheduled video's privacy without publishAt cancels the schedule. The made-for-kids flag is never changed. Quota: 52 units (50 for the update, 2 for reading the video).",
  input: { videoId: videoIdArg, privacy: z.enum(["private", "unlisted", "public"]), publishAt: futureIso.optional() },
  publishes: true,
  nativeSchedule: true,
  idempotent: true,
  async plan(ctx, a) {
    if (a.publishAt) {
      if (a.privacy !== "private") throw new Error("publishAt needs privacy=private: YouTube keeps a scheduled video private until it publishes it.");
      if (Date.parse(a.publishAt) <= Date.now()) throw new Error("publishAt is in the past; YouTube would publish at once. Use privacy=public to publish now, or give a future time.");
    }
    const { video } = await ownVideo(ctx, a.videoId, "snippet,status");
    const st = obj(video.status);
    const now = str(st.privacyStatus) ?? "unknown";
    const scheduled = str(st.publishAt);
    if (a.publishAt && now !== "private") throw new Error(`The video is ${now}; YouTube only schedules private videos that were never published. Nothing was done.`);
    const title = q(str(obj(video.snippet).title));
    const what = a.publishAt
      ? `Schedule ${title} to go public at ${a.publishAt} (it stays private until then)`
      : a.privacy === "public"
        ? `Make ${title} public: anyone can find and watch it`
        : `Make ${title} ${a.privacy}`;
    const cancels = scheduled && !a.publishAt ? `; this cancels its scheduled publish at ${scheduled}` : "";
    return { summary: `${what} (now ${now}${scheduled ? `, scheduled for ${scheduled}` : ""})${cancels}.`, details: { from: now, to: a.privacy, ...(a.publishAt ? { publishAt: a.publishAt } : {}) } };
  },
  async run(ctx, a) {
    const { video } = await ownVideo(ctx, a.videoId, "snippet,status");
    const st = obj(video.status);
    // videos.update replaces the whole status part: carry the settable fields over (made-for-kids and synthetic-media
    // flags change only when sent, so they are left out).
    const status: Obj = { privacyStatus: a.privacy };
    for (const k of ["embeddable", "license", "publicStatsViewable"]) if (st[k] !== undefined) status[k] = st[k];
    if (a.publishAt) status.publishAt = a.publishAt;
    const v = await yt<Obj>(ctx.api, "PUT", "videos", { what: "the privacy change", scope: SCOPE_FORCE_SSL }, { query: { part: "status" }, json: { id: a.videoId, status } });
    const out = obj(v.status);
    return { videoId: a.videoId, title: str(obj(video.snippet).title) ?? null, privacy: str(out.privacyStatus) ?? a.privacy, publishAt: str(out.publishAt) ?? null };
  },
  audit: (a, r) => ({ target: `video:${a.videoId}`, summary: `${q(r.title)} set to ${r.privacy}${r.publishAt ? ` (publish at ${r.publishAt})` : ""}` }),
});

// ---------- playlists ----------

export const youtubePlaylistCreate = writeTool({
  name: "youtube_playlist_create",
  title: "Create a playlist",
  description: "Create a playlist on the channel. Private unless privacy says otherwise. Quota: 50 units.",
  input: {
    title: z.string().trim().min(1).max(150).refine(NO_ANGLE, "no < or > characters").describe("Playlist title (at most 150 characters)"),
    description: z.string().max(5000).refine(NO_ANGLE, "no < or > characters").optional().describe("Playlist description (at most 5,000 characters)"),
    privacy: z.enum(["private", "unlisted", "public"]).default("private"),
  },
  publishes: true,
  async plan(ctx, a) {
    await boundChannel(ctx);
    return `Create the ${a.privacy} playlist ${q(a.title)}${a.description ? ` with a description (${a.description.length} characters)` : ""}.`;
  },
  async run({ api }, a) {
    const p = await yt<Obj>(api, "POST", "playlists", { what: "the new playlist", scope: SCOPE_FORCE_SSL }, { query: { part: "snippet,status" }, json: { snippet: { title: a.title, ...(a.description ? { description: a.description } : {}) }, status: { privacyStatus: a.privacy } } });
    return { playlistId: String(p.id), title: a.title, privacy: str(obj(p.status).privacyStatus) ?? a.privacy };
  },
  audit: (_a, r) => ({ target: `playlist:${r.playlistId}`, summary: `created ${r.privacy} playlist ${q(r.title)}` }),
});

const positionArg = z.number().int().min(0).max(4999).describe("0-based position in the playlist (the playlist must be sorted manually)");

export const youtubePlaylistItemAdd = writeTool({
  name: "youtube_playlist_item_add",
  title: "Add a video to a playlist",
  description: "Add one of the channel's videos to one of its playlists, at the end or at position. On a public playlist viewers see it. Quota: 52 units (50 for the insert, 2 for the checks).",
  input: { playlistId: playlistIdArg, videoId: videoIdArg, position: positionArg.optional() },
  publishes: true,
  async plan(ctx, a) {
    const { playlist } = await ownPlaylist(ctx, a.playlistId);
    const { video } = await ownVideo(ctx, a.videoId, "snippet");
    return `Add ${q(str(obj(video.snippet).title))} to the ${str(obj(playlist.status).privacyStatus) ?? ""} playlist ${q(str(obj(playlist.snippet).title))}${a.position !== undefined ? ` at position ${a.position}` : " at the end"}.`;
  },
  async run({ api }, a) {
    const i = await yt<Obj>(api, "POST", "playlistItems", { what: "the playlist item", scope: SCOPE_FORCE_SSL }, {
      query: { part: "snippet" },
      json: { snippet: { playlistId: a.playlistId, resourceId: { kind: "youtube#video", videoId: a.videoId }, ...(a.position !== undefined ? { position: a.position } : {}) } },
    });
    return { itemId: String(i.id), playlistId: a.playlistId, videoId: a.videoId, position: obj(i.snippet).position ?? null };
  },
  audit: (a, r) => ({ target: `playlist:${a.playlistId}`, summary: `added video ${a.videoId} as item ${r.itemId}` }),
});

export const youtubePlaylistItemMove = writeTool({
  name: "youtube_playlist_item_move",
  title: "Move a playlist item",
  description: "Move an item of one of the channel's playlists to another position (the playlist must be sorted manually). Reversible: move it back. Quota: 54 units (50 for the update, 4 for the checks).",
  input: { itemId: playlistItemIdArg, position: positionArg },
  idempotent: true,
  async plan(ctx, a) {
    const { item, playlist } = await ownPlaylistItem(ctx, a.itemId);
    const s = obj(item.snippet);
    return `Move ${q(str(s.title))} in playlist ${q(str(obj(playlist.snippet).title))} from position ${String(s.position ?? "?")} to ${a.position}.`;
  },
  async run(ctx, a) {
    const { item } = await ownPlaylistItem(ctx, a.itemId);
    const s = obj(item.snippet);
    const i = await yt<Obj>(ctx.api, "PUT", "playlistItems", { what: "the playlist item", scope: SCOPE_FORCE_SSL }, {
      query: { part: "snippet" },
      json: { id: a.itemId, snippet: { playlistId: s.playlistId, resourceId: s.resourceId, position: a.position } },
    });
    return { itemId: a.itemId, playlistId: String(s.playlistId), position: obj(i.snippet).position ?? a.position };
  },
  audit: (a, r) => ({ target: `playlist:${r.playlistId}`, summary: `moved item ${a.itemId} to position ${String(r.position)}` }),
});

export const YOUTUBE_WRITE_TOOLS = [youtubeCommentReply, youtubeCommentPost, youtubeCommentStatusSet, youtubeVideoUpdate, youtubeVideoPrivacySet, youtubePlaylistCreate, youtubePlaylistItemAdd, youtubePlaylistItemMove];
