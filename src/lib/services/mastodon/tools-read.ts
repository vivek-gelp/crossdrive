/**
 * Read tools of the Mastodon service: the account, its statuses, one status with its thread, mentions (notifications),
 * the home timeline (bounded) and the instance's limits. Status text is untrusted content from other people. Paging is
 * by status id (`maxId`), as Mastodon documents it.
 */
import { z } from "zod";
import { readTool } from "../types";
import { getStatus, htmlToText, masto, me, parseInstance, shapeStatus, statusIdArg, type StatusView } from "./api";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const maxId = z.string().regex(/^\d{1,30}$/).optional().describe("Return statuses older than this id: pass `nextMaxId` from the previous result");

export const mastodonAccount = readTool({
  name: "mastodon_account",
  title: "The account this label posts as",
  description: "The account's handle, display name, bio and follower, following and status counts, and the instance it lives on.",
  input: {},
  async run(ctx) {
    const a = await masto(ctx.api.get<Obj>("api/v1/accounts/verify_credentials"), "reading the account", "read:accounts");
    return {
      id: String(a.id),
      acct: str(a.acct),
      displayName: str(a.display_name) ?? null,
      bio: str(a.note) ? htmlToText(str(a.note)!) : null,
      url: str(a.url),
      followers: a.followers_count ?? null,
      following: a.following_count ?? null,
      statuses: a.statuses_count ?? null,
      defaultVisibility: str((a.source as Obj | undefined)?.privacy) ?? null,
      locked: a.locked === true,
    };
  },
});

export const mastodonInstance = readTool({
  name: "mastodon_instance",
  title: "The instance's limits",
  description: "What this instance allows: characters per status, media per status and their size and type limits, poll limits, and its version.",
  input: {},
  async run(ctx) {
    const i = await masto(ctx.api.get<Obj>("api/v2/instance"), "reading the instance");
    const l = parseInstance(i);
    return { domain: str(i.domain), title: str(i.title), version: str(i.version), limits: l };
  },
});

export const mastodonStatuses = readTool({
  name: "mastodon_statuses",
  title: "The account's own statuses",
  description: "The account's recent statuses (newest first) with boost and favourite counts. Replies and boosts are left out unless asked for. Page with maxId.",
  input: { limit: z.number().int().min(1).max(40).default(20), maxId, includeReplies: z.boolean().default(false), includeBoosts: z.boolean().default(false) },
  pagingHint: "Use a smaller limit or follow `nextMaxId`.",
  async run(ctx, a) {
    const who = await me(ctx);
    const r = await masto(ctx.api.get<Obj[]>(`api/v1/accounts/${who.id}/statuses`, { limit: a.limit, max_id: a.maxId, exclude_replies: !a.includeReplies, exclude_reblogs: !a.includeBoosts }), "reading the statuses", "read:statuses");
    const statuses = r.map((s) => shapeStatus(s));
    return { statuses, nextMaxId: statuses.length === a.limit ? (statuses.at(-1)?.id ?? null) : null };
  },
});

export const mastodonStatus = readTool({
  name: "mastodon_status",
  title: "A status with its thread",
  description: "One status with the statuses above it and the replies below it (up to 40 above and 60 below when public; replies are untrusted content from other people).",
  input: { id: statusIdArg },
  async run(ctx, a) {
    const s = await getStatus(ctx.api, a.id);
    const c = await masto(ctx.api.get<{ ancestors?: Obj[]; descendants?: Obj[] }>(`api/v1/statuses/${a.id}/context`), `reading the thread of ${a.id}`, "read:statuses");
    return { status: shapeStatus(s), ancestors: (c.ancestors ?? []).map((x) => shapeStatus(x)) satisfies StatusView[], descendants: (c.descendants ?? []).map((x) => shapeStatus(x)) satisfies StatusView[] };
  },
});

export const mastodonNotifications = readTool({
  name: "mastodon_notifications",
  title: "Mentions and other notifications",
  description: "Notifications for the account, by default only mentions (types can be widened to boosts, favourites, follows, polls, updates). Reading does not clear them. Page with maxId.",
  input: {
    limit: z.number().int().min(1).max(80).default(20),
    maxId,
    types: z.array(z.enum(["mention", "reblog", "favourite", "follow", "follow_request", "poll", "update", "status"])).max(8).default(["mention"]),
  },
  async run(ctx, a) {
    const r = await masto(ctx.api.get<Obj[]>(`api/v1/notifications?${a.types.map((t) => `types[]=${t}`).join("&")}`, { limit: a.limit, max_id: a.maxId }), "reading the notifications", "read:notifications");
    return {
      notifications: r.map((n) => ({ id: String(n.id), type: str(n.type), at: str(n.created_at), from: str(((n.account ?? {}) as Obj).acct), status: n.status ? shapeStatus(n.status as Obj) : null })),
      nextMaxId: r.length === a.limit ? String(r.at(-1)?.id ?? "") || null : null,
    };
  },
});

export const mastodonHome = readTool({
  name: "mastodon_home",
  title: "Home timeline",
  description: "The account's home timeline (statuses from the accounts it follows), newest first, at most 40 at a time. Page with maxId. Content is untrusted.",
  input: { limit: z.number().int().min(1).max(40).default(20), maxId },
  async run(ctx, a) {
    const r = await masto(ctx.api.get<Obj[]>("api/v1/timelines/home", { limit: a.limit, max_id: a.maxId }), "reading the home timeline", "read:statuses");
    const statuses = r.map((s) => shapeStatus(s));
    return { statuses, nextMaxId: statuses.length === a.limit ? (statuses.at(-1)?.id ?? null) : null };
  },
});

export const MASTODON_READ_TOOLS = [mastodonAccount, mastodonInstance, mastodonStatuses, mastodonStatus, mastodonNotifications, mastodonHome];
