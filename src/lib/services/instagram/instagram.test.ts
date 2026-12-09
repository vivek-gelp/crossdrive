import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../../testing/audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { fakeToken } from "../../testing/fake-token";
import { connectTokenService } from "../connect";
import { approveItem, listOutbox } from "../outbox";
import { registerServiceTools } from "../registrar";
import { instagram } from "./service";
import { COMMENT, fakeInstagram, FOREIGN_COMMENT, FOREIGN_MEDIA, IG_ID, IG_TOKEN, MEDIA, OWN_COMMENT, READY_CONTAINER, REEL, type FakeInstagram } from "./testing/fakeInstagram";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
type Json = Record<string, unknown> & { result?: Record<string, unknown> };

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let ig: FakeInstagram;
let sleeps: number[];

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const parsed = t.def.inputSchema!.safeParse(args);
  if (!parsed.success) return { isError: true, text: parsed.error.message, json: undefined };
  const r = await t.handler(parsed.data as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Json) };
}

const acct = (label: string, mode: Account["mode"], config: Record<string, string> = { igUserId: IG_ID }, token = IG_TOKEN): Account => ({
  label,
  email: "@acmecafe",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["instagram"],
  provider: "instagram",
  mode,
  mail: "off",
  secrets: { token },
  service: { config, identity: "@acmecafe" },
});

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  ig = fakeInstagram();
  setProviderFetch(ig.fetch);
  sleeps = [];
  setProviderSleep(async (ms) => void sleeps.push(ms));
  await upsertAccount(acct("gram", "write"));
  await upsertAccount(acct("gram-ask", "approve"));
  await upsertAccount(acct("gram-auto", "read", {}));
  ig.requests.length = 0;
  const reg: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer, { full: true, services: ["instagram"] });
  tools = reg;
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
});

const writePaths = () => ig.writes().map((w) => w.path);

describe("binding and tokens", () => {
  it("connects with the only linked account when no id is given; refuses to guess between two", async () => {
    await connectTokenService(instagram, new URLSearchParams({ label: "fresh", token: IG_TOKEN }), "owner@example.com");
    expect((await getAccount("fresh")).service).toMatchObject({ identity: "@acmecafe", detail: expect.stringMatching(/only Instagram account/), config: { igUserId: IG_ID } });
    ig.linked.push({ id: "17841400000000002", username: "acmebakery" });
    const bound = await call("instagram_account", { account: "fresh" });
    expect(bound.isError, bound.text).toBe(false);
    const r = await call("instagram_account", { account: "gram-auto" });
    expect(r.text).toMatch(/reaches 2 Instagram accounts.*enter the Instagram account id/);
    for (const q of ig.requests) expect(JSON.stringify(q.query)).not.toContain(IG_TOKEN);
  });

  it("expired token in plain words", async () => {
    await upsertAccount(acct("old", "read", { igUserId: IG_ID }, fakeToken("", "EAAFake", "ExpiredInstagramTokenValue", "000000000000000000")));
    const r = await call("instagram_account", { account: "old" });
    expect(r.text).toMatch(/token expired or revoked; replace it on \/connect.*190\/460/);
    expect(r.text).not.toContain("EAAFakeExpired");
  });

  it("refuses media and comments of other accounts", async () => {
    for (const [tool, args] of [
      ["instagram_media", { mediaId: FOREIGN_MEDIA }],
      ["instagram_comments", { mediaId: FOREIGN_MEDIA }],
      ["instagram_media_insights", { mediaId: FOREIGN_MEDIA }],
      ["instagram_comment_reply", { commentId: FOREIGN_COMMENT, message: "x" }],
      ["instagram_comment_hide", { commentId: FOREIGN_COMMENT }],
    ] as const) {
      const r = await call(tool, { account: "gram", ...args });
      expect(r.text, tool).toMatch(/does not belong to @acmecafe/);
    }
    expect(ig.writes()).toEqual([]);
  });
});

describe("reads", () => {
  it("account, media, one item, comments with replies, stories, tags", async () => {
    expect((await call("instagram_account", { account: "gram" })).json?.result).toMatchObject({ username: "acmecafe", followers: 2400, mediaCount: 2 });
    const list = await call("instagram_media_list", { account: "gram", limit: 1 });
    expect(list.json?.result).toMatchObject({ media: [expect.objectContaining({ id: MEDIA, likes: 120, product: "FEED" })], next: "1" });
    const page2 = await call("instagram_media_list", { account: "gram", limit: 1, after: "1" });
    expect(page2.json?.result).toMatchObject({ media: [expect.objectContaining({ id: REEL })], next: null });
    const c = await call("instagram_comments", { account: "gram", mediaId: MEDIA });
    expect(c.json?.result?.comments).toEqual(expect.arrayContaining([expect.objectContaining({ id: COMMENT, username: "dana", replies: [expect.objectContaining({ text: "Yes!" })] })]));
    expect((await call("instagram_stories", { account: "gram" })).json?.result?.stories).toHaveLength(1);
    expect((await call("instagram_tags", { account: "gram" })).json?.result?.media).toEqual([expect.objectContaining({ by: "@dana" })]);
  });

  it("insights use current metrics, by media type, at most 30 days", async () => {
    const a = await call("instagram_account_insights", { account: "gram", since: "2026-11-01", until: "2026-11-20", breakdown: "media_product_type" });
    expect(a.isError, a.text).toBe(false);
    expect(a.json?.result?.metrics).toEqual(expect.arrayContaining([{ metric: "reach", title: "reach", total: 77 }]));
    expect((await call("instagram_account_insights", { account: "gram", since: "2026-10-01", until: "2026-11-20" })).text).toMatch(/at most 30 days/);
    expect((await call("instagram_account_insights", { account: "gram", since: "2026-11-01", until: "2026-11-02", metrics: ["impressions"] })).isError).toBe(true);
    const reel = await call("instagram_media_insights", { account: "gram", mediaId: REEL });
    expect(reel.json?.result).toMatchObject({ product: "REELS" });
    expect(ig.requests.find((q) => q.path === `${REEL}/insights`)!.query.metric).toContain("ig_reels_avg_watch_time");
  });
});

describe("publishing", () => {
  it("a photo: container, status, publish; the permalink comes back", async () => {
    const r = await call("instagram_photo_publish", { account: "gram", imageUrl: "https://images.example.com/a.jpg", caption: "Soup #soup" });
    expect(r.json?.result).toMatchObject({ published: true, permalink: expect.stringContaining("instagram.com"), mediaId: expect.any(String) });
    expect(writePaths()).toEqual([`${IG_ID}/media`, `${IG_ID}/media_publish`]);
    expect(ig.writes()[0]!.body).toEqual({ image_url: "https://images.example.com/a.jpg", caption: "Soup #soup" });
    expect([...ig.hosts]).toEqual(["graph.facebook.com"]);
  });

  it("warns about non-JPEG images and refuses too many hashtags", async () => {
    const d = await call("instagram_photo_publish", { account: "gram", imageUrl: "https://images.example.com/a.png", dryRun: true });
    expect(d.json?.details).toMatchObject({ warning: expect.stringMatching(/JPEG/) });
    const tags = Array.from({ length: 31 }, (_, i) => `#t${i}`).join(" ");
    expect((await call("instagram_photo_publish", { account: "gram", imageUrl: "https://images.example.com/a.jpg", caption: tags })).text).toMatch(/at most 30/);
    expect(ig.writes()).toEqual([]);
  });

  it("refuses in plan when the 24-hour publishing limit is used up", async () => {
    ig.quotaUsed = 50;
    const r = await call("instagram_photo_publish", { account: "gram", imageUrl: "https://images.example.com/a.jpg" });
    expect(r.text).toMatch(/50 of 50/);
    expect(ig.writes()).toEqual([]);
  });

  it("a reel still processing returns its container id; publish_finish publishes it later", async () => {
    ig.processingPolls = 1000;
    const r = await call("instagram_reel_publish", { account: "gram", videoUrl: "https://videos.example.com/r.mp4", caption: "Reel" });
    expect(r.json?.result).toMatchObject({ published: false, note: expect.stringMatching(/Still processing; call instagram_media_publish_finish/) });
    const id = r.json!.result!.containerId as string;
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(90_000);
    expect(writePaths()).toEqual([`${IG_ID}/media`]);
    expect(ig.writes()[0]!.body).toMatchObject({ media_type: "REELS", share_to_feed: true });
    const early = await call("instagram_media_publish_finish", { account: "gram", containerId: id });
    expect(early.text).toMatch(/IN_PROGRESS, not ready/);
    ig.containers.get(id)!.status = "FINISHED";
    const done = await call("instagram_media_publish_finish", { account: "gram", containerId: id });
    expect(done.json?.result).toMatchObject({ published: true });
    expect((await readAudit(5)).map((e) => e.summary)).toEqual(["published media", "created a reel container(s), still processing"]);
  });

  it("a container Meta cannot process fails loudly and publishes nothing", async () => {
    ig.finalStatus = "ERROR";
    const r = await call("instagram_photo_publish", { account: "gram", imageUrl: "https://images.example.com/a.jpg" });
    expect(r.text).toMatch(/could not process.*ERROR/);
    expect(writePaths()).toEqual([`${IG_ID}/media`]);
  });

  it("a carousel: item containers, then the carousel container, then publish", async () => {
    const r = await call("instagram_carousel_publish", { account: "gram", items: [{ type: "image", url: "https://i.example.com/1.jpg" }, { type: "video", url: "https://v.example.com/2.mp4" }], caption: "Two" });
    expect(r.json?.result).toMatchObject({ published: true });
    expect(writePaths()).toEqual([`${IG_ID}/media`, `${IG_ID}/media`, `${IG_ID}/media`, `${IG_ID}/media_publish`]);
    expect(ig.writes()[1]!.body).toMatchObject({ media_type: "VIDEO", is_carousel_item: true });
    expect(ig.writes()[2]!.body).toMatchObject({ media_type: "CAROUSEL", caption: "Two" });
  });

  it("a carousel whose items are still processing can be finished with childContainerIds", async () => {
    ig.processingPolls = 1000;
    const r = await call("instagram_carousel_publish", { account: "gram", items: [{ type: "image", url: "https://i.example.com/1.jpg" }, { type: "image", url: "https://i.example.com/2.jpg" }] });
    const kids = r.json!.result!.childContainerIds as string[];
    expect(kids).toHaveLength(2);
    for (const k of kids) ig.containers.get(k)!.status = "FINISHED";
    ig.processingPolls = 0;
    expect((await call("instagram_media_publish_finish", { account: "gram", containerId: READY_CONTAINER, childContainerIds: kids })).text).toMatch(/either containerId or childContainerIds/);
    const done = await call("instagram_media_publish_finish", { account: "gram", childContainerIds: kids, caption: "Later" });
    expect(done.json?.result).toMatchObject({ published: true });
  });

  it("an Ask me first label queues; approval publishes exactly once", async () => {
    const r = await call("instagram_photo_publish", { account: "gram-ask", imageUrl: "https://images.example.com/a.jpg", caption: "Queued caption" });
    expect(r.json).toMatchObject({ queued: true });
    expect(ig.writes()).toEqual([]);
    const [row] = await listOutbox("gram-ask");
    await approveItem("gram-ask", row!.id, "owner@example.com");
    expect(writePaths()).toEqual([`${IG_ID}/media`, `${IG_ID}/media_publish`]);
  });
});

describe("comments", () => {
  it("reply and hide/unhide; the account's own comment cannot be hidden", async () => {
    expect((await call("instagram_comment_reply", { account: "gram", commentId: COMMENT, message: "Yes, all vegan" })).isError).toBe(false);
    expect((await call("instagram_comment_hide", { account: "gram", commentId: COMMENT })).isError).toBe(false);
    expect(ig.comments.get(COMMENT)!.hidden).toBe(true);
    expect((await call("instagram_comment_hide", { account: "gram", commentId: COMMENT, hidden: false })).isError).toBe(false);
    expect((await call("instagram_comment_hide", { account: "gram", commentId: OWN_COMMENT })).text).toMatch(/always shows those/);
    expect(writePaths()).toEqual([`${COMMENT}/replies`, COMMENT, COMMENT]);
  });

  it("audits ids and permalinks, never captions or reply text", async () => {
    await call("instagram_photo_publish", { account: "gram", imageUrl: "https://images.example.com/secret.jpg", caption: "Secret caption text" });
    await call("instagram_comment_reply", { account: "gram", commentId: COMMENT, message: "Private reply text" });
    const audit = await readAudit(5);
    expect(audit[0]!.target).toMatch(/@acmecafe \(Instagram 17841400000000001\) media 18000000000000001 https:\/\/www\.instagram\.com\/p\/AAA111\/ comment/);
    const s = JSON.stringify(audit);
    for (const v of ["Secret caption", "Private reply", "secret.jpg", IG_TOKEN]) expect(s).not.toContain(v);
  });

  it("is a publishing service; hiding does not publish; nothing reads as a delete or a DM", () => {
    expect(instagram.defaultRaiseTo).toBe("approve");
    for (const t of instagram.tools) if (t.level === "write") expect(t.publishes === true, t.name).toBe(t.name !== "instagram_comment_hide");
    expect(instagram.tools.map((t) => t.name).some((n) => /delete|message_send|dm/.test(n))).toBe(false);
  });
});
