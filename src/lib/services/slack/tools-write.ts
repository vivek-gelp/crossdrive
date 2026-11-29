/**
 * Write tools of the Slack service: post, schedule, react. Deliberately absent: editing or deleting messages, file
 * uploads, inviting or removing people, creating or archiving channels, reminders (Slack retired the reminders API
 * methods), admin and workspace settings. Broadcasts (@channel, @here, @everyone, user groups) are refused in plan()
 * unless allowBroadcast is true. Audit entries carry the conversation and message ts, never the text.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";
import { writeTool } from "../types";
import { channelArg, conversationLabel, findMessage, getConversation, hasBroadcast, kindFromIdentity, MAX_POST_CHARS, slackGet, slackPost, timeArg, toSlackTs, tsArg, tsToIso } from "./api";

type Obj = Record<string, unknown>;

const text = z.string().min(1).max(MAX_POST_CHARS).describe("Message text; Slack mrkdwn (*bold*, _italic_, <@U123> mentions) unless format=plain");
const format = z.enum(["mrkdwn", "plain"]).default("mrkdwn");
const allowBroadcast = z.boolean().default(false).describe("Must be true to post @channel, @here, @everyone or a user-group mention");
const threadTs = tsArg.optional().describe("Reply in the thread of this message (its ts)");

export const MAX_SCHEDULE_DAYS = 120;

/** Checks shared by post and schedule. Returns the conversation and a readable label for it. */
async function checkTarget(api: ServiceApi, a: { channel: string; text: string; allowBroadcast: boolean; threadTs?: string }) {
  if (hasBroadcast(a.text) && !a.allowBroadcast) {
    throw new Error("The text mentions @channel, @here, @everyone or a user group, which notifies many people. Remove the mention, or pass allowBroadcast=true if the person asked for it. Nothing was sent.");
  }
  const c = await getConversation(api, a.channel);
  const where = conversationLabel(c);
  if (c.is_archived) throw new Error(`${where} is archived; nothing can be posted there.`);
  if (a.threadTs) await findMessage(api, a.channel, a.threadTs);
  const warning = c.is_member === false && !c.is_im && !c.is_mpim ? `The token is not a member of ${where}; Slack will refuse unless the app is invited (/invite @your-app).` : undefined;
  return { c, where, warning };
}

async function permalink(api: ServiceApi, channel: string, ts: string): Promise<string | null> {
  try {
    return (await slackGet<{ permalink: string }>(api, "chat.getPermalink", { channel, message_ts: ts })).permalink;
  } catch {
    return null;
  }
}

async function nameOf(api: ServiceApi, channel: string): Promise<string> {
  try {
    return conversationLabel(await getConversation(api, channel));
  } catch {
    return channel;
  }
}

export const slackMessagePost = writeTool({
  name: "slack_message_post",
  title: "Post a message",
  description:
    "Post a message to a channel or DM (conversation id from slack_conversations), or reply in a thread with threadTs. It appears as the token's user (user token) or as the app (bot token). @channel/@here/@everyone and user-group mentions are refused unless allowBroadcast=true. Messages cannot be edited or deleted through Crossdrive; prefer slack_message_schedule when the person may want to cancel.",
  input: { channel: channelArg, text, format, threadTs, allowBroadcast },
  publishes: true,
  nativeSchedule: true,
  async plan({ api }, a) {
    const t = await checkTarget(api, a);
    return {
      summary: `Post a message (${a.text.length} characters) to ${t.where}${a.threadTs ? ` in the thread of ${a.threadTs}` : ""}.`,
      ...(t.warning ? { details: { warning: t.warning } } : {}),
    };
  },
  async run({ api }, a) {
    const r = await slackPost<{ channel: string; ts: string }>(api, "chat.postMessage", { channel: a.channel, text: a.text, mrkdwn: a.format === "mrkdwn", ...(a.threadTs ? { thread_ts: a.threadTs } : {}) }, { context: a.channel });
    return { channel: r.channel, where: await nameOf(api, r.channel), ts: r.ts, threadTs: a.threadTs ?? null, permalink: await permalink(api, r.channel, r.ts) };
  },
  audit: (a, r) => ({ target: `${r.where}@${r.ts}`, summary: a.threadTs ? `replied in thread ${a.threadTs}` : "posted a message" }),
});

function postAtSeconds(v: string): number {
  return Math.floor(Number(toSlackTs(v)));
}

export const slackMessageSchedule = writeTool({
  name: "slack_message_schedule",
  title: "Schedule a message",
  description:
    `Schedule a message for a later time (at least 1 minute, at most ${MAX_SCHEDULE_DAYS} days ahead), so the person can still change or cancel it in Slack before it is sent. Needs a user token (xoxp-): a bot's scheduled messages are not shown to anyone in Slack. Same broadcast rule as slack_message_post.`,
  input: { channel: channelArg, text, postAt: timeArg.describe("When to send: ISO 8601 with time zone (2026-12-01T09:00:00+05:30) or Unix seconds"), format, threadTs, allowBroadcast },
  publishes: true,
  nativeSchedule: true,
  async plan({ api, identity }, a) {
    if (kindFromIdentity(identity) === "bot") {
      throw new Error("slack_message_schedule needs a user token (xoxp-): a message scheduled with a bot token does not appear in anyone's Slack, so nobody could cancel it there. Use slack_message_post, or connect a user token. Nothing was scheduled.");
    }
    const at = postAtSeconds(a.postAt);
    const now = Date.now() / 1000;
    if (!(at >= now + 60)) throw new Error(`postAt ${new Date(at * 1000).toISOString()} is not at least a minute in the future; nothing was scheduled.`);
    if (at > now + MAX_SCHEDULE_DAYS * 86400) throw new Error(`Slack schedules at most ${MAX_SCHEDULE_DAYS} days ahead; nothing was scheduled.`);
    const t = await checkTarget(api, a);
    return {
      summary: `Schedule a message (${a.text.length} characters) to ${t.where}${a.threadTs ? ` in the thread of ${a.threadTs}` : ""} for ${new Date(at * 1000).toISOString()}.`,
      ...(t.warning ? { details: { warning: t.warning } } : {}),
    };
  },
  async run({ api }, a) {
    const r = await slackPost<{ channel: string; scheduled_message_id: string; post_at: number | string }>(
      api,
      "chat.scheduleMessage",
      { channel: a.channel, text: a.text, post_at: postAtSeconds(a.postAt), mrkdwn: a.format === "mrkdwn", ...(a.threadTs ? { thread_ts: a.threadTs } : {}) },
      { context: a.channel },
    );
    return {
      channel: r.channel,
      where: await nameOf(api, r.channel),
      scheduledMessageId: r.scheduled_message_id,
      postAt: tsToIso(r.post_at),
      note: "Scheduled, not sent yet. The person can see, edit, reschedule or cancel it in Slack under the conversation's scheduled messages (Drafts & sent, Scheduled) until it is sent. Crossdrive cannot cancel it.",
    };
  },
  audit: (_a, r) => ({ target: `${r.where} scheduled ${r.scheduledMessageId}`, summary: `scheduled a message for ${String(r.postAt)}` }),
});

export const slackReactionAdd = writeTool({
  name: "slack_reaction_add",
  title: "Add a reaction",
  description: "Add an emoji reaction (e.g. white_check_mark, eyes, thumbsup) to a message, as the token's user or app. Adding one that is already there changes nothing.",
  input: {
    channel: channelArg,
    ts: tsArg,
    name: z
      .string()
      .min(1)
      .max(100)
      .transform((s) => s.replace(/^:|:$/g, ""))
      .refine((s) => /^[a-z0-9_+'-]{1,100}(::skin-tone-[2-6])?$/.test(s), "emoji name such as thumbsup or white_check_mark"),
  },
  idempotent: true,
  async plan({ api }, a) {
    const c = await getConversation(api, a.channel);
    const m = await findMessage(api, a.channel, a.ts);
    const existing = Array.isArray(m.reactions) ? (m.reactions as Obj[]).find((r) => r.name === a.name) : undefined;
    return `Add :${a.name}: to message ${a.ts} in ${conversationLabel(c)}${existing ? ` (it already has ${String(existing.count)})` : ""}.`;
  },
  async run({ api }, a) {
    const r = await slackPost(api, "reactions.add", { channel: a.channel, timestamp: a.ts, name: a.name }, { context: a.channel, accept: ["already_reacted"] });
    return { channel: a.channel, ts: a.ts, name: a.name, added: r.ok === true, ...(r.ok === true ? {} : { note: "This reaction was already there; nothing changed." }) };
  },
  audit: (a, r) => ({ target: `${a.channel}@${a.ts}`, summary: r.added ? `added :${a.name}:` : `:${a.name}: was already there` }),
});

export const SLACK_WRITE_TOOLS = [slackMessagePost, slackMessageSchedule, slackReactionAdd];
