import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../../audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { fakeToken } from "../../testing/fake-token";
import { connectTokenService } from "../connect";
import { approveItem, listOutbox } from "../outbox";
import { registerServiceTools } from "../registrar";
import { facebook } from "./service";
import { COMMENT, COMMENT2, fakeFacebook, OTHER_PAGE, PAGE, PAGE_TOKEN, POST, REPLY, SCHEDULED, SU_TOKEN, type FakeFacebook } from "./testing/fakeFacebook";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let fb: FakeFacebook;
let sleeps: number[];

type Json = Record<string, unknown> & { result?: Record<string, unknown> & { posts?: Record<string, unknown>[] } };

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const parsed = t.def.inputSchema!.safeParse(args);
  if (!parsed.success) return { isError: true, text: parsed.error.message, json: undefined };
  const r = await t.handler(parsed.data as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Json) };
}

const page = (label: string, mode: Account["mode"], config: Record<string, string> = { pageId: PAGE }, token = SU_TOKEN): Account => ({
  label,
  email: "Acme Cafe",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["facebook"],
  provider: "facebook",
  mode,
  mail: "off",
  secrets: { token },
  service: { config, identity: "Acme Cafe" },
});

const inMin = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  fb = fakeFacebook();
  setProviderFetch(fb.fetch);
  sleeps = [];
  setProviderSleep(async (ms) => void sleeps.push(ms));
  await upsertAccount(page("cafe", "write"));
  await upsertAccount(page("cafe-ask", "approve"));
  await upsertAccount(page("cafe-auto", "write", {}));
  fb.requests.length = 0;
  const reg: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer, { full: true, services: ["facebook"] });
  tools = reg;
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
});

describe("tokens", () => {
  it("sends the token in the Authorization header only and uses a derived Page token for Page edges", async () => {
    const r = await call("facebook_posts", { account: "cafe" });
    expect(r.isError, r.text).toBe(false);
    for (const q of fb.requests) expect(new URL(q.url).searchParams.has("access_token")).toBe(false);
    expect(fb.requests[0]).toMatchObject({ path: PAGE, token: SU_TOKEN, query: { fields: "id,name,access_token" } });
    expect(fb.requests[1]).toMatchObject({ path: `${PAGE}/published_posts`, token: PAGE_TOKEN });
    expect(r.text).not.toContain(PAGE_TOKEN);
    expect(r.text).not.toContain(SU_TOKEN);
  });

  it("maps an expired token (190) to plain words without the token", async () => {
    await upsertAccount(page("old", "write", { pageId: PAGE }, fakeToken("", "EAAFake", "OldTokenThatMetaNoLongerAccepts", "000000000000")));
    const r = await call("facebook_page", { account: "old" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/token expired or revoked; replace it on \/connect/);
    expect(r.text).toMatch(/code 190\/463, fbtrace_id AFakeTrace01/);
    expect(r.text).not.toContain("EAAFakeOld");
  });

  it("connects, binding the one Page the token sees when no Page id is given", async () => {
    await connectTokenService(facebook, new URLSearchParams({ label: "fresh", token: SU_TOKEN }), "owner@example.com");
    const a = await getAccount("fresh");
    expect(a.service?.identity).toBe("Acme Cafe");
    expect(a.service?.detail).toMatch(/only Page this token sees/);
    expect(JSON.stringify(await readAudit(5))).not.toContain(SU_TOKEN);
    // The Page found at connect is stored, so the label stays bound even when the token later sees more Pages.
    expect(a.service?.config).toMatchObject({ pageId: PAGE });
    fb.pages.push({ id: "1000000000002", name: "Acme Bakery" });
    const r = await call("facebook_page", { account: "fresh" });
    expect(r.isError, r.text).toBe(false);
    expect(r.json?.result).toMatchObject({ id: PAGE });
  });

  it("refuses to guess when the token sees several Pages, and accepts a pasted Page token", async () => {
    fb.pages.push({ id: "1000000000002", name: "Acme Bakery" });
    const r = await call("facebook_page", { account: "cafe-auto" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/can see 2 Pages.*enter the Page id/);
    expect(fb.writes()).toEqual([]);
    await upsertAccount(page("pagetok", "read", {}, PAGE_TOKEN));
    const p = await call("facebook_page", { account: "pagetok" });
    expect(p.json?.result).toMatchObject({ id: PAGE, followers: 1520 });
  });

  it("refuses a malformed token or Page id before any request", async () => {
    await expect(connectTokenService(facebook, new URLSearchParams({ label: "bad", token: "short" }), "o@example.com")).rejects.toThrow(/does not look right/);
    await expect(connectTokenService(facebook, new URLSearchParams({ label: "bad", token: SU_TOKEN, pageId: "acme" }), "o@example.com")).rejects.toThrow(/Page id does not look right/);
    expect(fb.requests).toHaveLength(0);
  });
});

describe("one Page per label", () => {
  it("refuses posts and comments of other Pages before any write", async () => {
    const other = `${OTHER_PAGE}_2000000000001`;
    for (const [tool, args] of [
      ["facebook_post", { postId: other }],
      ["facebook_comments", { postId: other }],
      ["facebook_post_insights", { postId: other }],
      ["facebook_post_update", { postId: other, message: "x" }],
      ["facebook_comment_reply", { postId: other, commentId: COMMENT, message: "x" }],
      ["facebook_comment_hide", { postId: POST, commentId: "2000000000777_3000000000001" }],
    ] as const) {
      const r = await call(tool, { account: "cafe", ...args });
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toMatch(/only Page this label may act on|is not a comment on post/);
    }
    expect(fb.writes()).toEqual([]);
  });
});

describe("reads", () => {
  it("page, posts with counts and paging, scheduled posts, one post", async () => {
    expect((await call("facebook_page", { account: "cafe" })).json?.result).toMatchObject({ name: "Acme Cafe", category: "Cafe", followers: 1520, likes: 1480 });
    const p = await call("facebook_posts", { account: "cafe", limit: 1 });
    expect(p.json?.result?.posts?.[0]).toMatchObject({ id: POST, reactions: 12, comments: 2, shares: 4 });
    expect(p.json?.result?.next).toBeNull();
    const s = await call("facebook_scheduled_posts", { account: "cafe" });
    expect(s.json?.result?.posts?.[0]).toMatchObject({ id: SCHEDULED, published: false, scheduledFor: expect.stringMatching(/^\d{4}-/) });
    expect((await call("facebook_post", { account: "cafe", postId: SCHEDULED })).json?.result).toMatchObject({ published: false });
  });

  it("comments come with replies and hidden state", async () => {
    const r = await call("facebook_comments", { account: "cafe", postId: POST, replies: 3 });
    const list = r.json?.result?.comments as { id: string; replies: { id: string }[] }[];
    expect(list.map((c) => c.id)).toEqual([COMMENT, COMMENT2]);
    expect(list[0]!.replies.map((x) => x.id)).toEqual([REPLY]);
  });

  it("page insights: current metrics only, day-only metrics asked per day, at most 90 days", async () => {
    const bad = await call("facebook_page_insights", { account: "cafe", since: "2026-11-01", until: "2026-11-20", metrics: ["page_impressions"] });
    expect(bad.isError).toBe(true);
    const r = await call("facebook_page_insights", { account: "cafe", since: "2026-11-01", until: "2026-11-20", metrics: ["page_media_view", "page_follows"], period: "week" });
    expect(r.isError, r.text).toBe(false);
    const q = fb.requests.filter((x) => x.path.endsWith("/insights")).map((x) => [x.query.metric, x.query.period]);
    expect(q).toEqual([
      ["page_media_view", "week"],
      ["page_follows", "day"],
    ]);
    const n = fb.requests.length;
    const long = await call("facebook_page_insights", { account: "cafe", since: "2026-06-01", until: "2026-11-20" });
    expect(long.text).toMatch(/at most 90 days/);
    expect(fb.requests.length).toBe(n);
  });

  it("post insights", async () => {
    const r = await call("facebook_post_insights", { account: "cafe", postId: POST });
    expect(r.json?.result?.metrics).toEqual(expect.arrayContaining([{ metric: "post_reactions_by_type_total", title: "post_reactions_by_type_total", value: { like: 10, love: 2 } }]));
  });
});

describe("error mapping", () => {
  it("names the missing permission", async () => {
    fb.failNext = { count: 1, status: 403, error: { message: "(#200) Requires pages_manage_posts permission to manage the object", code: 200, fbtrace_id: "T1" } };
    const r = await call("facebook_page", { account: "cafe" });
    expect(r.text).toMatch(/lack of permission.*The token needs: pages_manage_posts, pages_show_list/);
  });

  it("rate limits show Meta's usage headers and are not retried", async () => {
    fb.failNext = { count: 1, status: 400, error: { message: "(#32) Page request limit reached", code: 32, fbtrace_id: "T2" }, headers: { "x-business-use-case-usage": '{"1000000000001":[{"type":"pages","call_count":100,"estimated_time_to_regain_access":12}]}' } };
    const r = await call("facebook_page", { account: "cafe" });
    expect(r.text).toMatch(/rate limiting.*code 32.*estimated_time_to_regain_access":12/);
    expect(sleeps).toEqual([]);
  });

  it("an HTTP 429 with Retry-After is retried by the kit", async () => {
    fb.throttle = { count: 1, retryAfter: 2 };
    const r = await call("facebook_page", { account: "cafe" });
    expect(r.isError, r.text).toBe(false);
    expect(sleeps).toEqual([2000]);
  });

  it("Page Publishing Authorization and not-found", async () => {
    fb.failNext = { count: 3, status: 400, error: { message: "Permissions error", error_user_title: "Page Publishing Authorization Required", code: 200, error_subcode: 2424008, fbtrace_id: "T3" } };
    const r = await call("facebook_post_create", { account: "cafe", message: "Hello" });
    expect(r.text).toMatch(/Page Publishing Authorization/);
    expect(fb.writes()).toEqual([]);
    fb.failNext.count = 0;
    const nf = await call("facebook_post", { account: "cafe", postId: `${PAGE}_2000000000555` });
    expect(nf.text).toMatch(/not found, or not visible to this token \(code 100\/33/);
  });
});

describe("writes", () => {
  it("creates a text post now and a link post", async () => {
    const r = await call("facebook_post_create", { account: "cafe", message: "Hello winter", link: "https://acme.example.com/menu" });
    expect(r.json?.result).toMatchObject({ postId: expect.stringMatching(new RegExp(`^${PAGE}_`)), permalink: expect.stringContaining("facebook.com"), scheduledFor: null });
    const w = fb.writes();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ path: `${PAGE}/feed`, token: PAGE_TOKEN, body: { message: "Hello winter", link: "https://acme.example.com/menu" } });
  });

  it("schedules unpublished, 10 minutes to 30 days ahead", async () => {
    for (const schedule of [inMin(5), inMin(31 * 24 * 60), "tomorrow"]) {
      const r = await call("facebook_post_create", { account: "cafe", message: "Later", schedule });
      expect(r.isError, schedule).toBe(true);
    }
    expect(fb.writes()).toEqual([]);
    const ok = await call("facebook_post_create", { account: "cafe", message: "Later", schedule: inMin(120) });
    expect(ok.json?.result?.note).toMatch(/Meta Business Suite/);
    expect(fb.writes()[0]!.body).toMatchObject({ published: false, scheduled_publish_time: expect.any(Number) });
  });

  it("photo posts go by URL, never with a link, and Crossdrive never fetches the URL", async () => {
    const both = await call("facebook_post_create", { account: "cafe", message: "x", link: "https://a.example.com", photoUrl: "https://img.example.com/a.jpg" });
    expect(both.text).toMatch(/either link or photoUrl/);
    const http = await call("facebook_post_create", { account: "cafe", message: "x", photoUrl: "http://img.example.com/a.jpg" });
    expect(http.isError).toBe(true);
    const ok = await call("facebook_post_create", { account: "cafe", message: "Soup!", photoUrl: "https://img.example.com/a.jpg" });
    expect(ok.isError, ok.text).toBe(false);
    expect(fb.writes()[0]).toMatchObject({ path: `${PAGE}/photos`, body: { url: "https://img.example.com/a.jpg", caption: "Soup!" } });
    expect([...fb.hosts]).toEqual(["graph.facebook.com"]);
  });

  it("changes only scheduled posts", async () => {
    const pub = await call("facebook_post_update", { account: "cafe", postId: POST, message: "edit" });
    expect(pub.text).toMatch(/not a scheduled post/);
    const none = await call("facebook_post_update", { account: "cafe", postId: SCHEDULED });
    expect(none.text).toMatch(/new message, a new schedule/);
    const ok = await call("facebook_post_update", { account: "cafe", postId: SCHEDULED, schedule: inMin(600) });
    expect(ok.json?.result).toMatchObject({ changed: ["scheduled_publish_time"] });
  });

  it("replies, likes, hides and unhides comments; the Page's own reply cannot be hidden", async () => {
    expect((await call("facebook_comment_reply", { account: "cafe", postId: POST, commentId: COMMENT, message: "Yes, all of it" })).isError).toBe(false);
    expect((await call("facebook_comment_like", { account: "cafe", postId: POST, commentId: COMMENT })).isError).toBe(false);
    expect((await call("facebook_comment_hide", { account: "cafe", postId: POST, commentId: COMMENT2 })).isError).toBe(false);
    expect(fb.comments.get(COMMENT2)!.is_hidden).toBe(true);
    expect((await call("facebook_comment_hide", { account: "cafe", postId: POST, commentId: COMMENT2, hidden: false })).isError).toBe(false);
    expect(fb.comments.get(COMMENT2)!.is_hidden).toBe(false);
    const own = await call("facebook_comment_hide", { account: "cafe", postId: POST, commentId: REPLY });
    expect(own.text).toMatch(/does not allow the Page to hide/);
    expect(fb.writes().map((w) => w.path)).toEqual([`${COMMENT}/comments`, `${COMMENT}/likes`, COMMENT2, COMMENT2]);
  });

  it("audits ids and permalinks only, never text", async () => {
    await call("facebook_post_create", { account: "cafe", message: "Secret launch plan for the menu" });
    await call("facebook_comment_reply", { account: "cafe", postId: POST, commentId: COMMENT, message: "Private answer text" });
    const audit = await readAudit(5);
    expect(audit.map((e) => e.target)).toEqual([expect.stringMatching(/Acme Cafe \(Page 1000000000001\) post .* comment .* reply /), expect.stringMatching(/post 1000000000001_\d+ https:\/\/www\.facebook\.com/)]);
    const s = JSON.stringify(audit);
    for (const v of ["Secret launch", "Private answer", SU_TOKEN, PAGE_TOKEN]) expect(s).not.toContain(v);
  });

  it("an Ask me first label queues; approval posts exactly once", async () => {
    const r = await call("facebook_post_create", { account: "cafe-ask", message: "Waiting for the owner" });
    expect(r.json).toMatchObject({ queued: true });
    expect(fb.writes()).toEqual([]);
    const [row] = await listOutbox("cafe-ask");
    await approveItem("cafe-ask", row!.id, "owner@example.com");
    expect(fb.writes().map((w) => w.path)).toEqual([`${PAGE}/feed`]);
  });

  it("is a publishing service that suggests Ask me first, and hiding does not publish", () => {
    expect(facebook.defaultRaiseTo).toBe("approve");
    const pub = Object.fromEntries(facebook.tools.filter((t) => t.level === "write").map((t) => [t.name, t.level === "write" && t.publishes === true]));
    expect(pub).toEqual({ facebook_post_create: true, facebook_post_update: true, facebook_comment_reply: true, facebook_comment_hide: false, facebook_comment_like: true });
  });
});
