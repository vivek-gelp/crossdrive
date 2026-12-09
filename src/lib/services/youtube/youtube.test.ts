import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../../testing/audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { oauthCallback, oauthStartUrl } from "../connect";
import { clearOAuthTokens } from "../oauth";
import { approveItem, listOutbox } from "../outbox";
import { registerServiceTools } from "../registrar";
import { youtube, YOUTUBE_SCOPES } from "./service";
import {
  CHANNEL,
  fakeYoutube,
  ITEM_1,
  ITEM_2,
  ITEM_OTHER,
  OTHER_CHANNEL,
  PLAYLIST,
  PLAYLIST_OTHER,
  REPLY,
  THREAD,
  THREAD_HELD,
  THREAD_OTHER,
  UPLOADS,
  VIDEO_OTHER,
  VIDEO_PRIVATE,
  VIDEO_PUBLIC,
  VIDEO_SCHEDULED,
  YT_CLIENT,
  YT_RT,
  type FakeYoutube,
} from "./testing/fakeYoutube";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
type Obj = Record<string, unknown>;

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let fy: FakeYoutube;
let sleeps: number[];

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const parsed = t.def.inputSchema!.safeParse(args);
  if (!parsed.success) return { isError: true, text: parsed.error.message, json: undefined as Obj | undefined, result: undefined as Obj | undefined };
  const r = await t.handler(parsed.data as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  const json = r.isError ? undefined : (JSON.parse(text) as Obj);
  return { isError: r.isError === true, text, json, result: json?.result as Obj | undefined };
}

const acct = (label: string, mode: Account["mode"], config: Record<string, string> = { channelId: CHANNEL, channelTitle: "Acme Solar", uploadsPlaylistId: UPLOADS }): Account => ({
  label,
  email: "Acme Solar",
  refresh_token: YT_RT,
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["youtube"],
  provider: "youtube",
  mode,
  mail: "off",
  service: { config, identity: "Acme Solar" },
});

const ENV = {
  VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"),
  VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
  VAULT_BASE_URL: "https://crossdrive.example.com",
  VAULT_YOUTUBE_CLIENT_ID: YT_CLIENT.id,
  VAULT_YOUTUBE_CLIENT_SECRET: YT_CLIENT.secret,
};

function install(f: FakeYoutube) {
  fy = f;
  setProviderFetch(fy.fetch);
}

beforeEach(async () => {
  Object.assign(process.env, ENV);
  setStore(memoryStore());
  clearOAuthTokens();
  install(fakeYoutube());
  sleeps = [];
  setProviderSleep(async (ms) => void sleeps.push(ms));
  await upsertAccount(acct("acme", "write"));
  await upsertAccount(acct("acme-read", "read"));
  await upsertAccount(acct("acme-ask", "approve"));
  const collected: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (n: string, d: Tool["def"], h: Handler) => void (collected[n] = { def: d, handler: h }) } as unknown as McpServer, { full: true, services: ["youtube"] });
  tools = collected;
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  for (const k of Object.keys(ENV)) delete process.env[k];
});

describe("YouTube connect", () => {
  async function consent(label: string) {
    const start = new URL(await oauthStartUrl(youtube, label, "owner@example.com", false));
    return { start, label: await oauthCallback(youtube, new URLSearchParams({ state: start.searchParams.get("state")!, code: "c-1" }), "owner@example.com") };
  }

  it("asks Google for offline access with a consent prompt, PKCE and the three YouTube scopes", async () => {
    const start = new URL(await oauthStartUrl(youtube, "solar", "owner@example.com", false));
    expect(start.origin + start.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(start.searchParams.get("access_type")).toBe("offline");
    expect(start.searchParams.get("prompt")).toBe("consent");
    expect(start.searchParams.get("code_challenge_method")).toBe("S256");
    expect(start.searchParams.get("redirect_uri")).toBe("https://crossdrive.example.com/connect/service/youtube/callback");
    expect(start.searchParams.get("scope")!.split(" ").sort()).toEqual([...YOUTUBE_SCOPES].sort());
    expect(YOUTUBE_SCOPES.some((s) => /youtube\.upload|auth\/youtube$/.test(s))).toBe(false);
  });

  it("binds the label to the grant's one channel, at level read with mail off", async () => {
    const { label } = await consent("solar");
    const a = await getAccount(label);
    expect(a).toMatchObject({ provider: "youtube", mode: "read", mail: "off" });
    expect(a.service?.config).toEqual({ channelId: CHANNEL, channelTitle: "Acme Solar", uploadsPlaylistId: UPLOADS });
    expect(a.service?.identity).toBe("Acme Solar");
    expect(fy.writes()).toEqual([]);
  });

  it("refuses a Google account without a channel, and revokes the grant", async () => {
    install(fakeYoutube({ mineChannels: 0 }));
    await expect(consent("nochan")).rejects.toThrow(/no YouTube channel.*brand account.*Nothing was connected/);
    expect(fy.revoked).toHaveLength(1);
    await expect(getAccount("nochan")).rejects.toThrow();
  });

  it("refuses a grant that reaches more than one channel", async () => {
    install(fakeYoutube({ mineChannels: 2 }));
    await expect(consent("two")).rejects.toThrow(/reaches 2 channels.*exactly one/);
  });

  it("status fails loudly when the grant now acts for a different channel", async () => {
    await upsertAccount(acct("moved", "read", { channelId: OTHER_CHANNEL }));
    const { checkServiceAccount } = await import("../connect");
    await expect(checkServiceAccount(await getAccount("moved"))).rejects.toThrow(/not the bound channel/);
  });
});

describe("YouTube read tools", () => {
  it("youtube_channel shapes the bound channel", async () => {
    const r = await call("youtube_channel", { account: "acme-read" });
    expect(r.result).toMatchObject({ channelId: CHANNEL, title: "Acme Solar", handle: "@acmesolar", subscribers: 4200, views: 250000, videos: 3, uploadsPlaylistId: UPLOADS });
  });

  it("youtube_videos lists uploads through the playlist, newest first, paged, never via search", async () => {
    const p1 = await call("youtube_videos", { account: "acme-read", limit: 2 });
    const vids = p1.result!.videos as Obj[];
    expect(vids.map((v) => v.videoId)).toEqual([VIDEO_SCHEDULED, VIDEO_PRIVATE]);
    expect(vids[0]).toMatchObject({ privacy: "private", publishAt: "2026-12-24T09:00:00Z", views: 1500 });
    expect(p1.result).toMatchObject({ hasMore: true, nextCursor: "off2" });
    const p2 = await call("youtube_videos", { account: "acme-read", limit: 2, cursor: "off2" });
    expect((p2.result!.videos as Obj[]).map((v) => v.videoId)).toEqual([VIDEO_PUBLIC]);
    expect(p2.result!.hasMore).toBe(false);
    expect(fy.requests.some((r) => r.path.endsWith("/search"))).toBe(false);
  });

  it("youtube_video returns full details and refuses another channel's video", async () => {
    const r = await call("youtube_video", { account: "acme-read", videoId: VIDEO_PUBLIC });
    expect(r.result).toMatchObject({ videoId: VIDEO_PUBLIC, tags: ["solar", "rooftop"], categoryId: "28", license: "youtube", captions: true });
    const other = await call("youtube_video", { account: "acme-read", videoId: VIDEO_OTHER });
    expect(other.isError).toBe(true);
    expect(other.text).toMatch(/belongs to channel UCother.*not to this label's channel/);
  });

  it("youtube_comments: per video, channel-wide, the held queue, search and full replies", async () => {
    const v = await call("youtube_comments", { account: "acme-read", videoId: VIDEO_PUBLIC });
    const threads = v.result!.threads as Obj[];
    expect(threads.map((t) => t.threadId)).toEqual([THREAD]);
    expect(threads[0]).toMatchObject({ replyCount: 1, repliesComplete: true, text: "Great explainer! What about net metering?" });
    const all = await call("youtube_comments", { account: "acme-read" });
    expect(all.result).toMatchObject({ allThreadsRelatedToChannelId: CHANNEL });
    expect((all.result!.threads as Obj[]).map((t) => t.threadId)).toEqual([THREAD]);
    const held = await call("youtube_comments", { account: "acme-read", moderationStatus: "heldForReview" });
    expect((held.result!.threads as Obj[]).map((t) => t.threadId)).toEqual([THREAD_HELD]);
    const none = await call("youtube_comments", { account: "acme-read", search: "inverter" });
    expect(none.result!.threads).toEqual([]);
    const replies = await call("youtube_comments", { account: "acme-read", threadId: THREAD });
    expect((replies.result!.replies as Obj[]).map((c) => c.commentId)).toEqual([REPLY]);
    expect(replies.result!.videoTitle).toBe("How rooftop solar works");
    expect((await call("youtube_comments", { account: "acme-read", videoId: VIDEO_OTHER })).text).toMatch(/belongs to/);
    expect((await call("youtube_comments", { account: "acme-read", threadId: THREAD_OTHER })).text).toMatch(/belongs to/);
    expect(fy.requests.find((r) => r.path.endsWith("/commentThreads") && r.query.get("videoId"))?.query.get("textFormat")).toBe("plainText");
  });

  it("youtube_playlists and youtube_playlist_items stay on the channel", async () => {
    const p = await call("youtube_playlists", { account: "acme-read" });
    expect((p.result!.playlists as Obj[]).map((x) => x.playlistId)).toEqual([PLAYLIST]);
    const items = await call("youtube_playlist_items", { account: "acme-read", playlistId: PLAYLIST });
    expect((items.result!.items as Obj[]).map((i) => [i.itemId, i.position, i.videoId])).toEqual([
      [ITEM_1, 0, VIDEO_PUBLIC],
      [ITEM_2, 1, VIDEO_PRIVATE],
    ]);
    expect((await call("youtube_playlist_items", { account: "acme-read", playlistId: PLAYLIST_OTHER })).text).toMatch(/belongs to/);
  });

  it("youtube_captions returns metadata only", async () => {
    const r = await call("youtube_captions", { account: "acme-read", videoId: VIDEO_PUBLIC });
    expect(r.result!.tracks).toEqual([expect.objectContaining({ language: "en", trackKind: "standard", status: "serving", isDraft: false })]);
    expect((await call("youtube_captions", { account: "acme-read", videoId: VIDEO_OTHER })).isError).toBe(true);
  });

  it("youtube_analytics builds each report and names top videos", async () => {
    const top = await call("youtube_analytics", { account: "acme-read", report: "top_videos", startDate: "2026-11-01", endDate: "2026-11-28", limit: 5 });
    const rows = top.result!.rows as Obj[];
    expect(rows[0]).toMatchObject({ video: VIDEO_PUBLIC, views: 100, title: "How rooftop solar works" });
    const q = fy.requests.find((r) => r.host === "youtubeanalytics.googleapis.com")!.query;
    expect(Object.fromEntries(q)).toMatchObject({ ids: "channel==MINE", dimensions: "video", sort: "-views", maxResults: "5" });
    const daily = await call("youtube_analytics", { account: "acme-read", report: "daily", startDate: "2026-11-01", endDate: "2026-11-07", videoId: VIDEO_PUBLIC });
    expect((daily.result!.rows as Obj[])[0]).toMatchObject({ day: "2026-11-01", views: 100, estimatedMinutesWatched: 99, averageViewDuration: 98 });
    expect(fy.requests.filter((r) => r.host === "youtubeanalytics.googleapis.com").pop()!.query.get("filters")).toBe(`video==${VIDEO_PUBLIC}`);
    const sum = await call("youtube_analytics", { account: "acme-read", startDate: "2026-11-01", endDate: "2026-11-07" });
    expect(Object.keys((sum.result!.rows as Obj[])[0]!)).toEqual(["views", "estimatedMinutesWatched", "averageViewDuration", "subscribersGained", "subscribersLost", "likes", "comments", "shares"]);
    const traffic = await call("youtube_analytics", { account: "acme-read", report: "traffic_sources", startDate: "2026-11-01", endDate: "2026-11-07" });
    expect((traffic.result!.rows as Obj[])[0]).toMatchObject({ insightTrafficSourceType: "YT_SEARCH" });
    expect((await call("youtube_analytics", { account: "acme-read", startDate: "2026-11-08", endDate: "2026-11-01" })).text).toMatch(/startDate must not be after endDate/);
    expect((await call("youtube_analytics", { account: "acme-read", startDate: "2026-11-01", endDate: "2026-11-08", videoId: VIDEO_OTHER })).text).toMatch(/belongs to/);
    expect((await call("youtube_analytics", { account: "acme-read", report: "top_videos", startDate: "2026-11-01", endDate: "2026-11-08", videoId: VIDEO_PUBLIC })).text).toMatch(/leave out videoId/);
  });

  it("falls back to the grant's only channel when the record has no channel id", async () => {
    await upsertAccount(acct("legacy", "read", {}));
    const r = await call("youtube_videos", { account: "legacy", limit: 1 });
    expect((r.result!.videos as Obj[])[0]!.videoId).toBe(VIDEO_SCHEDULED);
  });
});

describe("YouTube errors", () => {
  const onVideos = (r: { path: string }) => r.path.endsWith("/videos");

  it("401: token rejected, reconnect on /connect", async () => {
    fy.fail(onVideos, () => fy.gerr(401, "authError", "Invalid Credentials"));
    const r = await call("youtube_video", { account: "acme-read", videoId: VIDEO_PUBLIC });
    expect(r.text).toMatch(/YouTube token rejected \(401: authError: Invalid Credentials\).*reconnect the channel on \/connect/);
  });

  it("403 quotaExceeded names the daily quota and when it resets", async () => {
    fy.fail(onVideos, () => fy.gerr(403, "quotaExceeded", "The request cannot be completed because you have exceeded your quota."));
    const r = await call("youtube_video", { account: "acme-read", videoId: VIDEO_PUBLIC });
    expect(r.text).toMatch(/daily YouTube quota is used up.*midnight Pacific/);
  });

  it("403 insufficientPermissions names the missing scope; accessNotConfigured says which API to enable", async () => {
    fy.fail((r) => r.path.endsWith("/captions"), () => fy.gerr(403, "insufficientPermissions", "Request had insufficient authentication scopes."));
    expect((await call("youtube_captions", { account: "acme-read", videoId: VIDEO_PUBLIC })).text).toMatch(/missing the permission https:\/\/www\.googleapis\.com\/auth\/youtube\.force-ssl/);
    fy.fail((r) => r.host === "youtubeanalytics.googleapis.com", () => fy.gerr(403, "accessNotConfigured", "YouTube Analytics API has not been used in project 1 before or it is disabled."));
    expect((await call("youtube_analytics", { account: "acme-read", startDate: "2026-11-01", endDate: "2026-11-02" })).text).toMatch(/Enable "YouTube Data API v3" and "YouTube Analytics API"/);
  });

  it("404 says the id was not found", async () => {
    fy.fail((r) => r.path.endsWith("/playlistItems"), () => fy.gerr(404, "playlistNotFound", "The playlist cannot be found."));
    expect((await call("youtube_videos", { account: "acme-read" })).text).toMatch(/YouTube could not find the channel's uploads \(404: playlistNotFound/);
    expect((await call("youtube_video", { account: "acme-read", videoId: "zzzzzzzzzzz" })).text).toMatch(/found no video zzzzzzzzzzz/);
  });

  it("429 honours Retry-After and succeeds; a persistent 429 is explained", async () => {
    fy.fail(onVideos, () => fy.gerr(429, "rateLimitExceeded", "Slow down", { "Retry-After": "2" }));
    const ok = await call("youtube_video", { account: "acme-read", videoId: VIDEO_PUBLIC });
    expect(ok.isError).toBe(false);
    expect(sleeps).toContain(2000);
    fy.fail(onVideos, () => fy.gerr(429, "rateLimitExceeded", "Slow down", { "Retry-After": "1" }), 10);
    expect((await call("youtube_video", { account: "acme-read", videoId: VIDEO_PUBLIC })).text).toMatch(/rate limiting this project \(429\)/);
  });

  it("an expired refresh token points at Testing status and Production", async () => {
    fy.expireRefreshTokens();
    const r = await call("youtube_channel", { account: "acme-read" });
    expect(r.text).toMatch(/invalid_grant.*"Testing".*7 days.*Production/);
    expect(r.text.includes(YT_RT)).toBe(false);
  });
});

describe("YouTube write tools", () => {
  it("refuse targets of other channels in plan, before any write", async () => {
    const cases: [string, Obj][] = [
      ["youtube_comment_reply", { threadId: THREAD_OTHER, text: "hi there" }],
      ["youtube_comment_post", { videoId: VIDEO_OTHER, text: "hi there" }],
      ["youtube_comment_status_set", { commentIds: [THREAD_OTHER], status: "heldForReview" }],
      ["youtube_video_update", { videoId: VIDEO_OTHER, title: "Mine now" }],
      ["youtube_video_privacy_set", { videoId: VIDEO_OTHER, privacy: "private" }],
      ["youtube_playlist_item_add", { playlistId: PLAYLIST_OTHER, videoId: VIDEO_PUBLIC }],
      ["youtube_playlist_item_add", { playlistId: PLAYLIST, videoId: VIDEO_OTHER }],
      ["youtube_playlist_item_move", { itemId: ITEM_OTHER, position: 0 }],
    ];
    for (const [name, args] of cases) {
      const r = await call(name, { account: "acme", ...args });
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toMatch(/belongs to .*nothing was done/);
    }
    expect(fy.writes()).toEqual([]);
    expect(await readAudit(10)).toEqual([]);
  });

  it("youtube_comment_reply replies in the thread; a reply id is refused with the thread id", async () => {
    const r = await call("youtube_comment_reply", { account: "acme", threadId: THREAD, text: "Net metering video next week!" });
    expect(r.json?.done).toBe(true);
    const w = fy.writes()[0]!;
    expect(w.path).toBe("/youtube/v3/comments");
    expect(JSON.parse(w.body)).toEqual({ snippet: { parentId: THREAD, textOriginal: "Net metering video next week!" } });
    const bad = await call("youtube_comment_reply", { account: "acme", threadId: REPLY, text: "x" });
    expect(bad.text).toMatch(new RegExp(`Reply to thread ${THREAD}`));
    const audit = await readAudit(10);
    expect(JSON.stringify(audit)).not.toContain("Net metering");
  });

  it("youtube_comment_post posts a top-level comment as the bound channel", async () => {
    await call("youtube_comment_post", { account: "acme", videoId: VIDEO_PUBLIC, text: "Pinned: sources in the description" });
    expect(JSON.parse(fy.writes()[0]!.body)).toEqual({ snippet: { channelId: CHANNEL, videoId: VIDEO_PUBLIC, topLevelComment: { snippet: { textOriginal: "Pinned: sources in the description" } } } });
  });

  it("youtube_comment_status_set holds or publishes only, never rejects or bans", async () => {
    const r = await call("youtube_comment_status_set", { account: "acme", commentIds: [THREAD, REPLY], status: "heldForReview" });
    expect(r.json?.did).toMatch(/Hold for review \(hide\) 2 comments on "How rooftop solar works"/);
    const w = fy.writes()[0]!;
    expect(w.method).toBe("POST");
    expect(w.path).toBe("/youtube/v3/comments/setModerationStatus");
    expect(Object.fromEntries(w.query)).toEqual({ id: `${THREAD},${REPLY}`, moderationStatus: "heldForReview" });
    expect((await call("youtube_comment_status_set", { account: "acme", commentIds: [THREAD], status: "rejected" })).isError).toBe(true);
  });

  it("youtube_video_update keeps the fields it was not given (YouTube overwrites the whole snippet)", async () => {
    const r = await call("youtube_video_update", { account: "acme", videoId: VIDEO_PUBLIC, title: "Rooftop solar in 4 minutes" });
    expect(r.json?.did).toMatch(/Change title of "How rooftop solar works" \(vidPublic01, public: visible at once\)/);
    const w = fy.writes()[0]!;
    expect(w.query.get("part")).toBe("snippet");
    const sent = JSON.parse(w.body) as { id: string; snippet: Obj };
    expect(sent.snippet).toMatchObject({ title: "Rooftop solar in 4 minutes", categoryId: "28", tags: ["solar", "rooftop"], defaultLanguage: "en" });
    expect(String(sent.snippet.description)).toMatch(/^Description of How rooftop solar works/);
    expect(sent.snippet).not.toHaveProperty("defaultAudioLanguage");
    expect((await call("youtube_video_update", { account: "acme", videoId: VIDEO_PUBLIC })).text).toMatch(/Nothing to change/);
    expect((await call("youtube_video_update", { account: "acme", videoId: VIDEO_PUBLIC, title: "a <b>" })).isError).toBe(true);
    expect((await call("youtube_video_update", { account: "acme", videoId: VIDEO_PUBLIC, tags: Array.from({ length: 60 }, (_, i) => `tag number ${i}`) })).isError).toBe(true);
  });

  it("youtube_video_privacy_set publishes, schedules, cancels a schedule and keeps the other status fields", async () => {
    const pub = await call("youtube_video_privacy_set", { account: "acme", videoId: VIDEO_PRIVATE, privacy: "public" });
    expect(pub.json?.did).toMatch(/Make "Draft: inverter sizing" public: anyone can find and watch it \(now private\)/);
    const sent = JSON.parse(fy.writes()[0]!.body) as { status: Obj };
    expect(sent.status).toEqual({ privacyStatus: "public", embeddable: true, license: "youtube", publicStatsViewable: true });
    expect(sent.status).not.toHaveProperty("selfDeclaredMadeForKids");

    const cancel = await call("youtube_video_privacy_set", { account: "acme", videoId: VIDEO_SCHEDULED, privacy: "unlisted", dryRun: true });
    expect(cancel.json?.wouldDo).toMatch(/cancels its scheduled publish at 2026-12-24T09:00:00Z/);

    const when = new Date(Date.now() + 86_400_000).toISOString();
    await call("youtube_video_privacy_set", { account: "acme", videoId: VIDEO_SCHEDULED, privacy: "private", publishAt: when });
    expect((JSON.parse(fy.writes()[1]!.body) as { status: Obj }).status).toMatchObject({ privacyStatus: "private", publishAt: when });

    expect((await call("youtube_video_privacy_set", { account: "acme", videoId: VIDEO_PUBLIC, privacy: "private", publishAt: when })).text).toMatch(/The video is public; YouTube only schedules private videos/);
    expect((await call("youtube_video_privacy_set", { account: "acme", videoId: VIDEO_SCHEDULED, privacy: "public", publishAt: when })).text).toMatch(/publishAt needs privacy=private/);
    expect((await call("youtube_video_privacy_set", { account: "acme", videoId: VIDEO_SCHEDULED, privacy: "private", publishAt: "2020-01-01T00:00:00Z" })).text).toMatch(/in the past/);
    expect(fy.writes()).toHaveLength(2);
  });

  it("playlists: create (private by default), add and move items", async () => {
    const c = await call("youtube_playlist_create", { account: "acme", title: "Installer interviews" });
    expect(c.result).toMatchObject({ privacy: "private", title: "Installer interviews" });
    expect(JSON.parse(fy.writes()[0]!.body)).toEqual({ snippet: { title: "Installer interviews" }, status: { privacyStatus: "private" } });
    const add = await call("youtube_playlist_item_add", { account: "acme", playlistId: PLAYLIST, videoId: VIDEO_SCHEDULED, position: 0 });
    expect(add.json?.did).toMatch(/Add "Monsoon maintenance" to the public playlist "Solar basics" at position 0/);
    const mv = await call("youtube_playlist_item_move", { account: "acme", itemId: ITEM_2, position: 0 });
    expect(mv.json?.did).toMatch(/from position 2 to 0/);
    expect(JSON.parse(fy.writes()[2]!.body)).toEqual({ id: ITEM_2, snippet: { playlistId: PLAYLIST, resourceId: { kind: "youtube#video", videoId: VIDEO_PRIVATE }, position: 0 } });
    const items = await call("youtube_playlist_items", { account: "acme", playlistId: PLAYLIST });
    expect((items.result!.items as Obj[]).map((i) => i.itemId)[0]).toBe(ITEM_2);
  });

  it("audit entries carry ids and titles, never comment text or descriptions", async () => {
    await call("youtube_comment_post", { account: "acme", videoId: VIDEO_PUBLIC, text: "Secret launch date is Friday" });
    await call("youtube_video_update", { account: "acme", videoId: VIDEO_PUBLIC, description: "A brand new description nobody should see in logs" });
    const audit = await readAudit(10);
    expect(audit.map((e) => e.target)).toEqual([`video:${VIDEO_PUBLIC}`, `video:${VIDEO_PUBLIC}`]);
    const s = JSON.stringify(audit);
    expect(s).not.toContain("Secret launch");
    expect(s).not.toContain("brand new description");
    expect(s).toContain("updated description of");
  });

  it("approve level queues; approval re-checks the channel and runs once", async () => {
    const r = await call("youtube_video_privacy_set", { account: "acme-ask", videoId: VIDEO_PRIVATE, privacy: "public" });
    expect(r.json?.queued).toBe(true);
    expect(fy.writes()).toEqual([]);
    const [row] = await listOutbox("acme-ask");
    await approveItem("acme-ask", row!.id, "owner@example.com");
    expect(fy.writes()).toHaveLength(1);
    expect(fy.videos.get(VIDEO_PRIVATE)!.status).toMatchObject({ privacyStatus: "public" });
  });

  it("read-level accounts cannot write", async () => {
    const r = await call("youtube_comment_post", { account: "acme-read", videoId: VIDEO_PUBLIC, text: "hello" });
    expect(r.text).toMatch(/read only/);
    expect(fy.requests).toEqual([]);
  });
});
