/**
 * Read tools of the Facebook Pages service: the bound Page, its published and scheduled posts, one post with counts,
 * comments with replies, Page and post insights. Every call is scoped to the label's one Page and uses a Page access
 * token (see api.ts). Insights metrics are limited to ones Meta lists as current for v27.0 (the impressions family was
 * removed on 2025-11-15; page_media_view and post_media_view replace it).
 * https://developers.facebook.com/docs/graph-api/reference/insights
 */
import { z } from "zod";
import { readTool } from "../types";
import { assertOwnPost, FB, pageAccess, pageLabel, POST_FIELDS, postIdArg, unixToIso, type FbPost } from "./api";
import { cap, dayArg, dayRange, graph, nextCursor, summaryCount, type Obj, type Paged } from "./graph";

const limitArg = (max: number, d: number) => z.number().int().min(1).max(max).default(d);
const afterArg = z.string().max(500).optional().describe("Cursor from the previous call's next");

function shapePost(p: FbPost) {
  return {
    id: p.id,
    message: cap(p.message),
    created: p.created_time ?? null,
    permalink: p.permalink_url ?? null,
    type: p.status_type ?? null,
    reactions: summaryCount(p.reactions),
    comments: summaryCount(p.comments),
    shares: p.shares?.count ?? 0,
  };
}

export const facebookPage = readTool({
  name: "facebook_page",
  title: "Page details",
  description: "The Facebook Page this label is bound to: name, username, category, about, website, link, followers and likes.",
  input: {},
  async run(ctx) {
    const page = await pageAccess(ctx);
    const p = await graph<Obj>(ctx.api, FB, page.id, { query: { fields: "id,name,username,category,about,website,link,followers_count,fan_count" }, token: page.token, need: "pages_read_engagement", what: "the Page's details" });
    return {
      id: p.id,
      name: p.name ?? null,
      username: p.username ?? null,
      category: p.category ?? null,
      about: cap(p.about, 500),
      website: p.website ?? null,
      link: p.link ?? null,
      followers: p.followers_count ?? null,
      likes: p.fan_count ?? null,
    };
  },
});

export const facebookPosts = readTool({
  name: "facebook_posts",
  title: "Published posts",
  description: "The Page's published posts, newest first: text, date, permalink, reaction, comment and share counts. Pass next as after for more.",
  input: { limit: limitArg(100, 25), after: afterArg },
  pagingHint: "Use a smaller limit and follow next.",
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    const r = await graph<Paged<FbPost>>(ctx.api, FB, `${page.id}/published_posts`, { query: { fields: POST_FIELDS, limit: a.limit, after: a.after }, token: page.token, need: "pages_read_engagement", what: "the Page's posts" });
    return { page: pageLabel(page), posts: (r.data ?? []).map(shapePost), next: nextCursor(r) };
  },
});

export const facebookScheduledPosts = readTool({
  name: "facebook_scheduled_posts",
  title: "Scheduled posts",
  description: "Posts scheduled on the Page and not yet published (including ones created with facebook_post_create schedule=...): text, scheduled time, id. They can also be seen and cancelled in Meta Business Suite, Planner.",
  input: { limit: limitArg(100, 25), after: afterArg },
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    const r = await graph<Paged<FbPost>>(ctx.api, FB, `${page.id}/scheduled_posts`, {
      query: { fields: "id,message,created_time,scheduled_publish_time,is_published,permalink_url", limit: a.limit, after: a.after },
      token: page.token,
      need: "pages_read_engagement",
      what: "the Page's scheduled posts",
    });
    return {
      page: pageLabel(page),
      posts: (r.data ?? []).map((p) => ({ id: p.id, message: cap(p.message), created: p.created_time ?? null, scheduledFor: unixToIso(p.scheduled_publish_time), published: p.is_published ?? false })),
      next: nextCursor(r),
    };
  },
});

export const facebookPost = readTool({
  name: "facebook_post",
  title: "One post",
  description: "One post of the Page by id: text, dates, permalink, whether it is published or scheduled, reaction, comment and share counts.",
  input: { postId: postIdArg },
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    assertOwnPost(page, a.postId);
    const p = await graph<FbPost>(ctx.api, FB, a.postId, { query: { fields: `${POST_FIELDS},updated_time,is_published,scheduled_publish_time` }, token: page.token, need: "pages_read_engagement", what: `post ${a.postId}` });
    return { ...shapePost(p), updated: p.updated_time ?? null, published: p.is_published ?? null, scheduledFor: unixToIso(p.scheduled_publish_time) };
  },
});

interface FbComment {
  id: string;
  message?: string;
  from?: { id?: string; name?: string };
  created_time?: string;
  like_count?: number;
  comment_count?: number;
  is_hidden?: boolean;
  can_hide?: boolean;
  can_comment?: boolean;
  permalink_url?: string;
  comments?: Paged<FbComment>;
}

const COMMENT_FIELDS = "id,message,from{id,name},created_time,like_count,comment_count,is_hidden,can_hide,can_comment,permalink_url";

function shapeComment(c: FbComment) {
  return {
    id: c.id,
    from: c.from ? { id: c.from.id ?? null, name: c.from.name ?? null } : null,
    message: cap(c.message, 1500),
    created: c.created_time ?? null,
    likes: c.like_count ?? 0,
    replyCount: c.comment_count ?? 0,
    hidden: c.is_hidden ?? false,
    canHide: c.can_hide ?? null,
    canReply: c.can_comment ?? null,
    permalink: c.permalink_url ?? null,
  };
}

export const facebookComments = readTool({
  name: "facebook_comments",
  title: "Comments on a post",
  description: "Top-level comments on one of the Page's posts, oldest first, each with up to `replies` replies: author, text, date, likes, hidden state. Pass next as after for more.",
  input: { postId: postIdArg, limit: limitArg(100, 25), replies: z.number().int().min(0).max(25).default(5).describe("Replies to include per comment"), after: afterArg },
  pagingHint: "Use a smaller limit or fewer replies and follow next.",
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    assertOwnPost(page, a.postId);
    const fields = a.replies > 0 ? `${COMMENT_FIELDS},comments.limit(${a.replies}){${COMMENT_FIELDS}}` : COMMENT_FIELDS;
    const r = await graph<Paged<FbComment>>(ctx.api, FB, `${a.postId}/comments`, {
      query: { fields, filter: "toplevel", limit: a.limit, after: a.after },
      token: page.token,
      need: "pages_read_engagement, pages_read_user_content",
      what: `comments on ${a.postId}`,
    });
    return {
      postId: a.postId,
      comments: (r.data ?? []).map((c) => ({ ...shapeComment(c), replies: (c.comments?.data ?? []).map(shapeComment), moreReplies: nextCursor(c.comments ?? {}) !== null })),
      next: nextCursor(r),
    };
  },
});

/** Page metrics Meta lists as current (v27.0), with the periods each accepts. */
export const PAGE_METRICS = {
  page_media_view: ["day", "week", "days_28"],
  page_total_media_view_unique: ["day", "week", "days_28"],
  page_post_engagements: ["day", "week", "days_28"],
  page_follows: ["day"],
  page_daily_follows_unique: ["day", "week", "days_28"],
  page_daily_unfollows_unique: ["day", "week", "days_28"],
  page_views_total: ["day", "week", "days_28"],
  page_total_actions: ["day", "week", "days_28"],
  page_video_views: ["day", "week", "days_28"],
  page_actions_post_reactions_total: ["day"],
} as const;
type PageMetric = keyof typeof PAGE_METRICS;
const PAGE_METRIC_NAMES = Object.keys(PAGE_METRICS) as [PageMetric, ...PageMetric[]];
const DEFAULT_PAGE_METRICS: PageMetric[] = ["page_media_view", "page_total_media_view_unique", "page_post_engagements", "page_daily_follows_unique", "page_daily_unfollows_unique", "page_views_total"];

interface Insight {
  name: string;
  period?: string;
  title?: string;
  values?: { value: unknown; end_time?: string }[];
}

export const facebookPageInsights = readTool({
  name: "facebook_page_insights",
  title: "Page insights",
  description: `Page metrics for a date range (at most 90 days, Meta keeps two years): views of the Page's content (page_media_view, page_total_media_view_unique = people reached), engagement, follows and unfollows, Page views, actions, video views. Default metrics: ${DEFAULT_PAGE_METRICS.join(", ")}. Metrics that only support period day are always asked per day. Needs at least 100 followers. Data can lag up to two days.`,
  input: {
    since: z.string().regex(dayArg).describe("First day, YYYY-MM-DD (UTC)"),
    until: z.string().regex(dayArg).describe("Last day, YYYY-MM-DD (UTC), inclusive"),
    metrics: z.array(z.enum(PAGE_METRIC_NAMES)).min(1).max(10).optional().describe("Metrics to fetch (default: views, reach, engagement, follows, unfollows, Page views)"),
    period: z.enum(["day", "week", "days_28"]).default("day"),
  },
  async run(ctx, a) {
    const range = dayRange(a.since, a.until, 90);
    const page = await pageAccess(ctx);
    const wanted = a.metrics ?? DEFAULT_PAGE_METRICS;
    const groups = new Map<string, PageMetric[]>();
    for (const m of wanted) {
      const period = (PAGE_METRICS[m] as readonly string[]).includes(a.period) ? a.period : "day";
      groups.set(period, [...(groups.get(period) ?? []), m]);
    }
    const out: { metric: string; period: string; title: string | null; values: { end: string | null; value: unknown }[] }[] = [];
    for (const [period, metrics] of groups) {
      const r = await graph<Paged<Insight>>(ctx.api, FB, `${page.id}/insights`, {
        query: { metric: metrics.join(","), period, since: range.since, until: range.until },
        token: page.token,
        need: "read_insights, pages_read_engagement",
        what: "Page insights",
      });
      for (const i of r.data ?? []) out.push({ metric: i.name, period: i.period ?? period, title: i.title ?? null, values: (i.values ?? []).map((v) => ({ end: v.end_time ?? null, value: v.value })) });
    }
    return { page: pageLabel(page), since: a.since, until: a.until, metrics: out };
  },
});

export const POST_METRICS = ["post_media_view", "post_total_media_view_unique", "post_clicks", "post_reactions_by_type_total", "post_video_views", "post_video_avg_time_watched"] as const;
const DEFAULT_POST_METRICS = ["post_media_view", "post_total_media_view_unique", "post_clicks", "post_reactions_by_type_total"] as const;

export const facebookPostInsights = readTool({
  name: "facebook_post_insights",
  title: "Post insights",
  description: `Lifetime metrics of one published post: views (post_media_view), people reached (post_total_media_view_unique), clicks, reactions by type; for videos also post_video_views and post_video_avg_time_watched. Default: ${DEFAULT_POST_METRICS.join(", ")}. Shared posts, posts the Page was tagged in and non-public posts have no insights.`,
  input: { postId: postIdArg, metrics: z.array(z.enum(POST_METRICS)).min(1).max(6).optional() },
  async run(ctx, a) {
    const page = await pageAccess(ctx);
    assertOwnPost(page, a.postId);
    const r = await graph<Paged<Insight>>(ctx.api, FB, `${a.postId}/insights`, {
      query: { metric: (a.metrics ?? DEFAULT_POST_METRICS).join(","), period: "lifetime" },
      token: page.token,
      need: "read_insights, pages_read_engagement",
      what: `insights of post ${a.postId}`,
    });
    return { postId: a.postId, metrics: (r.data ?? []).map((i) => ({ metric: i.name, title: i.title ?? null, value: i.values?.[0]?.value ?? null })) };
  },
});

export const FACEBOOK_READ_TOOLS = [facebookPage, facebookPosts, facebookScheduledPosts, facebookPost, facebookComments, facebookPageInsights, facebookPostInsights];
