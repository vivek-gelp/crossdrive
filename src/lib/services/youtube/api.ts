/**
 * YouTube Data API v3 and YouTube Analytics API v2 helpers for the youtube_* tools
 * (https://developers.google.com/youtube/v3/docs, https://developers.google.com/youtube/analytics/reference).
 * Every call goes through the kit's ServiceApi; yt() reads Google's error body ({ error: { code, message, errors:
 * [{ reason }] } }) and turns it into a plain sentence with the way out. Every label is bound to ONE channel at connect
 * time (config.channelId); every video, comment and playlist a tool touches is checked against it first.
 *
 * Quota (https://developers.google.com/youtube/v3/determine_quota_cost, checked 2026-11-29): 10,000 units a day per
 * Google Cloud project for everything but search.list and videos.insert (own buckets of 100 calls a day); list calls
 * cost 1 unit (captions.list 50), writes 50. The tools never use search.list. Analytics calls do not use Data API units.
 */
import { z } from "zod";
import { ServiceHttpError, type ServiceApi } from "../http";
import type { ServiceCtx } from "../types";

export const YT_API = "https://www.googleapis.com/youtube/v3";
export const YT_HOST = "www.googleapis.com";
export const YTA_HOST = "youtubeanalytics.googleapis.com";
export const YTA_REPORTS = `https://${YTA_HOST}/v2/reports`;

export const SCOPE_READ = "https://www.googleapis.com/auth/youtube.readonly";
export const SCOPE_FORCE_SSL = "https://www.googleapis.com/auth/youtube.force-ssl";
export const SCOPE_ANALYTICS = "https://www.googleapis.com/auth/yt-analytics.readonly";

export const MAX_COMMENT = 10_000;
export const MAX_TEXT_OUT = 2000;
export const MAX_DESCRIPTION_OUT = 5000;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | null => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : typeof v === "number" ? v : null);

export function cap(s: unknown, n: number): string | null {
  if (typeof s !== "string") return null;
  return s.length > n ? `${s.slice(0, n)}… [cut at ${n} characters]` : s;
}

// ---------- arguments ----------

const ID = /^[A-Za-z0-9_-]+$/;
export const videoIdArg = z.string().regex(/^[A-Za-z0-9_-]{11}$/, "an 11-character YouTube video id, e.g. dQw4w9WgXcQ").describe("Video id (the 11 characters after watch?v=)");
export const playlistIdArg = z.string().min(2).max(64).regex(ID, "a YouTube playlist id, e.g. PL…").describe("Playlist id (PL…; the channel's uploads list starts with UU)");
export const playlistItemIdArg = z.string().min(10).max(128).regex(ID, "a playlist item id from youtube_playlist_items").describe("Playlist item id (itemId from youtube_playlist_items)");
export const commentIdArg = z.string().min(10).max(128).regex(/^[A-Za-z0-9_.-]+$/, "a YouTube comment id from youtube_comments").describe("Comment id from youtube_comments");
export const limitArg = (max: number, dflt: number) => z.number().int().min(1).max(max).default(dflt).describe(`Items per page (max ${max})`);
export const cursorArg = z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/, "nextCursor from the previous call").optional().describe("nextCursor from the previous call");
export const commentTextArg = z.string().trim().min(1).max(MAX_COMMENT).describe(`Comment text (plain text, at most ${MAX_COMMENT} characters)`);

// ---------- calls and errors ----------

interface GoogleErr {
  message?: string;
  reason?: string;
}

async function googleError(res: Response): Promise<GoogleErr> {
  const text = await res.text().catch(() => "");
  try {
    const e = obj(obj(JSON.parse(text)).error);
    const first = obj((e.errors as unknown[] | undefined)?.[0]);
    const detail = obj((e.details as unknown[] | undefined)?.find((d) => typeof obj(d).reason === "string"));
    return { message: str(e.message)?.slice(0, 300), reason: str(first.reason) ?? str(detail.reason) ?? str(e.status) };
  } catch {
    return { message: text.replace(/\s+/g, " ").trim().slice(0, 200) || undefined };
  }
}

const QUOTA = new Set(["quotaExceeded", "dailyLimitExceeded", "rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED"]);
const SCOPE = new Set(["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT", "insufficientScope"]);
const DISABLED = new Set(["accessNotConfigured", "SERVICE_DISABLED"]);

export interface Why {
  /** Words for the thing asked for: "the video", "comments". */
  what: string;
  /** The scope the call needs. */
  scope?: string;
}

/** The message for a failed call: status, Google's reason and message, and what to do. */
export function explain(status: number, err: GoogleErr, why: Why): string {
  const said = [err.reason, err.message].filter(Boolean).join(": ");
  const tail = said ? ` (${status}: ${said})` : ` (${status})`;
  if (status === 401) return `YouTube token rejected${tail}: the Google grant was revoked or has expired; reconnect the channel on /connect to replace it.`;
  if (status === 403 && err.reason && QUOTA.has(err.reason)) {
    return `YouTube refused ${why.what}: the Google Cloud project's daily YouTube quota is used up${tail}. It resets at midnight Pacific time; nothing was done. The default is 10,000 units a day; ask Google for more under Quotas in the Cloud console.`;
  }
  if (status === 403 && err.reason && SCOPE.has(err.reason)) {
    return `YouTube refused ${why.what}: the grant is missing the permission ${why.scope ?? "it needs"}${tail}. Reconnect the channel on /connect and leave every box ticked on Google's consent screen.`;
  }
  if (status === 403 && err.reason && DISABLED.has(err.reason)) {
    return `YouTube refused ${why.what}: the API is not enabled in the Google Cloud project${tail}. Enable "YouTube Data API v3" and "YouTube Analytics API" under APIs & Services, Library, then retry.`;
  }
  if (status === 403) return `YouTube refused ${why.what}${tail}. The channel may not allow it (comments turned off, a video still processing, not the owner), or the grant lacks ${why.scope ?? "a permission"}.`;
  if (status === 404) return `YouTube could not find ${why.what}${tail}. Check the id; private items of other channels are not visible.`;
  if (status === 429) return `YouTube is rate limiting this project (429)${said ? ` (${said})` : ""}. Crossdrive waited as Retry-After asked and gave up; try again in a minute.`;
  if (status === 400) return `YouTube did not accept the request for ${why.what}${tail}.`;
  return `YouTube request for ${why.what} failed${tail}.`;
}

/** A failed token refresh (Google's token endpoint): explain the Testing-status expiry. */
function refreshHint(e: unknown): unknown {
  const m = e instanceof Error ? e.message : "";
  if (/token refresh failed/i.test(m) && /invalid_grant/i.test(m)) {
    return new Error(
      `${m}. Google no longer accepts this channel's grant: it was revoked, the Google password changed, or the Google Cloud app is still in "Testing" (Google then expires refresh tokens after 7 days). Publish the app to Production on the OAuth consent screen and reconnect the channel on /connect.`,
    );
  }
  return e;
}

export interface CallOpts {
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
}

/** One API call. Relative paths resolve against the Data API; pass an absolute URL for the Analytics API. */
export async function yt<T = Obj>(api: ServiceApi, method: string, path: string, why: Why, o: CallOpts = {}): Promise<T> {
  const u = api.url(path, o.query);
  let res: Response;
  try {
    res = await api.fetch(u.toString(), { method, ...(o.json !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(o.json) } : {}) });
  } catch (e) {
    throw refreshHint(e);
  }
  if (!res.ok) throw new ServiceHttpError(explain(res.status, await googleError(res), why), res.status);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ServiceHttpError(`YouTube answered ${why.what} with something that is not JSON (HTTP ${res.status}).`, res.status);
  }
}

export const ytGet = <T = Obj>(api: ServiceApi, path: string, query: CallOpts["query"], why: Why) => yt<T>(api, "GET", path, why, { query });

interface ListResp {
  items?: Obj[];
  nextPageToken?: string;
  pageInfo?: { totalResults?: number };
}

// ---------- the bound channel ----------

export interface ChannelInfo {
  channelId: string;
  title: string;
  uploads?: string;
  raw: Obj;
}

const CHANNEL_PARTS = "snippet,contentDetails,statistics,status";

function channelInfo(c: Obj): ChannelInfo {
  const uploads = str(obj(obj(obj(c.contentDetails).relatedPlaylists)).uploads);
  return { channelId: String(c.id), title: str(obj(c.snippet).title) ?? String(c.id), ...(uploads ? { uploads } : {}), raw: c };
}

/** The channel(s) the grant acts for (channels.list mine=true, 1 unit). */
export async function mineChannels(api: ServiceApi): Promise<ChannelInfo[]> {
  const r = await ytGet<ListResp>(api, "channels", { part: CHANNEL_PARTS, mine: true, maxResults: 5 }, { what: "the channel of this grant", scope: SCOPE_READ });
  return (r.items ?? []).filter((c) => typeof c.id === "string").map(channelInfo);
}

/** Exactly one channel, or a plain refusal. */
export function onlyChannel(list: ChannelInfo[]): ChannelInfo {
  if (list.length === 0) {
    throw new Error(
      "this Google account has no YouTube channel. If the channel belongs to a brand account, connect again and pick that channel (not your personal account) when Google asks which account or channel to use; to start one, create a channel on youtube.com first",
    );
  }
  if (list.length > 1) throw new Error(`this grant reaches ${list.length} channels (${list.map((c) => c.title).join(", ")}); connect again and pick exactly one channel when Google asks`);
  return list[0]!;
}

/** The label's channel: the id recorded at connect time, else (a record made before binding) the grant's only channel. */
export async function boundChannel(ctx: Pick<ServiceCtx, "api" | "config">): Promise<string> {
  if (ctx.config.channelId) return ctx.config.channelId;
  return onlyChannel(await mineChannels(ctx.api)).channelId;
}

/** The bound channel's full record (1 unit). */
export async function channelRecord(ctx: Pick<ServiceCtx, "api" | "config">): Promise<ChannelInfo> {
  if (!ctx.config.channelId) return onlyChannel(await mineChannels(ctx.api));
  const r = await ytGet<ListResp>(ctx.api, "channels", { part: CHANNEL_PARTS, id: ctx.config.channelId }, { what: "the channel", scope: SCOPE_READ });
  const c = r.items?.[0];
  if (!c) throw new Error(`YouTube found no channel ${ctx.config.channelId}; it may have been deleted or the grant moved to another channel. Reconnect the label on /connect.`);
  return channelInfo(c);
}

const notOurs = (what: string, id: string, owner: string | undefined, ch: string) =>
  new Error(`${what} ${id} belongs to ${owner ? `channel ${owner}` : "another channel"}, not to this label's channel ${ch}; nothing was done. Each label works on its own channel only.`);

// ---------- ownership checks ----------

export async function ownVideo(ctx: Pick<ServiceCtx, "api" | "config">, id: string, parts = "snippet,status"): Promise<{ ch: string; video: Obj }> {
  const ch = await boundChannel(ctx);
  const r = await ytGet<ListResp>(ctx.api, "videos", { part: parts, id }, { what: `video ${id}`, scope: SCOPE_READ });
  const v = r.items?.[0];
  if (!v) throw new ServiceHttpError(`YouTube found no video ${id} (or it is private to another channel).`, 404);
  const owner = str(obj(v.snippet).channelId);
  if (owner !== ch) throw notOurs("Video", id, owner, ch);
  return { ch, video: v };
}

export async function ownPlaylist(ctx: Pick<ServiceCtx, "api" | "config">, id: string): Promise<{ ch: string; playlist: Obj }> {
  const ch = await boundChannel(ctx);
  const r = await ytGet<ListResp>(ctx.api, "playlists", { part: "snippet,status,contentDetails", id }, { what: `playlist ${id}`, scope: SCOPE_READ });
  const p = r.items?.[0];
  if (!p) throw new ServiceHttpError(`YouTube found no playlist ${id} (or it is private to another channel).`, 404);
  const owner = str(obj(p.snippet).channelId);
  if (owner !== ch) throw notOurs("Playlist", id, owner, ch);
  return { ch, playlist: p };
}

export async function ownPlaylistItem(ctx: Pick<ServiceCtx, "api" | "config">, id: string): Promise<{ ch: string; item: Obj; playlist: Obj }> {
  const r = await ytGet<ListResp>(ctx.api, "playlistItems", { part: "snippet", id }, { what: `playlist item ${id}`, scope: SCOPE_READ });
  const item = r.items?.[0];
  if (!item) throw new ServiceHttpError(`YouTube found no playlist item ${id}.`, 404);
  const playlistId = str(obj(item.snippet).playlistId) ?? "";
  const { ch, playlist } = await ownPlaylist(ctx, playlistId);
  return { ch, item, playlist };
}

/** A comment (top-level or reply) on one of the channel's videos: comment, its thread and the video's title. */
export async function ownComment(ctx: Pick<ServiceCtx, "api" | "config">, id: string): Promise<{ ch: string; comment: Obj; threadId: string; isReply: boolean; videoId?: string; videoTitle?: string }> {
  const ch = await boundChannel(ctx);
  const c = (await ytGet<ListResp>(ctx.api, "comments", { part: "snippet", id, textFormat: "plainText" }, { what: `comment ${id}`, scope: SCOPE_FORCE_SSL })).items?.[0];
  if (!c) throw new ServiceHttpError(`YouTube found no comment ${id}.`, 404);
  const parent = str(obj(c.snippet).parentId);
  const threadId = parent ?? id;
  const t = (await ytGet<ListResp>(ctx.api, "commentThreads", { part: "snippet", id: threadId, textFormat: "plainText" }, { what: `comment thread ${threadId}`, scope: SCOPE_FORCE_SSL })).items?.[0];
  if (!t) throw new ServiceHttpError(`YouTube found no comment thread ${threadId}.`, 404);
  const ts = obj(t.snippet);
  const owner = str(ts.channelId);
  if (owner !== ch) throw notOurs("Comment", id, owner, ch);
  const videoId = str(ts.videoId);
  let videoTitle: string | undefined;
  if (videoId) videoTitle = str(obj((await ownVideo(ctx, videoId, "snippet")).video.snippet).title);
  return { ch, comment: c, threadId, isReply: parent !== undefined, ...(videoId ? { videoId } : {}), ...(videoTitle ? { videoTitle } : {}) };
}

// ---------- shaping ----------

export const watchUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;

export function shapeChannel(c: ChannelInfo) {
  const s = obj(c.raw.snippet);
  const st = obj(c.raw.statistics);
  const hidden = st.hiddenSubscriberCount === true;
  return {
    channelId: c.channelId,
    title: c.title,
    handle: str(s.customUrl) ?? null,
    description: cap(s.description, MAX_TEXT_OUT),
    publishedAt: str(s.publishedAt) ?? null,
    country: str(s.country) ?? null,
    subscribers: hidden ? null : num(st.subscriberCount),
    subscribersHidden: hidden,
    views: num(st.viewCount),
    videos: num(st.videoCount),
    uploadsPlaylistId: c.uploads ?? null,
    privacy: str(obj(c.raw.status).privacyStatus) ?? null,
    url: `https://www.youtube.com/channel/${c.channelId}`,
  };
}

export function shapeVideo(v: Obj, full = false) {
  const s = obj(v.snippet);
  const st = obj(v.status);
  const stats = obj(v.statistics);
  const cd = obj(v.contentDetails);
  const id = String(v.id);
  const base = {
    videoId: id,
    title: str(s.title) ?? null,
    publishedAt: str(s.publishedAt) ?? null,
    privacy: str(st.privacyStatus) ?? null,
    publishAt: str(st.publishAt) ?? null,
    uploadStatus: str(st.uploadStatus) ?? null,
    madeForKids: typeof st.madeForKids === "boolean" ? st.madeForKids : null,
    duration: str(cd.duration) ?? null,
    views: num(stats.viewCount),
    likes: num(stats.likeCount),
    comments: num(stats.commentCount),
    url: watchUrl(id),
  };
  if (!full) return base;
  return {
    ...base,
    description: cap(s.description, MAX_DESCRIPTION_OUT),
    tags: Array.isArray(s.tags) ? s.tags : [],
    categoryId: str(s.categoryId) ?? null,
    defaultLanguage: str(s.defaultLanguage) ?? null,
    defaultAudioLanguage: str(s.defaultAudioLanguage) ?? null,
    liveBroadcastContent: str(s.liveBroadcastContent) ?? null,
    license: str(st.license) ?? null,
    embeddable: typeof st.embeddable === "boolean" ? st.embeddable : null,
    publicStatsViewable: typeof st.publicStatsViewable === "boolean" ? st.publicStatsViewable : null,
    selfDeclaredMadeForKids: typeof st.selfDeclaredMadeForKids === "boolean" ? st.selfDeclaredMadeForKids : null,
    containsSyntheticMedia: typeof st.containsSyntheticMedia === "boolean" ? st.containsSyntheticMedia : null,
    rejectionReason: str(st.rejectionReason) ?? null,
    definition: str(cd.definition) ?? null,
    captions: cd.caption === "true",
    favorites: num(stats.favoriteCount),
  };
}

export function shapeComment(c: Obj) {
  const s = obj(c.snippet);
  return {
    commentId: String(c.id),
    author: str(s.authorDisplayName) ?? null,
    authorChannelId: str(obj(s.authorChannelId).value) ?? null,
    text: cap(s.textDisplay ?? s.textOriginal, MAX_TEXT_OUT),
    likes: num(s.likeCount),
    publishedAt: str(s.publishedAt) ?? null,
    updatedAt: str(s.updatedAt) ?? null,
    moderationStatus: str(s.moderationStatus) ?? null,
    ...(str(s.parentId) ? { parentId: str(s.parentId) } : {}),
  };
}

export function shapeThread(t: Obj) {
  const s = obj(t.snippet);
  const replies = ((obj(t.replies).comments as Obj[] | undefined) ?? []).map(shapeComment);
  const total = num(s.totalReplyCount) ?? 0;
  return {
    threadId: String(t.id),
    videoId: str(s.videoId) ?? null,
    ...shapeComment(obj(s.topLevelComment)),
    canReply: s.canReply === true,
    isPublic: s.isPublic !== false,
    replyCount: total,
    replies,
    repliesComplete: replies.length >= total,
  };
}

export function shapePlaylist(p: Obj) {
  const s = obj(p.snippet);
  return {
    playlistId: String(p.id),
    title: str(s.title) ?? null,
    description: cap(s.description, MAX_TEXT_OUT),
    privacy: str(obj(p.status).privacyStatus) ?? null,
    items: num(obj(p.contentDetails).itemCount),
    publishedAt: str(s.publishedAt) ?? null,
    url: `https://www.youtube.com/playlist?list=${String(p.id)}`,
  };
}

export function shapePlaylistItem(i: Obj) {
  const s = obj(i.snippet);
  const cd = obj(i.contentDetails);
  const videoId = str(obj(s.resourceId).videoId) ?? str(cd.videoId) ?? null;
  return {
    itemId: String(i.id),
    position: typeof s.position === "number" ? s.position : null,
    videoId,
    title: str(s.title) ?? null,
    videoOwner: str(s.videoOwnerChannelTitle) ?? null,
    privacy: str(obj(i.status).privacyStatus) ?? null,
    addedAt: str(s.publishedAt) ?? null,
    note: cap(cd.note, 280),
    url: videoId ? watchUrl(videoId) : null,
  };
}

export function shapeCaption(c: Obj) {
  const s = obj(c.snippet);
  return {
    captionId: String(c.id),
    language: str(s.language) ?? null,
    name: str(s.name) ?? null,
    trackKind: str(s.trackKind) ?? null,
    audioTrackType: str(s.audioTrackType) ?? null,
    isDraft: s.isDraft === true,
    isCC: s.isCC === true,
    isAutoSynced: s.isAutoSynced === true,
    status: str(s.status) ?? null,
    failureReason: str(s.failureReason) ?? null,
    lastUpdated: str(s.lastUpdated) ?? null,
  };
}

export function pageOf(r: ListResp) {
  return { nextCursor: r.nextPageToken ?? null, hasMore: !!r.nextPageToken, ...(typeof r.pageInfo?.totalResults === "number" ? { total: r.pageInfo.totalResults } : {}) };
}

export type { ListResp, Obj };
export { obj, str };

// ---------- analytics ----------

export const REPORTS = {
  summary: { dimensions: undefined, metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost,likes,comments,shares", sort: undefined },
  daily: { dimensions: "day", metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost,likes,comments,shares", sort: "day" },
  top_videos: { dimensions: "video", metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost,likes,comments,shares", sort: "-views" },
  traffic_sources: { dimensions: "insightTrafficSourceType", metrics: "views,estimatedMinutesWatched", sort: "-views" },
} as const;
export type ReportKind = keyof typeof REPORTS;

/** Rows of a youtubeAnalytics#resultTable as objects keyed by column name. */
export function tableRows(t: Obj): Record<string, unknown>[] {
  const headers = ((t.columnHeaders as Obj[] | undefined) ?? []).map((h) => String(h.name));
  return ((t.rows as unknown[][] | undefined) ?? []).map((row) => Object.fromEntries(headers.map((h, i) => [h, row[i] ?? null])));
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
