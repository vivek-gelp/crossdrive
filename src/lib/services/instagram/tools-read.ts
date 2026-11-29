/**
 * Read tools of the Instagram service: the bound account, its media, one media item, comments with replies, account
 * and media insights, current stories, and media the account is tagged in. Insights metrics are the ones Meta lists
 * for v27.0 (impressions, plays and the old video metrics are gone; views replaces them).
 * https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-user/insights,
 * .../reference/instagram-media/insights
 */
import { z } from "zod";
import { cap, dayArg, dayRange, graph, nextCursor, type Paged } from "../facebook/graph";
import { readTool } from "../types";
import { IG, igAccount, igLabel, MEDIA_FIELDS, mediaIdArg, ownMedia, type IgMedia } from "./api";

const limitArg = (max: number, d: number) => z.number().int().min(1).max(max).default(d);
const afterArg = z.string().max(500).optional().describe("Cursor from the previous call's next");

function shapeMedia(m: IgMedia) {
  return {
    id: m.id,
    type: m.media_type ?? null,
    product: m.media_product_type ?? null,
    caption: cap(m.caption),
    permalink: m.permalink ?? null,
    timestamp: m.timestamp ?? null,
    likes: m.like_count ?? null,
    comments: m.comments_count ?? null,
  };
}

export const instagramAccount = readTool({
  name: "instagram_account",
  title: "Account details",
  description: "The Instagram professional account this label is bound to: username, name, biography, website, followers, following and media count.",
  input: {},
  async run({ api, config }) {
    const a = await igAccount(api, config, "id,username,name,biography,website,followers_count,follows_count,media_count");
    return { id: a.id, username: a.username ?? null, name: a.name ?? null, biography: cap(a.biography, 500), website: a.website ?? null, followers: a.followers_count ?? null, following: a.follows_count ?? null, mediaCount: a.media_count ?? null };
  },
});

export const instagramMediaList = readTool({
  name: "instagram_media_list",
  title: "Posts and reels",
  description: "The account's published media, newest first: type (IMAGE, VIDEO, CAROUSEL_ALBUM; product FEED or REELS), caption, permalink, time, like and comment counts. Pass next as after for more.",
  input: { limit: limitArg(100, 25), after: afterArg },
  pagingHint: "Use a smaller limit and follow next.",
  async run({ api, config }, a) {
    const acct = await igAccount(api, config);
    const r = await graph<Paged<IgMedia>>(api, IG, `${acct.id}/media`, { query: { fields: MEDIA_FIELDS, limit: a.limit, after: a.after }, need: "instagram_basic", what: "the account's media" });
    return { account: igLabel(acct), media: (r.data ?? []).map(shapeMedia), next: nextCursor(r) };
  },
});

export const instagramMedia = readTool({
  name: "instagram_media",
  title: "One post or reel",
  description: "One media item of the account by id: caption, type, permalink, time, like and comment counts, and the items of a carousel.",
  input: { mediaId: mediaIdArg },
  async run({ api, config }, a) {
    const acct = await igAccount(api, config);
    const m = await ownMedia(api, acct, a.mediaId, `${MEDIA_FIELDS},children{id,media_type}`);
    return { ...shapeMedia(m), children: (m.children?.data ?? []).map((c) => ({ id: c.id, type: c.media_type ?? null })) };
  },
});

interface IgComment {
  id: string;
  text?: string;
  username?: string;
  timestamp?: string;
  like_count?: number;
  hidden?: boolean;
  replies?: Paged<IgComment>;
}

const COMMENT_FIELDS = "id,text,username,timestamp,like_count,hidden";

function shapeComment(c: IgComment) {
  return { id: c.id, username: c.username ?? null, text: cap(c.text, 1500), timestamp: c.timestamp ?? null, likes: c.like_count ?? 0, hidden: c.hidden ?? false };
}

export const instagramComments = readTool({
  name: "instagram_comments",
  title: "Comments on a post",
  description: "Comments on one of the account's media items with their replies: username, text, time, likes, hidden state. Pass next as after for more.",
  input: { mediaId: mediaIdArg, limit: limitArg(50, 25), after: afterArg },
  pagingHint: "Use a smaller limit and follow next.",
  async run({ api, config }, a) {
    const acct = await igAccount(api, config);
    await ownMedia(api, acct, a.mediaId, "id");
    const r = await graph<Paged<IgComment>>(api, IG, `${a.mediaId}/comments`, {
      query: { fields: `${COMMENT_FIELDS},replies{${COMMENT_FIELDS}}`, limit: a.limit, after: a.after },
      need: "instagram_basic, instagram_manage_comments",
      what: `comments on media ${a.mediaId}`,
    });
    return { mediaId: a.mediaId, comments: (r.data ?? []).map((c) => ({ ...shapeComment(c), replies: (c.replies?.data ?? []).map(shapeComment) })), next: nextCursor(r) };
  },
});

/** Account metrics Meta lists as current (period day, metric_type total_value). */
export const ACCOUNT_METRICS = ["reach", "views", "accounts_engaged", "total_interactions", "likes", "comments", "shares", "saves", "replies", "reposts", "follows_and_unfollows", "profile_links_taps"] as const;
const DEFAULT_ACCOUNT_METRICS = ["reach", "views", "accounts_engaged", "total_interactions", "follows_and_unfollows"] as const;

interface IgInsight {
  name: string;
  period?: string;
  title?: string;
  total_value?: { value?: unknown; breakdowns?: unknown };
  values?: { value: unknown; end_time?: string }[];
}

export const instagramAccountInsights = readTool({
  name: "instagram_account_insights",
  title: "Account insights",
  description: `Account totals for a date range (at most 30 days; data can lag up to 48 hours): reach, views, accounts engaged, interactions, likes, comments, shares, saves, replies, reposts, follows and unfollows, profile link taps. Default: ${DEFAULT_ACCOUNT_METRICS.join(", ")}. Optional breakdown media_product_type (where Meta supports it).`,
  input: {
    since: z.string().regex(dayArg).describe("First day, YYYY-MM-DD (UTC)"),
    until: z.string().regex(dayArg).describe("Last day, YYYY-MM-DD (UTC), inclusive"),
    metrics: z.array(z.enum(ACCOUNT_METRICS)).min(1).max(12).optional(),
    breakdown: z.enum(["media_product_type", "follow_type"]).optional().describe("Split totals by content type (FEED, REELS, STORY...) or by followers / non-followers; only some metrics support each"),
  },
  async run({ api, config }, a) {
    const range = dayRange(a.since, a.until, 30);
    const acct = await igAccount(api, config);
    const r = await graph<Paged<IgInsight>>(api, IG, `${acct.id}/insights`, {
      query: { metric: (a.metrics ?? DEFAULT_ACCOUNT_METRICS).join(","), period: "day", metric_type: "total_value", since: range.since, until: range.until, breakdown: a.breakdown },
      need: "instagram_basic, instagram_manage_insights, pages_read_engagement",
      what: "account insights",
    });
    return { account: igLabel(acct), since: a.since, until: a.until, metrics: (r.data ?? []).map((i) => ({ metric: i.name, title: i.title ?? null, total: i.total_value?.value ?? null, ...(i.total_value?.breakdowns ? { breakdowns: i.total_value.breakdowns } : {}) })) };
  },
});

/** Current media metrics per product type. */
const MEDIA_METRICS: Record<string, string[]> = {
  FEED: ["reach", "views", "likes", "comments", "shares", "saved", "total_interactions", "profile_visits", "follows"],
  REELS: ["reach", "views", "likes", "comments", "shares", "saved", "total_interactions", "ig_reels_avg_watch_time", "ig_reels_video_view_total_time"],
  STORY: ["reach", "views", "replies", "shares", "total_interactions", "profile_visits", "follows"],
};

export const instagramMediaInsights = readTool({
  name: "instagram_media_insights",
  title: "Post or reel insights",
  description: "Lifetime metrics of one media item, chosen by its type: posts (reach, views, likes, comments, shares, saves, interactions, profile visits, follows), reels (adds average and total watch time), stories (reach, views, replies, shares). Items inside a carousel have no insights of their own.",
  input: { mediaId: mediaIdArg },
  async run({ api, config }, a) {
    const acct = await igAccount(api, config);
    const m = await ownMedia(api, acct, a.mediaId, "id,media_type,media_product_type");
    const product = m.media_product_type ?? "FEED";
    const metrics = MEDIA_METRICS[product] ?? MEDIA_METRICS.FEED!;
    const r = await graph<Paged<IgInsight>>(api, IG, `${a.mediaId}/insights`, { query: { metric: metrics.join(",") }, need: "instagram_basic, instagram_manage_insights, pages_read_engagement", what: `insights of media ${a.mediaId}` });
    return { mediaId: a.mediaId, product, metrics: (r.data ?? []).map((i) => ({ metric: i.name, title: i.title ?? null, value: i.total_value?.value ?? i.values?.[0]?.value ?? null })) };
  },
});

export const instagramStories = readTool({
  name: "instagram_stories",
  title: "Current stories",
  description: "The account's stories from the last 24 hours: id, type, permalink, time. Expired stories are not available through the API.",
  input: {},
  async run({ api, config }) {
    const acct = await igAccount(api, config);
    const r = await graph<Paged<IgMedia>>(api, IG, `${acct.id}/stories`, { query: { fields: "id,media_type,media_product_type,permalink,timestamp" }, need: "instagram_basic, instagram_manage_insights", what: "the account's stories" });
    return { account: igLabel(acct), stories: (r.data ?? []).map((m) => ({ id: m.id, type: m.media_type ?? null, permalink: m.permalink ?? null, timestamp: m.timestamp ?? null })) };
  },
});

export const instagramTags = readTool({
  name: "instagram_tags",
  title: "Media the account is tagged in",
  description: "Public media by other accounts in which this account is tagged, newest first: who posted it, caption, permalink, time. Pass next as after for more.",
  input: { limit: limitArg(50, 25), after: afterArg },
  async run({ api, config }, a) {
    const acct = await igAccount(api, config);
    const r = await graph<Paged<IgMedia>>(api, IG, `${acct.id}/tags`, { query: { fields: "id,username,caption,media_type,permalink,timestamp", limit: a.limit, after: a.after }, need: "instagram_basic, instagram_manage_comments", what: "media the account is tagged in" });
    return { account: igLabel(acct), media: (r.data ?? []).map((m) => ({ id: m.id, by: m.username ? `@${m.username}` : null, type: m.media_type ?? null, caption: cap(m.caption, 1000), permalink: m.permalink ?? null, timestamp: m.timestamp ?? null })), next: nextCursor(r) };
  },
});

export const INSTAGRAM_READ_TOOLS = [instagramAccount, instagramMediaList, instagramMedia, instagramComments, instagramAccountInsights, instagramMediaInsights, instagramStories, instagramTags];
