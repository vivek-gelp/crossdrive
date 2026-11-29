/**
 * Read tools of the Postiz service: channels, customers, posts (with the platform's error text for failed ones and the
 * public URL of published ones), one post, a channel's posting rules and settings schema, its next free slot, the media
 * library and analytics. Every request is a GET to the label's own Postiz host.
 */
import { z } from "zod";
import { readTool } from "../types";
import { call, channelArg, channelRules, checkChannels, customerArg, findPost, listChannels, listPosts, postIdArg, shapePost, type PostState } from "./api";

const isoDate = z
  .string()
  .trim()
  .refine((v) => Number.isFinite(Date.parse(v)), "a date or ISO-8601 time, e.g. 2026-12-01 or 2026-12-01T00:00:00Z");

export const postizChannels = readTool({
  name: "postiz_channels",
  title: "Channels",
  description:
    "The social accounts (Postiz calls them channels or integrations) connected in this label's Postiz organisation: id, platform (linkedin-page, x, instagram, ...), name, handle, the customer (company) it is grouped under, and whether it is disabled or must be reconnected in Postiz. Use the id in the other postiz_* tools.",
  input: { customer: customerArg.optional().describe("Only channels of this customer (from postiz_customers)") },
  async run({ api }, a) {
    const channels = await listChannels(api, a.customer);
    return { count: channels.length, channels };
  },
});

export const postizCustomers = readTool({
  name: "postiz_customers",
  title: "Customers (companies)",
  description: "Postiz customers of this organisation: the groups channels are sorted into, usually one per company or brand. Filter postiz_channels and postiz_posts by their id.",
  input: {},
  async run({ api }) {
    const rows = await call<unknown>(api, "GET", "groups");
    const customers = (Array.isArray(rows) ? rows : []).map((r) => ({ id: String((r as { id?: unknown }).id ?? ""), name: String((r as { name?: unknown }).name ?? "") }));
    return { count: customers.length, customers };
  },
});

const STATES = ["QUEUE", "PUBLISHED", "ERROR", "DRAFT"] as const;

export const postizPosts = readTool({
  name: "postiz_posts",
  title: "Posts in a date range",
  description:
    "Posts in Postiz between two dates (default: 7 days back to 30 days ahead, at most 120 days at once), optionally only one state (QUEUE = scheduled, PUBLISHED, ERROR = failed, DRAFT), customer or channel. Failed posts carry the platform's error, published ones their public URL. Text is shortened to 500 characters; postiz_post shows one in full.",
  input: {
    from: isoDate.optional().describe("Start (date or ISO time, UTC); default 7 days ago"),
    to: isoDate.optional().describe("End (date or ISO time, UTC); default 30 days ahead"),
    state: z.enum(STATES).optional().describe("Only this state: QUEUE (scheduled), PUBLISHED, ERROR (failed) or DRAFT"),
    customer: customerArg.optional(),
    channel: channelArg.optional().describe("Only this channel"),
    limit: z.number().int().min(1).max(200).default(50).describe("At most this many posts (earliest first)"),
  },
  pagingHint: "Narrow the dates, or pass state, channel or customer.",
  async run({ api }, a) {
    const from = a.from ? new Date(a.from) : new Date(Date.now() - 7 * 86_400_000);
    const to = a.to ? new Date(a.to) : new Date(Date.now() + 30 * 86_400_000);
    if (to <= from) throw new Error("to must be after from.");
    if (to.getTime() - from.getTime() > 120 * 86_400_000) throw new Error("At most 120 days at once; narrow from/to.");
    let rows = (await listPosts(api, from, to, a.customer)).map((p) => shapePost(p, 500));
    if (a.state) rows = rows.filter((p) => p.state === (a.state as PostState));
    if (a.channel) rows = rows.filter((p) => p.channel.id === a.channel);
    rows.sort((x, y) => x.publishDate.localeCompare(y.publishDate));
    const posts = rows.slice(0, a.limit);
    return { from: from.toISOString(), to: to.toISOString(), count: posts.length, ...(rows.length > posts.length ? { more: rows.length - posts.length, hint: "Narrow the dates or filter." } : {}), posts };
  },
});

export const postizPost = readTool({
  name: "postiz_post",
  title: "One post",
  description:
    "One Postiz post by id: state, publish time, channel, the full text, its platform settings, the platform's error (failed) or public URL (published). The public API finds posts by date, so it searches 90 days back to 400 days ahead unless from/to are given.",
  input: { postId: postIdArg, from: isoDate.optional().describe("Search from (default 90 days ago)"), to: isoDate.optional().describe("Search to (default 400 days ahead)") },
  async run({ api }, a) {
    return shapePost(await findPost(api, a.postId, { from: a.from, to: a.to }), 20_000, true);
  },
});

export const postizChannelRules = readTool({
  name: "postiz_channel_rules",
  title: "Posting rules of a channel",
  description:
    "What a channel accepts before writing for it: the platform's posting rules in words, the maximum text length, and the JSON schema of its platform settings (pass them as settings in postiz_post_schedule or postiz_post_draft; required ones must be given). Read this for every platform before preparing a post.",
  input: { channel: channelArg },
  async run({ api }, a) {
    const [c] = await checkChannels(api, [a.channel]);
    return { channel: c, ...(await channelRules(api, a.channel)) };
  },
});

export const postizNextSlot = readTool({
  name: "postiz_next_slot",
  title: "Next free slot",
  description: "The next free posting time Postiz suggests for a channel (from the channel's time slots and what is already planned). when=\"next_slot\" in postiz_post_schedule uses the same answer.",
  input: { channel: channelArg },
  async run({ api }, a) {
    const [c] = await checkChannels(api, [a.channel]);
    const r = await call<{ date?: unknown }>(api, "GET", `find-slot/${encodeURIComponent(a.channel)}`);
    return { channel: c, next: typeof r?.date === "string" ? r.date : null };
  },
});

export const postizMedia = readTool({
  name: "postiz_media",
  title: "Media library",
  description: "Files in this organisation's Postiz media library, newest first, 18 per page: id, name, URL and date. Pass ids as mediaIds when preparing a post.",
  input: { page: z.number().int().min(1).max(1000).default(1), search: z.string().trim().max(100).optional().describe("Filter on the original file name") },
  async run({ api }, a) {
    const r = await call<{ pages?: unknown; results?: unknown }>(api, "GET", "media", { query: { page: a.page, search: a.search || undefined } });
    const results = (Array.isArray(r?.results) ? r.results : []).map((m) => {
      const o = m as Record<string, unknown>;
      return { id: String(o.id ?? ""), name: String(o.originalName ?? o.name ?? ""), url: String(o.path ?? ""), createdAt: String(o.createdAt ?? "") };
    });
    const pages = typeof r?.pages === "number" ? r.pages : 1;
    return { page: a.page, pages, media: results, ...(a.page < pages ? { next: a.page + 1 } : {}) };
  },
});

const days = z.enum(["7", "30", "90"]).default("30").describe("Days to look back: 7, 30 or 90");
const RATE = " Postiz limits API calls per hour (its API reference states 30 an hour for the public API in places); call this sparingly and not in loops.";

function shapeMetrics(rows: unknown) {
  return (Array.isArray(rows) ? rows : []).map((m) => {
    const o = m as Record<string, unknown>;
    const data = Array.isArray(o.data) ? (o.data as Record<string, unknown>[]) : [];
    return {
      metric: String(o.label ?? ""),
      ...(o.total !== undefined ? { total: o.total } : {}),
      ...(typeof o.percentageChange === "number" ? { change: o.percentageChange } : {}),
      points: data.slice(-90).map((d) => ({ date: String(d.date ?? ""), value: d.total })),
    };
  });
}

export const postizChannelAnalytics = readTool({
  name: "postiz_channel_analytics",
  title: "Channel analytics",
  description: `Metrics Postiz collects for a channel over 7, 30 or 90 days (followers, impressions, engagement; which ones depends on the platform).${RATE}`,
  input: { channel: channelArg, days },
  async run({ api }, a) {
    const [c] = await checkChannels(api, [a.channel]);
    return { channel: c, days: Number(a.days), metrics: shapeMetrics(await call(api, "GET", `analytics/${encodeURIComponent(a.channel)}`, { query: { date: a.days } })) };
  },
});

export const postizPostAnalytics = readTool({
  name: "postiz_post_analytics",
  title: "Post analytics",
  description: `Metrics of one published post (likes, comments, shares, impressions; depends on the platform) over 7, 30 or 90 days.${RATE}`,
  input: { postId: postIdArg, days },
  async run({ api }, a) {
    return { postId: a.postId, days: Number(a.days), metrics: shapeMetrics(await call(api, "GET", `analytics/post/${encodeURIComponent(a.postId)}`, { query: { date: a.days } })) };
  },
});

export const POSTIZ_READ_TOOLS = [postizChannels, postizCustomers, postizPosts, postizPost, postizChannelRules, postizNextSlot, postizMedia, postizChannelAnalytics, postizPostAnalytics];
