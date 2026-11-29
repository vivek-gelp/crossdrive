/**
 * Write tools of the Postiz service. Crossdrive sits in front of the owner's self-hosted Postiz: the assistant
 * prepares, the owner approves on /outbox ("Ask me first"), and only then does Crossdrive hand the post to Postiz,
 * which publishes it at the scheduled time. There is deliberately no way to publish immediately: posts are created
 * with type "schedule" (at least 5 minutes ahead) or "draft", checked again at approval and once more right before
 * the request (createPosts in api.ts refuses any other type).
 *
 * Absent on purpose: deleting posts, channels or media; type "now"; connecting or disconnecting channels; AI
 * generation and clipping; provider tools (integration-trigger); organisation and user management.
 * Audit entries carry post ids, channel names and platforms and the time, never the text.
 */
import { z } from "zod";
import { mediaUrlArg } from "../args";
import type { ServiceApi } from "../http";
import { writeTool } from "../types";
import {
  call,
  channelArg,
  channelRules,
  channelWords,
  checkChannels,
  createBody,
  createPosts,
  findPost,
  MAX_CHANNELS,
  MAX_TEXT,
  MIN_LEAD_MS,
  mediaIdArg,
  mediaRef,
  postIdArg,
  PostizError,
  resolveWhen,
  settingsProblems,
  whenArg,
  type Channel,
  type ChannelPost,
  type CreateKind,
  type MediaRef,
} from "./api";

type Obj = Record<string, unknown>;

const text = z.string().min(1).max(MAX_TEXT);
const postsArg = z
  .array(
    z
      .object({
        channel: channelArg,
        text: text.describe("The post for this channel, as plain text. **bold**, __underline__, lines starting with # / ## / ### (headings) and - (list items) become Postiz formatting; everything else is sent as literal text"),
        thread: z.array(text).max(10).default([]).describe("Follow-up parts: a thread on X, Threads and Bluesky; comments under the post on LinkedIn and Facebook"),
        settings: z.record(z.string(), z.unknown()).optional().describe("Platform settings for this channel, checked against postiz_channel_rules (e.g. YouTube title, Pinterest board); __type is set for you"),
      })
      .strict(),
  )
  .min(1)
  .max(MAX_CHANNELS)
  .describe(`One entry per channel (at most ${MAX_CHANNELS}): the same post on several platforms, each with its own text`);

const mediaIds = z.array(mediaIdArg).max(10).default([]).describe("Media from the Postiz library (postiz_media, postiz_media_import) attached to every channel's post");
const shortLink = z.boolean().default(false).describe("Let Postiz shorten links (needs a short-link provider configured in Postiz)");

const createInput = { posts: postsArg, when: whenArg, mediaIds, shortLink };
type CreateArgs = { posts: { channel: string; text: string; thread: string[]; settings?: Obj }[]; when: string; mediaIds: string[]; shortLink: boolean };

interface Prepared {
  at: Date;
  source: "given" | "next_slot";
  posts: ChannelPost[];
  media: MediaRef[];
}

/** Every check of a create call, read-only. plan() runs it, and run() runs it again (approval may come days later). */
async function prepare(api: ServiceApi, a: CreateArgs): Promise<Prepared> {
  const ids = a.posts.map((p) => p.channel);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new PostizError(`Channel ${dup} appears twice; give one entry per channel.`, 400);
  const channels = await checkChannels(api, ids);
  const posts: ChannelPost[] = [];
  for (const [i, p] of a.posts.entries()) {
    const channel = channels[i]!;
    const rules = await channelRules(api, channel.id);
    const settings = { ...(p.settings ?? {}) };
    if (settings.__type !== undefined && settings.__type !== channel.platform) throw new PostizError(`settings.__type "${String(settings.__type)}" does not match ${channelWords(channel)} (${channel.platform}); leave __type out.`, 400);
    delete settings.__type;
    const problems = settingsProblems(rules.settings, settings);
    if (problems.length) throw new PostizError(`Settings for ${channelWords(channel)}: ${problems.join("; ")}. See postiz_channel_rules. Nothing was sent.`, 400);
    if (rules.maxLength) {
      for (const [n, part] of [p.text, ...p.thread].entries()) {
        if (part.length > rules.maxLength) throw new PostizError(`${n === 0 ? "The text" : `Thread part ${n}`} for ${channelWords(channel)} has ${part.length} characters; this channel allows ${rules.maxLength}. Shorten it. Nothing was sent.`, 400);
      }
    }
    posts.push({ channel, text: p.text, thread: p.thread, settings });
  }
  const media: MediaRef[] = [];
  for (const id of a.mediaIds) media.push(await mediaRef(api, id));
  const { at, source } = await resolveWhen(api, a.when, ids[0]!);
  return { at, source, posts, media };
}

function describe(kind: CreateKind, p: Prepared): { summary: string; details: Obj } {
  const list = p.posts.map((x) => `${channelWords(x.channel)} (${x.text.length} characters${x.thread.length ? ` + ${x.thread.length} follow-up${x.thread.length === 1 ? "" : "s"}` : ""})`).join(", ");
  const when = `${p.at.toISOString()}${p.source === "next_slot" ? ` (next free slot of ${channelWords(p.posts[0]!.channel)}; worked out again at approval)` : ""}`;
  const media = p.media.length ? `, with ${p.media.length} media file${p.media.length === 1 ? "" : "s"}` : "";
  const summary =
    kind === "schedule"
      ? `Schedule ${p.posts.length} post${p.posts.length === 1 ? "" : "s"} in Postiz for ${when}${media}: ${list}. Postiz publishes at that time; nothing is published now. If approval comes after that time, it is refused: reject the item and plan again.`
      : `Create ${p.posts.length} draft${p.posts.length === 1 ? "" : "s"} in Postiz dated ${when}${media}: ${list}. Drafts appear in Postiz's calendar and are never published by themselves.`;
  return {
    summary,
    details: {
      publishAt: p.at.toISOString(),
      channels: p.posts.map((x) => ({ id: x.channel.id, platform: x.channel.platform, name: x.channel.name, ...(x.channel.customer ? { customer: x.channel.customer.name } : {}) })),
      mediaIds: p.media.map((m) => m.id),
    },
  };
}

async function create(api: ServiceApi, kind: CreateKind, a: CreateArgs) {
  const p = await prepare(api, a);
  const created = await createPosts(api, createBody(kind, p.at, p.posts, p.media, a.shortLink));
  const byChannel = new Map(p.posts.map((x) => [x.channel.id, x.channel] as const));
  return {
    kind,
    publishAt: p.at.toISOString(),
    posts: created.map((c) => {
      const ch: Channel | undefined = byChannel.get(c.integration);
      return { postId: c.postId, channel: c.integration, platform: ch?.platform ?? "", name: ch?.name ?? "" };
    }),
  };
}

const auditOf = (verb: string) => (_a: unknown, r: Awaited<ReturnType<typeof create>>) => ({
  target: r.posts.map((p) => p.postId).join(",").slice(0, 200) || "postiz",
  summary: `${verb} for ${r.publishAt}: ${r.posts.map((p) => `${p.platform} "${p.name}"`).join(", ")}`,
});

export const postizPostSchedule = writeTool({
  name: "postiz_post_schedule",
  title: "Schedule a post (one or more channels)",
  description:
    'Prepare one post for one or more channels (the cross-post: per-channel text, shared media, platform settings) and schedule it in Postiz for a time at least 5 minutes ahead, or when="next_slot". Postiz publishes at that time; Crossdrive never publishes immediately. Every channel must belong to this label\'s Postiz organisation. Read postiz_channel_rules first for each platform. On an "Ask me first" label the owner approves on /outbox; if that happens after the publish time, approval is refused and the post must be planned again.',
  input: createInput,
  publishes: true,
  nativeSchedule: true,
  async plan({ api }, a) {
    return describe("schedule", await prepare(api, a));
  },
  async run({ api }, a) {
    return create(api, "schedule", a);
  },
  audit: auditOf("scheduled"),
});

export const postizPostDraft = writeTool({
  name: "postiz_post_draft",
  title: "Create a draft",
  description:
    "Create the same kind of post as postiz_post_schedule as a Postiz draft: it appears in Postiz's calendar, dated at `when`, and is never published by itself. The owner can finish it in Postiz, or postiz_post_reschedule schedules it later.",
  input: createInput,
  async plan({ api }, a) {
    return describe("draft", await prepare(api, a));
  },
  async run({ api }, a) {
    return create(api, "draft", a);
  },
  audit: auditOf("created a draft"),
});

const windowArgs = {
  from: z.string().trim().optional().describe("Search from (date or ISO time; default 90 days ago)"),
  to: z.string().trim().optional().describe("Search to (default 400 days ahead)"),
};

/** The post, its channel (checked to be in this organisation) and its state. */
async function postFor(api: ServiceApi, a: { postId: string; from?: string; to?: string }) {
  const p = await findPost(api, a.postId, { from: a.from, to: a.to });
  const integ = (p.integration ?? {}) as Obj;
  const [channel] = await checkChannels(api, [String(integ.id ?? "")]);
  return { p, channel: channel!, state: String(p.state ?? ""), date: new Date(String(p.publishDate ?? "")) };
}

async function checkSchedulable(api: ServiceApi, a: { postId: string; from?: string; to?: string }) {
  const x = await postFor(api, a);
  if (x.state === "QUEUE") throw new PostizError(`Post ${a.postId} on ${channelWords(x.channel)} is already scheduled for ${x.date.toISOString()}.`, 409);
  if (x.state !== "DRAFT") throw new PostizError(`Post ${a.postId} is ${x.state.toLowerCase() || "in an unknown state"}; only drafts can be scheduled.`, 409);
  if (!(x.date.getTime() >= Date.now() + MIN_LEAD_MS)) {
    throw new PostizError(
      `Post ${a.postId} is dated ${Number.isFinite(x.date.getTime()) ? x.date.toISOString() : "with no valid date"}, which has passed or is under 5 minutes away. Postiz keeps a draft's stored date when it is scheduled, so it would publish at once; Crossdrive refuses. Change the date in Postiz first, or prepare a new post with postiz_post_schedule. Nothing was changed.`,
      409,
    );
  }
  return x;
}

export const postizPostReschedule = writeTool({
  name: "postiz_post_reschedule",
  title: "Schedule a draft",
  description:
    "Turn a Postiz draft into a scheduled post at the date it already has in Postiz (the public API keeps the stored date). Refused when that date has passed or is under 5 minutes away, also when the owner approves later. To publish at another time, change the date in Postiz or prepare a new post with postiz_post_schedule.",
  input: { postId: postIdArg, ...windowArgs },
  publishes: true,
  nativeSchedule: true,
  idempotent: true,
  async plan({ api }, a) {
    const x = await checkSchedulable(api, a);
    return { summary: `Schedule draft ${a.postId} on ${channelWords(x.channel)} for ${x.date.toISOString()} (its date in Postiz). If approval comes after that time, it is refused.`, details: { publishAt: x.date.toISOString(), channel: x.channel.id } };
  },
  async run({ api }, a) {
    const x = await checkSchedulable(api, a);
    const r = await call<Obj>(api, "PUT", `posts/${encodeURIComponent(a.postId)}/status`, { json: { status: "schedule" } });
    return { postId: a.postId, state: String(r?.state ?? "QUEUE"), publishAt: x.date.toISOString(), channel: x.channel.id, platform: x.channel.platform, name: x.channel.name };
  },
  audit: (_a, r) => ({ target: r.postId, summary: `scheduled draft for ${r.publishAt}: ${r.platform} "${r.name}"` }),
});

async function checkUnschedulable(api: ServiceApi, a: { postId: string; from?: string; to?: string }) {
  const x = await postFor(api, a);
  if (x.state !== "QUEUE") throw new PostizError(`Post ${a.postId} is ${x.state.toLowerCase() || "in an unknown state"}; only scheduled posts can be moved back to drafts.`, 409);
  return x;
}

export const postizPostUnschedule = writeTool({
  name: "postiz_post_unschedule",
  title: "Unschedule (back to draft)",
  description: "Move a scheduled Postiz post back to a draft: Postiz stops its publishing workflow and keeps the text and date. Reversible with postiz_post_reschedule while the date is still ahead.",
  input: { postId: postIdArg, ...windowArgs },
  idempotent: true,
  async plan({ api }, a) {
    const x = await checkUnschedulable(api, a);
    return `Move post ${a.postId} on ${channelWords(x.channel)} (scheduled for ${x.date.toISOString()}) back to a draft; it will not be published.`;
  },
  async run({ api }, a) {
    const x = await checkUnschedulable(api, a);
    const r = await call<Obj>(api, "PUT", `posts/${encodeURIComponent(a.postId)}/status`, { json: { status: "draft" } });
    return { postId: a.postId, state: String(r?.state ?? "DRAFT"), channel: x.channel.id, platform: x.channel.platform, name: x.channel.name };
  },
  audit: (_a, r) => ({ target: r.postId, summary: `moved back to draft: ${r.platform} "${r.name}"` }),
});

let pollDelayMs = 3000;
const POLL_TRIES = 5;
/** Test seam: the wait between two status checks of an adjusted upload. */
export function setPostizPollDelay(ms: number | undefined): void {
  pollDelayMs = ms ?? 3000;
}

export const postizMediaImport = writeTool({
  name: "postiz_media_import",
  title: "Import media by URL",
  description:
    "Ask Postiz to download a file into this organisation's media library from an https URL the user gave you (Postiz fetches it; Crossdrive never does). adjust=true lets Postiz resize and re-encode it for the platforms; the call then waits up to about 15 seconds for that to finish. Use the returned id in mediaIds. Postiz may only accept some domains (RESTRICT_UPLOAD_DOMAINS on the server).",
  input: { url: mediaUrlArg("Image or video URL"), adjust: z.boolean().default(false).describe("Let Postiz scale and re-encode the file for the platforms' limits") },
  async plan(_ctx, a) {
    return `Ask Postiz to download the file at ${new URL(a.url).hostname} into the media library${a.adjust ? " and adjust it for the platforms" : ""}. Crossdrive does not fetch it.`;
  },
  async run({ api }, a) {
    const m = await call<Obj>(api, "POST", "upload-from-url", { json: { url: a.url, adjust: a.adjust } });
    const id = String(m?.id ?? "");
    let status = String(m?.status ?? "ready");
    let path = String(m?.path ?? "");
    let warning: string | undefined;
    for (let i = 0; status === "processing" && i < POLL_TRIES; i++) {
      await new Promise((r) => setTimeout(r, pollDelayMs));
      const s = await call<Obj>(api, "GET", `media/${encodeURIComponent(id)}/status`);
      status = String(s?.status ?? status);
      if (typeof s?.path === "string") path = s.path;
      if (typeof s?.warning === "string") warning = s.warning.slice(0, 300);
      if (status === "failed") warning = typeof s?.error === "string" ? s.error.slice(0, 300) : "Postiz could not adjust the file.";
    }
    return {
      id,
      name: String(m?.name ?? ""),
      url: path,
      status,
      ...(warning ? { warning } : {}),
      ...(status === "processing" ? { note: "Postiz is still adjusting the file; postiz_post_schedule refuses it until it is ready. Try again in a minute." } : {}),
    };
  },
  audit: (a, r) => ({ target: r.id || "media", summary: `imported media from ${new URL(a.url).hostname} (${r.status})` }),
});

export const POSTIZ_WRITE_TOOLS = [postizPostSchedule, postizPostDraft, postizPostReschedule, postizPostUnschedule, postizMediaImport];
