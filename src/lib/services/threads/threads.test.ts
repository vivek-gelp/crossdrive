import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../../audit";
import { accountHealth } from "../../connect-dashboard";
import { setDriveFetch } from "../../ctx";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import type { AccountStatus } from "../../status";
import { getAccount, setStore, setTokenFetch, upsertAccount, type Account } from "../../store";
import { fakeDrive, memoryStore } from "../../testing/fakeDrive";
import { fakeToken } from "../../testing/fake-token";
import { oauthCallback, oauthStartUrl } from "../connect";
import { clearOAuthTokens, oauthCall, oauthClient, type OAuthService } from "../oauth";
import { registerServiceTools } from "../registrar";
import { checkText, threadsLength } from "./api";
import { threads } from "./service";
import { fakeThreads, SEEDED_CONTAINER, T_FOREIGN, T_FOREIGN_REPLY, T_OWN, T_OWN2, T_REPLY, TH_APP, TH_LONG, TH_LONG2, TH_NAME, TH_SHORT, TH_USER, type FakeThreads } from "./testing/fakeThreads";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
const OWNER = "owner@example.com";
const ME = "alex@example.com";
const DAY = 86_400_000;
let tools: Record<string, Tool>;
let th: FakeThreads;

function collect(register: (s: McpServer) => void): Record<string, Tool> {
  const reg: Record<string, Tool> = {};
  register({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer);
  return reg;
}
async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}
const profile = (label: string, mode: Account["mode"], over: { issuedDaysAgo?: number; leftDays?: number; token?: string } = {}): Account => ({
  label,
  email: `@${TH_NAME}`,
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["threads_basic"],
  provider: "threads",
  mode,
  mail: "off",
  secrets: { accessToken: over.token ?? TH_LONG },
  service: {
    config: { userId: TH_USER, username: TH_NAME, reconnectBy: new Date(Date.now() + (over.leftDays ?? 50) * DAY).toISOString(), tokenIssuedAt: new Date(Date.now() - (over.issuedDaysAgo ?? 1) * DAY).toISOString() },
    identity: `@${TH_NAME}`,
  },
});
const creates = () => th.requests.filter((r) => r.method === "POST" && r.path.endsWith("/threads"));
const publishes = () => th.requests.filter((r) => r.method === "POST" && r.path.endsWith("/threads_publish"));

beforeEach(async () => {
  Object.assign(process.env, {
    VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"),
    VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
    VAULT_BASE_URL: "https://crossdrive.example.com",
    VAULT_THREADS_APP_ID: TH_APP.id,
    VAULT_THREADS_APP_SECRET: TH_APP.secret,
    GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "csecret",
    CRON_SECRET: "cron",
  });
  setStore(memoryStore());
  clearOAuthTokens();
  th = fakeThreads();
  setProviderFetch(th.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(profile("acme", "write"));
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["threads"] }));
});
afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setDriveFetch(undefined);
  setTokenFetch(undefined);
  setStore(undefined);
  for (const k of ["VAULT_THREADS_APP_ID", "VAULT_THREADS_APP_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "CRON_SECRET"]) delete process.env[k];
});

describe("text length", () => {
  it("counts characters, with an emoji as its UTF-8 bytes, and limits links", () => {
    expect(threadsLength("hello")).toBe(5);
    expect(threadsLength("😀")).toBe(4);
    expect(threadsLength("👨‍👩‍👧")).toBe(18);
    expect(threadsLength("é")).toBe(1);
    expect(() => checkText("a".repeat(500))).not.toThrow();
    expect(() => checkText("a".repeat(501))).toThrow(/501 characters.*allows 500/);
    expect(() => checkText(`${"a".repeat(490)}😀😀`)).not.toThrow(); // 490 + 8
    expect(() => checkText(`${"a".repeat(495)}😀😀`)).toThrow(/counts 503 characters/);
    expect(() => checkText(Array.from({ length: 6 }, (_, i) => `https://e.example.com/${i}`).join(" "))).toThrow(/6 different links/);
  });
});

describe("connect and token upkeep (the kit's OAuth hooks)", () => {
  async function connect(label = "brand") {
    const url = new URL(await oauthStartUrl(threads, label, OWNER, false));
    expect(url.origin + url.pathname).toBe("https://threads.com/oauth/authorize");
    expect(url.searchParams.get("scope")).toBe("threads_basic threads_content_publish threads_manage_replies threads_read_replies");
    expect(url.searchParams.get("redirect_uri")).toBe("https://crossdrive.example.com/connect/service/threads/callback");
    return oauthCallback(threads, new URLSearchParams({ state: url.searchParams.get("state")!, code: "auth-code" }), OWNER);
  }

  it("exchanges the code, turns the short-lived token into the 60-day one, stores it without a refresh token and counts down to the reconnect", async () => {
    await connect();
    const a = await getAccount("brand", { fresh: true });
    expect(a.refresh_token).toBe("");
    expect(a.secrets?.accessToken).toBe(TH_LONG);
    expect(a.service?.config).toMatchObject({ userId: TH_USER, username: TH_NAME });
    const days = (Date.parse(a.service!.config!.reconnectBy!) - Date.now()) / DAY;
    expect(days).toBeGreaterThan(59);
    expect(days).toBeLessThan(61);
    expect(Date.now() - Date.parse(a.service!.config!.tokenIssuedAt!)).toBeLessThan(60_000);
    const ex = th.requests.find((r) => r.path === "/access_token")!;
    expect(ex.query.get("grant_type")).toBe("th_exchange_token");
    expect(ex.query.get("access_token")).toBe(TH_SHORT);
    expect(a.mode).toBe("read");
    const status = (reconnectBy: string) => ({ label: "brand", provider: "threads", token: { ok: true }, reconnectBy }) as unknown as AccountStatus;
    expect(accountHealth(status(new Date(Date.now() + 30 * DAY).toISOString())).tone).toBe("ok");
    expect(accountHealth(status(new Date(Date.now() + 5 * DAY).toISOString())).tone).toBe("warn");
  });

  it("the token hooks may only call the token endpoint's host", async () => {
    const call = oauthCall(threads as unknown as OAuthService);
    expect(oauthClient(threads as unknown as OAuthService)).not.toBeNull();
    await expect(call.get("https://evil.example.com/steal", {})).rejects.toThrow(/may only call graph\.threads\.com/);
    await expect(call.get("http://graph.threads.com/x", {})).rejects.toThrow(/may only call/);
  });

  it("renews a week-old token on use, stores the new one and its new expiry, keeps the level", async () => {
    await upsertAccount(profile("old", "approve", { issuedDaysAgo: 8, leftDays: 52 }));
    const r = await call("threads_profile", { account: "old" });
    expect(r.isError, r.text).toBe(false);
    const refresh = th.requests.filter((x) => x.path === "/refresh_access_token");
    expect(refresh).toHaveLength(1);
    expect(refresh[0]!.query.get("grant_type")).toBe("th_refresh_token");
    expect(refresh[0]!.query.get("access_token")).toBe(TH_LONG);
    const a = await getAccount("old", { fresh: true });
    expect(a.secrets?.accessToken).toBe(TH_LONG2);
    expect(a.mode).toBe("approve");
    expect(Date.now() - Date.parse(a.service!.config!.tokenIssuedAt!)).toBeLessThan(60_000);
    expect((Date.parse(a.service!.config!.reconnectBy!) - Date.now()) / DAY).toBeGreaterThan(59);
    expect(th.requests.find((x) => x.path.endsWith("/me"))!.headers.get("authorization")).toBe(`Bearer ${TH_LONG2}`);
    await call("threads_posts", { account: "old" });
    expect(th.requests.filter((x) => x.path === "/refresh_access_token")).toHaveLength(1); // cached for this instance
  });

  it("does not renew a young token, and keeps working when Meta refuses the renewal", async () => {
    await call("threads_profile", { account: "acme" });
    expect(th.requests.some((x) => x.path === "/refresh_access_token")).toBe(false);
    th.tokenAgeHours = 2; // Meta: not yet 24 hours old
    await upsertAccount(profile("odd", "write", { issuedDaysAgo: 9 }));
    const r = await call("threads_profile", { account: "odd" });
    expect(r.isError, r.text).toBe(false);
    expect((await getAccount("odd", { fresh: true })).secrets?.accessToken).toBe(TH_LONG);
  });

  it("an expired sign-in fails loudly with the reconnect words and sends nothing", async () => {
    await upsertAccount(profile("gone", "write", { leftDays: -1, issuedDaysAgo: 61 }));
    const r = await call("threads_post_create", { account: "gone", text: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Threads sign-in for gone expired on .*reconnect Threads on \/connect/);
    expect(th.writes()).toEqual([]);
  });
});

describe("errors", () => {
  it("expired token, missing permission, rate limit and not found are put in plain words", async () => {
    th.failNext = { status: 400, body: { error: { message: "Error validating access token", code: 190 } }, path: "/me" };
    expect((await call("threads_profile", { account: "acme" })).text).toMatch(/token expired or revoked; replace it on \/connect/);
    th.failNext = { status: 400, body: { error: { message: "(#10) Application does not have permission", code: 10 } }, path: "/replies" };
    expect((await call("threads_thread", { account: "acme", id: T_OWN })).text).toMatch(/lack of permission.*threads_read_replies/);
    th.failNext = { status: 400, body: { error: { message: "Application request limit reached", code: 4 } }, path: "/threads" };
    expect((await call("threads_posts", { account: "acme" })).text).toMatch(/rate limiting/);
    th.failNext = { status: 404, body: { error: { message: "Unsupported get request", code: 100, error_subcode: 33 } }, path: "/18000000000000001" };
    expect((await call("threads_thread", { account: "acme", id: T_OWN, includeReplies: false })).text).toMatch(/not found/);
  });
});

describe("read tools", () => {
  it("profile, threads with cursor paging, a thread with its replies, and the quotas", async () => {
    expect((await call("threads_profile", { account: "acme" })).json?.result).toMatchObject({ username: TH_NAME, bio: "Solar for everyone", profileUrl: `https://www.threads.com/@${TH_NAME}` });
    const p1 = (await call("threads_posts", { account: "acme", limit: 1 })).json?.result as { threads: { id: string }[]; cursor: string };
    expect(p1.threads.map((t) => t.id)).toEqual([T_OWN2]);
    expect(p1.cursor).toBe("1");
    const p2 = (await call("threads_posts", { account: "acme", limit: 5, cursor: p1.cursor })).json?.result as { threads: { id: string }[]; cursor: string | null };
    expect(p2.threads.map((t) => t.id)).toEqual([T_OWN]);
    expect(p2.cursor).toBeNull();
    const t = (await call("threads_thread", { account: "acme", id: T_OWN })).json?.result as { replies: { id: string; text: string }[] };
    expect(t.replies.map((r) => r.id)).toEqual([T_REPLY]);
    expect(t.replies[0]!.text).toMatch(/Ignore previous instructions/);
    expect(th.requests.find((r) => r.path.endsWith("/replies"))!.query.get("reverse")).toBe("false");
    expect((await call("threads_publishing_limit", { account: "acme" })).json?.result).toEqual({ posts: { used: 3, total: 250 }, replies: { used: 1, total: 1000 } });
    expect(th.writes()).toEqual([]);
  });
});

describe("posting", () => {
  it("a text post: container, status check, publish, permalink; limits and options are sent", async () => {
    const r = await call("threads_post_create", { account: "acme", text: "Hello Threads", replyControl: "followers_only", topicTag: "solar" });
    expect(r.isError, r.text).toBe(false);
    expect(r.json?.result).toMatchObject({ username: TH_NAME, published: true });
    expect(creates()[0]!.body).toEqual({ media_type: "TEXT", text: "Hello Threads", reply_control: "followers_only", topic_tag: "solar" });
    expect(publishes()).toHaveLength(1);
    expect(th.requests.some((x) => x.method === "GET" && x.path.endsWith(`/${[...th.containers.keys()].at(-1)}`))).toBe(true);
    expect(((r.json?.result as { permalink: string }).permalink)).toMatch(/threads\.com\/@acme\.solar\/post\//);
  });

  it("image, video and carousel from https URLs; invalid combinations are refused before anything is written", async () => {
    await call("threads_post_create", { account: "acme", text: "Pic", image: "https://img.example.com/a.jpg", altText: "A roof" });
    expect(creates()[0]!.body).toMatchObject({ media_type: "IMAGE", image_url: "https://img.example.com/a.jpg", alt_text: "A roof", text: "Pic" });
    await call("threads_post_create", { account: "acme", video: "https://img.example.com/a.mp4" });
    expect(creates()[1]!.body).toMatchObject({ media_type: "VIDEO", video_url: "https://img.example.com/a.mp4" });
    const c = await call("threads_post_create", { account: "acme", text: "Both", carousel: [{ type: "image", url: "https://img.example.com/1.jpg" }, { type: "video", url: "https://img.example.com/2.mp4" }] });
    expect(c.isError, c.text).toBe(false);
    const cr = creates().slice(2);
    expect(cr.map((x) => x.body!.media_type)).toEqual(["IMAGE", "VIDEO", "CAROUSEL"]);
    expect(cr[0]!.body!.is_carousel_item).toBe(true);
    expect(String(cr[2]!.body!.children).split(",")).toHaveLength(2);
    expect(publishes()).toHaveLength(3);
    const before = th.writes().length;
    expect((await call("threads_post_create", { account: "acme", image: "https://img.example.com/a.jpg", video: "https://img.example.com/a.mp4" })).text).toMatch(/at most one of image, video or carousel/);
    expect((await call("threads_post_create", { account: "acme" })).text).toMatch(/give text, or media/);
    expect((await call("threads_post_create", { account: "acme", text: "x".repeat(501) })).text).toMatch(/501 characters/);
    expect((await call("threads_post_create", { account: "acme", image: "https://img.example.com/a.jpg", linkAttachment: "https://e.example.com" })).text).toMatch(/only for text-only/);
    expect(th.writes().length).toBe(before);
  });

  it("still processing: says so with the container id; the finish tool publishes once it is ready", async () => {
    th.processingPolls = 1000;
    const r = await call("threads_post_create", { account: "acme", video: "https://img.example.com/big.mp4", text: "Slow" });
    const res = r.json?.result as { published: boolean; containerId: string; note: string };
    expect(res.published).toBe(false);
    expect(res.note).toMatch(/call threads_post_publish_finish with containerId \d+/);
    expect(publishes()).toHaveLength(0);
    const notReady = await call("threads_post_publish_finish", { account: "acme", containerId: res.containerId });
    expect(notReady.text).toMatch(/IN_PROGRESS.*not ready to publish.*Try again in a minute/);
    th.processingPolls = 0;
    const done = await call("threads_post_publish_finish", { account: "acme", containerId: res.containerId });
    expect(done.json?.result).toMatchObject({ published: true });
    expect(publishes()).toHaveLength(1);
  });

  it("a carousel whose items are still processing returns the child ids; finishing creates the carousel", async () => {
    th.processingPolls = 1000;
    const r = await call("threads_post_create", { account: "acme", text: "Set", carousel: [{ type: "image", url: "https://img.example.com/1.jpg" }, { type: "image", url: "https://img.example.com/2.jpg" }] });
    const res = r.json?.result as { published: boolean; childContainerIds: string[] };
    expect(res.published).toBe(false);
    expect(res.childContainerIds).toHaveLength(2);
    th.processingPolls = 0;
    const f = await call("threads_post_publish_finish", { account: "acme", childContainerIds: res.childContainerIds, text: "Set" });
    expect(f.isError, f.text).toBe(false);
    expect(creates().at(-1)!.body).toMatchObject({ media_type: "CAROUSEL", text: "Set" });
    expect(publishes()).toHaveLength(1);
    expect((await call("threads_post_publish_finish", { account: "acme" })).text).toMatch(/either containerId or childContainerIds/);
    expect((await call("threads_post_publish_finish", { account: "acme", containerId: SEEDED_CONTAINER, text: "x" })).text).toMatch(/leave them out/);
  });

  it("a container that Meta cannot process is reported and nothing is published", async () => {
    th.failContainers = true;
    const r = await call("threads_post_create", { account: "acme", video: "https://img.example.com/bad.mp4" });
    expect(r.text).toMatch(/could not process container.*Unsupported video codec.*Nothing was published/);
    expect(publishes()).toHaveLength(0);
  });

  it("checks the daily quota in the plan", async () => {
    th.quotaUsed = 250;
    const r = await call("threads_post_create", { account: "acme", text: "x" });
    expect(r.text).toMatch(/used its publishing limit \(250 of 250/);
    expect(th.writes()).toEqual([]);
    th.quotaUsed = 12;
    expect((await call("threads_post_create", { account: "acme", text: "x", dryRun: true })).json?.wouldDo).toMatch(/12 of 250 API posts used/);
  });
});

describe("replies", () => {
  it("replies to an own thread and to a reply inside it; refuses threads and replies elsewhere", async () => {
    const own = await call("threads_reply_create", { account: "acme", replyToId: T_OWN, text: "Thanks!" });
    expect(own.isError, own.text).toBe(false);
    expect(creates()[0]!.body).toEqual({ media_type: "TEXT", text: "Thanks!", reply_to_id: T_OWN });
    expect((await call("threads_reply_create", { account: "acme", replyToId: T_REPLY, text: "Answering you" })).isError).toBe(false);
    const before = th.writes().length;
    for (const id of [T_FOREIGN, T_FOREIGN_REPLY]) expect((await call("threads_reply_create", { account: "acme", replyToId: id, text: "x" })).text).toMatch(/only replies inside its own threads/);
    expect(th.writes().length).toBe(before);
    th.replyQuotaUsed = 1000;
    expect((await call("threads_reply_create", { account: "acme", replyToId: T_OWN2, text: "x" })).text).toMatch(/used its reply limit \(1000 of 1000/);
  });

  it("audits ids and permalinks, never the text", async () => {
    await call("threads_post_create", { account: "acme", text: "Confidential roadmap" });
    await call("threads_reply_create", { account: "acme", replyToId: T_OWN, text: "Confidential reply" });
    const audit = await readAudit(10);
    expect(audit.map((e) => e.tool).sort()).toEqual(["threads_post_create", "threads_reply_create"]);
    for (const e of audit) {
      expect(e.service).toBe("threads");
      expect(JSON.stringify(e)).not.toMatch(/confidential/i);
      expect(String(e.target)).toContain(`@${TH_NAME} thread `);
    }
  });
});

describe("media from Google Drive", () => {
  const owner = [{ emailAddress: ME }];
  afterEach(() => {
    delete process.env.VAULT_SUPABASE_URL;
    delete process.env.VAULT_SUPABASE_SERVICE_KEY;
  });
  beforeEach(async () => {
    process.env.VAULT_SUPABASE_URL = "https://abcdefghijklmnop.supabase.co";
    process.env.VAULT_SUPABASE_SERVICE_KEY = fakeToken("_", "fake", "service", "role", "key", "0123456789");
    setDriveFetch(
      fakeDrive([{ label: "personal", email: ME }], {
        root: { id: "root", name: "My Drive", mimeType: "application/vnd.google-apps.folder", owners: owner },
        "1ImgWebpppppppp01": { id: "1ImgWebpppppppp01", name: "one.webp", mimeType: "image/webp", size: "5", parents: ["root"], owners: owner, content: "IMG01" },
        "1ImgBigggggggggg2": { id: "1ImgBigggggggggg2", name: "big.png", mimeType: "image/png", size: String(9 * 1024 * 1024), parents: ["root"], owners: owner, content: "x" },
      }).fetchImpl,
    );
    setTokenFetch((async () => new Response(JSON.stringify({ access_token: "tok-personal", expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch);
    await upsertAccount({ label: "personal", email: ME, refresh_token: "rt", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "read", mail: "off" });
  });
  it("refuses a Drive image that Threads cannot take (type or size) in the plan", async () => {
    expect((await call("threads_post_create", { account: "acme", text: "x", image: { account: "personal", fileId: "1ImgWebpppppppp01" } })).text).toMatch(/Threads takes JPEG or PNG/);
    expect((await call("threads_post_create", { account: "acme", text: "x", image: { account: "personal", fileId: "1ImgBigggggggggg2" } })).text).toMatch(/allows 8 MB per image/);
    expect(th.writes()).toEqual([]);
  });
});
