/** Read tools of the Slack service. Every one runs with a client that may only GET. */
import { z } from "zod";
import { readTool } from "../types";
import {
  channelArg,
  cursorArg,
  getConversation,
  kindFromIdentity,
  pageLimit,
  pageOf,
  shapeConversation,
  shapeMessages,
  shapeUser,
  slackGet,
  timeArg,
  toSlackTs,
  tsArg,
  tsToIso,
  userIdArg,
  UserNames,
} from "./api";

type Obj = Record<string, unknown>;

const TYPES = { public: "public_channel", private: "private_channel", im: "im", mpim: "mpim" } as const;

export const slackConversations = readTool({
  name: "slack_conversations",
  title: "Channels and direct messages",
  description:
    "Conversations the token can see: public and private channels, direct messages (im) and group DMs (mpim), with ids, names, membership, topic and purpose. A bot token sees only conversations it was added to. Direct messages carry the other person's name.",
  input: {
    types: z.array(z.enum(["public", "private", "im", "mpim"])).min(1).max(4).optional().describe("Which kinds (default: all four)"),
    includeArchived: z.boolean().default(false),
    limit: pageLimit(100, 200),
    cursor: cursorArg,
  },
  pagingHint: "Use a smaller limit and follow nextCursor.",
  async run({ api }, a) {
    const types = (a.types ?? ["public", "private", "im", "mpim"]).map((t) => TYPES[t]).join(",");
    const r = await slackGet<{ channels: Obj[] }>(api, "conversations.list", { types, exclude_archived: !a.includeArchived, limit: a.limit, cursor: a.cursor });
    const names = await new UserNames(api).resolve(r.channels.map((c) => c.user).filter((u): u is string => typeof u === "string"));
    return { conversations: r.channels.map((c) => shapeConversation(c, names)), ...pageOf(r) };
  },
});

export const slackConversation = readTool({
  name: "slack_conversation",
  title: "One conversation",
  description: "Details of one channel or direct message: name, type, membership, archived, topic, purpose, member count.",
  input: { channel: channelArg },
  async run({ api }, a) {
    const c = await getConversation(api, a.channel);
    const names = await new UserNames(api).resolve([c.user, c.creator].filter((u): u is string => typeof u === "string"));
    return { ...shapeConversation(c, names), creator: typeof c.creator === "string" ? { id: c.creator, name: names[c.creator] ?? null } : null };
  },
});

export const slackHistory = readTool({
  name: "slack_history",
  title: "Messages of a conversation",
  description:
    "Top-level messages of a channel or DM, newest first, with user names resolved. Narrow with oldest/latest (ISO 8601 or a Slack ts). Messages with replyCount have a thread: read it with slack_thread. Long texts are cut (textTruncated).",
  input: {
    channel: channelArg,
    oldest: timeArg.optional().describe("Only messages after this time (ISO 8601 or ts)"),
    latest: timeArg.optional().describe("Only messages before this time (ISO 8601 or ts)"),
    limit: pageLimit(50, 200),
    cursor: cursorArg,
  },
  pagingHint: "Use a smaller limit, narrow oldest/latest, and follow nextCursor.",
  async run({ api }, a) {
    const r = await slackGet<{ messages: Obj[] }>(
      api,
      "conversations.history",
      { channel: a.channel, oldest: a.oldest ? toSlackTs(a.oldest) : undefined, latest: a.latest ? toSlackTs(a.latest) : undefined, inclusive: a.oldest || a.latest ? true : undefined, limit: a.limit, cursor: a.cursor },
      { context: a.channel },
    );
    return { channel: a.channel, ...(await shapeMessages(new UserNames(api), r.messages ?? [])), ...pageOf(r) };
  },
});

export const slackThread = readTool({
  name: "slack_thread",
  title: "Replies in a thread",
  description: "A thread: the parent message first, then its replies oldest first, with user names resolved. ts may be the parent's or any reply's.",
  input: { channel: channelArg, ts: tsArg, limit: pageLimit(100, 200), cursor: cursorArg },
  pagingHint: "Use a smaller limit and follow nextCursor.",
  async run({ api }, a) {
    const r = await slackGet<{ messages: Obj[] }>(api, "conversations.replies", { channel: a.channel, ts: a.ts, limit: a.limit, cursor: a.cursor }, { context: a.channel });
    return { channel: a.channel, ts: a.ts, ...(await shapeMessages(new UserNames(api), r.messages ?? [])), ...pageOf(r) };
  },
});

export const slackSearch = readTool({
  name: "slack_search",
  title: "Search messages",
  description:
    "Search messages with Slack's search syntax (e.g. 'invoice in:#finance from:@alex after:2026-10-01'). Needs a user token (xoxp-); a bot token cannot search. Results carry channel, author, time, text and a permalink.",
  input: {
    query: z.string().min(1).max(500),
    sort: z.enum(["score", "timestamp"]).default("timestamp"),
    limit: pageLimit(20, 100),
    page: z.number().int().min(1).max(100).default(1),
  },
  pagingHint: "Use a smaller limit and page with page.",
  async run({ api, identity }, a) {
    if (kindFromIdentity(identity) === "bot") {
      throw new Error("slack_search needs a user token (xoxp-): Slack does not let bot tokens search. Connect a user token for this workspace on /connect (Replace token…), with the search:read scope. Nothing was requested.");
    }
    const r = await slackGet<{ messages?: { matches?: Obj[]; paging?: Obj; total?: number } }>(api, "search.messages", { query: a.query, sort: a.sort, sort_dir: "desc", count: a.limit, page: a.page });
    const matches = r.messages?.matches ?? [];
    const names = await new UserNames(api).resolve(matches.map((m) => m.user).filter((u): u is string => typeof u === "string"));
    const paging = r.messages?.paging ?? {};
    const pages = Number(paging.pages ?? 1);
    return {
      query: a.query,
      total: r.messages?.total ?? paging.total ?? matches.length,
      items: matches.map((m) => {
        const ch = (m.channel ?? {}) as Obj;
        const user = typeof m.user === "string" ? m.user : null;
        const text = typeof m.text === "string" ? m.text : "";
        return {
          channel: ch.id ?? null,
          channelName: ch.name ?? null,
          ts: m.ts,
          time: tsToIso(m.ts),
          user,
          userName: (user ? names[user] : undefined) ?? m.username ?? null,
          text: text.slice(0, 4000),
          permalink: m.permalink ?? null,
        };
      }),
      page: a.page,
      hasMore: a.page < pages,
      ...(a.page < pages ? { nextPage: a.page + 1 } : {}),
    };
  },
});

export const slackUsers = readTool({
  name: "slack_users",
  title: "People in the workspace",
  description:
    "Members of the workspace with display name, real name, title, time zone and whether they are a bot or deactivated. Look up by email (needs users:read.email) or by ids; otherwise lists everyone (paged). E-mail addresses appear only when the token has users:read.email.",
  input: {
    email: z.string().email().max(254).optional().describe("Find the member with this e-mail address"),
    ids: z.array(userIdArg).min(1).max(20).optional().describe("Look up these user ids"),
    includeBots: z.boolean().default(false),
    includeDeactivated: z.boolean().default(false),
    limit: pageLimit(100, 200),
    cursor: cursorArg,
  },
  pagingHint: "Use a smaller limit and follow nextCursor.",
  async run({ api }, a) {
    if (a.email) {
      const r = await slackGet<{ user: Obj }>(api, "users.lookupByEmail", { email: a.email });
      return { users: [shapeUser(r.user)] };
    }
    if (a.ids) {
      const users = await Promise.all(a.ids.map(async (id) => shapeUser((await slackGet<{ user: Obj }>(api, "users.info", { user: id })).user)));
      return { users };
    }
    const r = await slackGet<{ members: Obj[] }>(api, "users.list", { limit: a.limit, cursor: a.cursor });
    const users = r.members.filter((u) => (a.includeBots || (u.is_bot !== true && u.id !== "USLACKBOT")) && (a.includeDeactivated || u.deleted !== true)).map(shapeUser);
    return { users, ...pageOf(r), ...(users.length < r.members.length ? { note: "Bots and deactivated members on this page were left out; see includeBots / includeDeactivated." } : {}) };
  },
});

export const slackPermalink = readTool({
  name: "slack_permalink",
  title: "Link to a message",
  description: "The permanent link (URL) to one message, for sharing with a person.",
  input: { channel: channelArg, ts: tsArg },
  async run({ api }, a) {
    const r = await slackGet<{ permalink: string }>(api, "chat.getPermalink", { channel: a.channel, message_ts: a.ts }, { context: a.channel });
    return { channel: a.channel, ts: a.ts, permalink: r.permalink };
  },
});

const FILE_TYPES = ["all", "spaces", "snippets", "images", "gdocs", "zips", "pdfs"] as const;

export const slackFiles = readTool({
  name: "slack_files",
  title: "Files shared in Slack",
  description: "Metadata of files shared in the workspace, newest first: name, title, type, size, who shared it, when, where, and a permalink. File contents are not downloaded.",
  input: {
    channel: channelArg.optional().describe("Only files shared in this conversation"),
    user: userIdArg.optional().describe("Only files shared by this user"),
    from: timeArg.optional().describe("Only files created after this time"),
    to: timeArg.optional().describe("Only files created before this time"),
    types: z.array(z.enum(FILE_TYPES)).min(1).max(7).optional(),
    limit: pageLimit(20, 100),
    page: z.number().int().min(1).max(100).default(1),
  },
  pagingHint: "Use a smaller limit and page with page.",
  async run({ api }, a) {
    const r = await slackGet<{ files: Obj[]; paging?: Obj }>(
      api,
      "files.list",
      {
        channel: a.channel,
        user: a.user,
        ts_from: a.from ? Math.floor(Number(toSlackTs(a.from))) : undefined,
        ts_to: a.to ? Math.ceil(Number(toSlackTs(a.to))) : undefined,
        types: a.types?.join(","),
        count: a.limit,
        page: a.page,
      },
      { context: a.channel },
    );
    const names = await new UserNames(api).resolve(r.files.map((f) => f.user).filter((u): u is string => typeof u === "string"));
    const pages = Number(r.paging?.pages ?? 1);
    return {
      files: r.files.map((f) => ({
        id: f.id,
        name: f.name,
        title: f.title,
        filetype: f.filetype,
        mimetype: f.mimetype ?? null,
        size: f.size,
        user: f.user ?? null,
        userName: typeof f.user === "string" ? (names[f.user] ?? null) : null,
        created: tsToIso(f.created),
        channels: [...((f.channels as string[] | undefined) ?? []), ...((f.groups as string[] | undefined) ?? []), ...((f.ims as string[] | undefined) ?? [])],
        permalink: f.permalink ?? null,
      })),
      total: r.paging?.total ?? r.files.length,
      page: a.page,
      hasMore: a.page < pages,
      ...(a.page < pages ? { nextPage: a.page + 1 } : {}),
    };
  },
});

export const slackPins = readTool({
  name: "slack_pins",
  title: "Pinned items",
  description: "Messages and files pinned in a conversation, with who pinned them and when.",
  input: { channel: channelArg },
  async run({ api }, a) {
    const r = await slackGet<{ items?: Obj[] }>(api, "pins.list", { channel: a.channel }, { context: a.channel });
    const items = r.items ?? [];
    const msgs = items.filter((i) => i.type === "message" && i.message).map((i) => i.message as Obj);
    const names = new UserNames(api);
    const shaped = await shapeMessages(names, msgs);
    const extra = await names.resolve(items.map((i) => i.created_by).filter((u): u is string => typeof u === "string"));
    let mi = 0;
    return {
      channel: a.channel,
      items: items.map((i) => {
        const base = { type: i.type, pinnedAt: tsToIso(i.created), pinnedBy: i.created_by ?? null, pinnedByName: typeof i.created_by === "string" ? (extra[i.created_by] ?? null) : null };
        if (i.type === "message" && i.message) return { ...base, message: shaped.messages[mi++] };
        const f = (i.file ?? {}) as Obj;
        return { ...base, file: { id: f.id, name: f.name, title: f.title, filetype: f.filetype, permalink: f.permalink ?? null } };
      }),
      users: { ...shaped.users, ...extra },
    };
  },
});

export const SLACK_READ_TOOLS = [slackConversations, slackConversation, slackHistory, slackThread, slackSearch, slackUsers, slackPermalink, slackFiles, slackPins];
