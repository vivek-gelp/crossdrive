import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAudit } from "../../audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { connectTokenService } from "../connect";
import { apiForAccount } from "../context";
import { approveItem, listOutbox } from "../outbox";
import { registerServiceTools } from "../registrar";
import { createPosts, postizHost, toPostizHtml } from "./api";
import { postiz } from "./service";
import { setPostizPollDelay } from "./tools-write";
import { CH_BSKY, CH_FOREIGN, CH_LI, CH_OFF, CH_X, fakePostiz, OTHER_ORG_KEY, POSTIZ_ADDRESS, POSTIZ_HOST, POSTIZ_KEY, type FakePostiz } from "./testing/fakePostiz";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
type Json = Record<string, unknown> & { result?: Record<string, unknown> };

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let pz: FakePostiz;

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const parsed = t.def.inputSchema!.safeParse(args);
  if (!parsed.success) return { isError: true, text: parsed.error.message, json: undefined };
  const r = await t.handler(parsed.data as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Json) };
}

const acct = (label: string, mode: Account["mode"], key = POSTIZ_KEY, address = POSTIZ_ADDRESS): Account => ({
  label,
  email: "Acme Holdings",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["postiz"],
  provider: "postiz",
  mode,
  mail: "off",
  secrets: { apiKey: key },
  service: { config: { address, organizationId: "org-acme" }, identity: "Acme Holdings" },
});

const inMin = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const createdTypes = () => pz.created.map((b) => b.type);

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  pz = fakePostiz();
  setProviderFetch(pz.fetch);
  setProviderSleep(async () => undefined);
  setPostizPollDelay(0);
  await upsertAccount(acct("social", "write"));
  await upsertAccount(acct("social-ask", "approve"));
  await upsertAccount(acct("social-read", "read"));
  pz.requests.length = 0;
  const reg: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer, { full: true, services: ["postiz"] });
  tools = reg;
});

afterEach(() => {
  vi.useRealTimers();
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setPostizPollDelay(undefined);
  setStore(undefined);
});

describe("address and key", () => {
  it("normalises the address to one public https host", () => {
    expect(postizHost({ address: "Social.Example.com" })).toBe(POSTIZ_HOST);
    expect(postizHost({ address: "https://social.example.com/api/public/v1/" })).toBe(POSTIZ_HOST);
    expect(postizHost({ address: "https://social.example.com:443" })).toBe(POSTIZ_HOST);
    for (const bad of ["http://social.example.com", "https://10.0.0.5", "192.168.1.20", "localhost", "https://localhost", "postiz", "postiz.internal", "postiz.local", "box.lan", "a.home.arpa", "https://[::1]", "social.example.com:8443"]) {
      expect(() => postizHost({ address: bad }), bad).toThrow(/Postiz:/);
    }
  });

  it("connects, naming the organisation from GET /me, and sends the raw key in Authorization to that host only", async () => {
    await connectTokenService(postiz, new URLSearchParams({ label: "fresh", address: "social.example.com", apiKey: POSTIZ_KEY }), "owner@example.com");
    const a = await getAccount("fresh");
    expect(a.service).toMatchObject({ identity: "Acme Holdings", detail: `Postiz at ${POSTIZ_HOST}`, config: { address: "social.example.com", organizationId: "org-acme" } });
    expect(a.mode).toBe("read");
    expect(pz.requests[0]).toMatchObject({ method: "GET", path: "me", auth: POSTIZ_KEY });
    expect(pz.requests[0]!.auth).not.toMatch(/^Bearer /);
    expect([...pz.hosts]).toEqual([POSTIZ_HOST]);
    expect(JSON.stringify(await readAudit(5))).not.toContain(POSTIZ_KEY);
  });

  it("falls back to /is-connected on a Postiz without /me", async () => {
    pz.hasMe = false;
    await connectTokenService(postiz, new URLSearchParams({ label: "older", address: POSTIZ_ADDRESS, apiKey: POSTIZ_KEY }), "owner@example.com");
    expect((await getAccount("older")).service?.identity).toBe(POSTIZ_HOST);
  });

  it("refuses an internal address or http before any request, and a rejected key without storing it", async () => {
    for (const address of ["http://social.example.com", "https://127.0.0.1", "postiz.internal"]) {
      await expect(connectTokenService(postiz, new URLSearchParams({ label: "bad", address, apiKey: POSTIZ_KEY }), "o@example.com")).rejects.toThrow(/Postiz address does not look right|private or internal|Nothing was stored/);
    }
    expect(pz.requests).toHaveLength(0);
    const wrong = POSTIZ_KEY.replace(/.$/, "x");
    await expect(connectTokenService(postiz, new URLSearchParams({ label: "bad", address: POSTIZ_ADDRESS, apiKey: wrong }), "o@example.com")).rejects.toThrow(/rejected the API key \(401\)/);
    await expect(getAccount("bad")).rejects.toThrow();
  });

  it("maps a rejected key on a tool call to plain words without the key", async () => {
    await upsertAccount(acct("stale", "write", POSTIZ_KEY.replace(/.$/, "z")));
    const r = await call("postiz_channels", { account: "stale" });
    expect(r.text).toMatch(/rejected the API key \(401\).*Replace token on \/connect/);
    expect(r.text).not.toContain(POSTIZ_KEY.slice(0, 20));
  });
});

describe("reading", () => {
  it("lists channels with platform, customer and state, filtered by customer", async () => {
    const all = await call("postiz_channels", { account: "social-read" });
    const ids = (all.json?.result?.channels as { id: string }[]).map((c) => c.id);
    expect(ids).toEqual([CH_LI, CH_X, CH_BSKY, CH_OFF]);
    expect(all.json?.result?.channels).toContainEqual({ id: CH_LI, platform: "linkedin-page", name: "Acme Ltd", handle: "acme-ltd", customer: { id: "cust-acme", name: "Acme" }, disabled: false });
    const acme = await call("postiz_channels", { account: "social-read", customer: "cust-acme" });
    expect((acme.json?.result?.channels as { id: string }[]).map((c) => c.id)).toEqual([CH_LI, CH_BSKY]);
    expect(pz.requests.at(-1)!.query).toEqual({ group: "cust-acme" });
  });

  it("lists posts with failure text, public URL and readable text; filters by state and channel", async () => {
    const r = await call("postiz_posts", { account: "social-read" });
    const posts = r.json?.result?.posts as Record<string, unknown>[];
    expect(posts.map((p) => p.id)).toEqual(["p-pub", "p-err", "p-olddraft", "p-queued", "p-draft"]);
    expect(posts.find((p) => p.id === "p-err")).toMatchObject({ state: "ERROR", error: "Token expired, please reconnect the channel", channel: { id: CH_X, platform: "x" } });
    expect(posts.find((p) => p.id === "p-queued")).toMatchObject({ text: "Queued & ready" });
    const pub = await call("postiz_posts", { account: "social-read", state: "PUBLISHED" });
    expect(pub.json?.result?.posts).toEqual([expect.objectContaining({ id: "p-pub", url: "https://www.linkedin.com/feed/update/urn:li:share:1" })]);
    const ch = await call("postiz_posts", { account: "social-read", channel: CH_BSKY });
    expect((ch.json?.result?.posts as { id: string }[]).map((p) => p.id).sort()).toEqual(["p-olddraft", "p-queued"]);
    const tooWide = await call("postiz_posts", { account: "social-read", from: "2026-01-01", to: "2026-12-31" });
    expect(tooWide.text).toMatch(/At most 120 days/);
  });

  it("reads one post, a channel's rules and its next slot; refuses a channel of another organisation", async () => {
    expect((await call("postiz_post", { account: "social-read", postId: "p-draft" })).json?.result).toMatchObject({ id: "p-draft", state: "DRAFT", text: "Draft text for Acme", settings: { __type: "linkedin-page" } });
    const rules = await call("postiz_channel_rules", { account: "social-read", channel: CH_X });
    expect(rules.json?.result).toMatchObject({ maxLength: 280, settings: { required: ["who_can_reply_post"] } });
    expect((await call("postiz_next_slot", { account: "social-read", channel: CH_LI })).json?.result?.next).toMatch(/^\d{4}-/);
    const foreign = await call("postiz_channel_rules", { account: "social-read", channel: CH_FOREIGN });
    expect(foreign.text).toMatch(/not in this label's Postiz organisation/);
  });

  it("reads media and analytics", async () => {
    expect((await call("postiz_media", { account: "social-read", search: "launch" })).json?.result).toMatchObject({ pages: 1, media: [{ id: "m-ready", name: "launch.png" }] });
    expect((await call("postiz_channel_analytics", { account: "social-read", channel: CH_LI, days: "7" })).json?.result).toMatchObject({ days: 7, metrics: [{ metric: "Followers", change: 2.4 }] });
    expect(pz.requests.at(-1)).toMatchObject({ path: `analytics/${CH_LI}`, query: { date: "7" } });
    expect((await call("postiz_post_analytics", { account: "social-read", postId: "p-pub" })).json?.result).toMatchObject({ metrics: [{ metric: "Likes" }] });
  });
});

describe("publishing now is impossible", () => {
  it("no tool takes a type, and every create sends schedule or draft", async () => {
    for (const t of postiz.tools) expect(Object.keys(t.input), t.name).not.toContain("type");
    const sneaky = await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_BSKY, text: "Hello", type: "now" }], when: inMin(60), type: "now" });
    expect(sneaky.isError).toBe(true);
    expect(pz.writes()).toEqual([]);
    await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_BSKY, text: "Hello" }], when: inMin(60) });
    await call("postiz_post_draft", { account: "social", posts: [{ channel: CH_BSKY, text: "Hello" }], when: inMin(60) });
    expect(createdTypes()).toEqual(["schedule", "draft"]);
    for (const w of pz.writes()) expect(JSON.stringify(w.body)).not.toMatch(/"type":"now"/);
  });

  it("createPosts refuses type now and a past time even when called directly", async () => {
    const api = apiForAccount(postiz, await getAccount("social"), { readOnly: false });
    await expect(createPosts(api, { type: "now", date: inMin(60), shortLink: false, tags: [], posts: [] })).rejects.toThrow(/only creates drafts and scheduled posts/);
    await expect(createPosts(api, { type: "schedule", date: inMin(-1), shortLink: false, tags: [], posts: [] })).rejects.toThrow(/time that has passed/);
    expect(pz.writes()).toEqual([]);
  });

  it("refuses a time in the past or under 5 minutes away, and a time without a zone", async () => {
    for (const when of [inMin(-10), inMin(2)]) {
      const r = await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_LI, text: "Hi" }], when });
      expect(r.text).toMatch(/never asks Postiz to publish immediately/);
    }
    expect((await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_LI, text: "Hi" }], when: "2026-12-01T10:00:00" })).isError).toBe(true);
    expect(pz.writes()).toEqual([]);
  });

  it("an approval that comes after the publish time is refused and tells the owner to reject and re-plan", async () => {
    const q = await call("postiz_post_schedule", { account: "social-ask", posts: [{ channel: CH_LI, text: "Launch day" }], when: inMin(30) });
    expect(q.json).toMatchObject({ queued: true });
    expect(String(q.json?.wouldDo)).toMatch(/If approval comes after that time, it is refused/);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    const [row] = await listOutbox("social-ask");
    await expect(approveItem("social-ask", row!.id, "owner@example.com")).rejects.toThrow(/in the past.*reject it there and ask the assistant to plan it again/);
    expect(pz.writes()).toEqual([]);
  });

  it("an approval in time schedules exactly once with type schedule", async () => {
    const q = await call("postiz_post_schedule", { account: "social-ask", posts: [{ channel: CH_LI, text: "Launch day" }], when: inMin(120) });
    expect(pz.writes()).toEqual([]);
    await approveItem("social-ask", q.json!.approvalId as string, "owner@example.com");
    expect(createdTypes()).toEqual(["schedule"]);
  });

  it("next_slot is resolved at planning and again at approval", async () => {
    const q = await call("postiz_post_schedule", { account: "social-ask", posts: [{ channel: CH_LI, text: "Slot post" }], when: "next_slot" });
    expect(String(q.json?.wouldDo)).toMatch(/next free slot of linkedin-page "Acme Ltd"/);
    const before = pz.requests.filter((r) => r.path === `find-slot/${CH_LI}`).length;
    await approveItem("social-ask", q.json!.approvalId as string, "owner@example.com");
    expect(pz.requests.filter((r) => r.path === `find-slot/${CH_LI}`).length).toBeGreaterThanOrEqual(before + 2);
    expect(Date.parse(String(pz.created[0]!.date))).toBeGreaterThan(Date.now() + 25 * 3600_000);
  });
});

describe("cross-posting", () => {
  it("sends one request for several channels, each with its own text, settings type, thread and the shared media", async () => {
    const r = await call("postiz_post_schedule", {
      account: "social",
      posts: [
        { channel: CH_LI, text: "Long LinkedIn text", thread: ["First comment"], settings: { post_as_images_carousel: false } },
        { channel: CH_X, text: "Short X text", settings: { who_can_reply_post: "everyone" } },
      ],
      mediaIds: ["m-ready"],
      when: inMin(90),
    });
    expect(r.isError, r.text).toBe(false);
    expect(pz.created).toHaveLength(1);
    const body = pz.created[0]!;
    expect(body).toMatchObject({ type: "schedule", shortLink: false, tags: [] });
    const items = body.posts as Record<string, unknown>[];
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      integration: { id: CH_LI },
      value: [
        { content: "<p>Long LinkedIn text</p>", image: [{ id: "m-ready", path: `https://${POSTIZ_HOST}/uploads/a1.png` }] },
        { content: "<p>First comment</p>", image: [] },
      ],
      settings: { post_as_images_carousel: false, __type: "linkedin-page" },
    });
    expect(items[1]).toMatchObject({ integration: { id: CH_X }, settings: { who_can_reply_post: "everyone", __type: "x" } });
    expect((r.json?.result as { posts: unknown[] }).posts).toHaveLength(2);
  });

  it("refuses a channel of another organisation, a disabled one and a duplicate before anything is sent", async () => {
    const foreign = await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_LI, text: "a" }, { channel: CH_FOREIGN, text: "b" }], when: inMin(60) });
    expect(foreign.text).toMatch(/Channel ch-foreign is not in this label's Postiz organisation/);
    expect((await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_OFF, text: "a" }], when: inMin(60) })).text).toMatch(/disabled in Postiz/);
    expect((await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_LI, text: "a" }, { channel: CH_LI, text: "b" }], when: inMin(60) })).text).toMatch(/appears twice/);
    expect(pz.writes()).toEqual([]);
    // The other organisation's key does not see Acme's channels either.
    await upsertAccount(acct("other", "write", OTHER_ORG_KEY));
    expect((await call("postiz_post_schedule", { account: "other", posts: [{ channel: CH_LI, text: "a" }], when: inMin(60) })).text).toMatch(/not in this label's Postiz organisation/);
  });

  it("checks platform settings and length against the channel's rules", async () => {
    const missing = await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_X, text: "hi" }], when: inMin(60) });
    expect(missing.text).toMatch(/"who_can_reply_post" is required/);
    const badEnum = await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_X, text: "hi", settings: { who_can_reply_post: "anyone" } }], when: inMin(60) });
    expect(badEnum.text).toMatch(/must be one of "everyone"/);
    const long = await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_BSKY, text: "x".repeat(301) }], when: inMin(60) });
    expect(long.text).toMatch(/has 301 characters; this channel allows 300/);
    const wrongType = await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_BSKY, text: "x", settings: { __type: "x" } }], when: inMin(60) });
    expect(wrongType.text).toMatch(/does not match/);
    expect(pz.writes()).toEqual([]);
  });

  it("refuses media that is still processing or not in the library", async () => {
    expect((await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_LI, text: "a" }], mediaIds: ["m-proc"], when: inMin(60) })).text).toMatch(/still being adjusted/);
    expect((await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_LI, text: "a" }], mediaIds: ["m-none"], when: inMin(60) })).text).toMatch(/404/);
    expect(pz.writes()).toEqual([]);
  });
});

describe("text to Postiz HTML", () => {
  it("escapes everything and adds only the allowed tags", () => {
    expect(toPostizHtml("Hello <script>alert(1)</script> & \"you\"")).toBe("<p>Hello &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;you&quot;</p>");
    expect(toPostizHtml('<img src=x onerror="alert(1)">')).toBe("<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</p>");
    expect(toPostizHtml("**big** news and __this__\n\n# Title\n- one\n- **two**\nend")).toBe("<p><strong>big</strong> news and <u>this</u></p><p></p><h1>Title</h1><ul><li>one</li><li><strong>two</strong></li></ul><p>end</p>");
    expect(toPostizHtml("**<b>x</b>**")).toBe("<p><strong>&lt;b&gt;x&lt;/b&gt;</strong></p>");
    expect(toPostizHtml("</p><p onclick=x>")).not.toMatch(/<p onclick/);
  });

  it("sends the converted HTML, never the raw markup", async () => {
    await call("postiz_post_draft", { account: "social", posts: [{ channel: CH_BSKY, text: "<a href='javascript:x'>hi</a>" }], when: inMin(60) });
    const content = ((pz.created[0]!.posts as Record<string, unknown>[])[0]!.value as { content: string }[])[0]!.content;
    expect(content).toBe("<p>&lt;a href=&#39;javascript:x&#39;&gt;hi&lt;/a&gt;</p>");
  });
});

describe("errors", () => {
  it("maps the hourly create limit with the wait, and creates nothing", async () => {
    pz.throttle = { count: 1, retryAfter: 1800 };
    const r = await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_LI, text: "a" }], when: inMin(60) });
    expect(r.text).toMatch(/hourly limit is used up \(429.*API_LIMIT, 90 by default; the official docker-compose sets 30\).*wait about 30 minutes/);
    expect(pz.created).toEqual([]);
  });

  it("passes Postiz's validation messages on verbatim", async () => {
    pz.reject = { count: 1, message: ["Instagram should have at least one attachment", "posts.0.settings.post_type must be one of: post, story"] };
    const r = await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_LI, text: "a" }], when: inMin(60) });
    expect(r.text).toContain("Postiz refused the request (400): Instagram should have at least one attachment; posts.0.settings.post_type must be one of: post, story");
  });
});

describe("drafts, status and media", () => {
  it("schedules a draft at its stored date, refuses a draft whose date has passed, and unschedules", async () => {
    const ok = await call("postiz_post_reschedule", { account: "social", postId: "p-draft" });
    expect(ok.isError, ok.text).toBe(false);
    expect(pz.writes().map((w) => [w.method, w.path, w.body])).toEqual([["PUT", "posts/p-draft/status", { status: "schedule" }]]);
    expect(pz.posts.get("p-draft")!.state).toBe("QUEUE");
    const old = await call("postiz_post_reschedule", { account: "social", postId: "p-olddraft" });
    expect(old.text).toMatch(/would publish at once; Crossdrive refuses/);
    expect((await call("postiz_post_reschedule", { account: "social", postId: "p-queued" })).text).toMatch(/already scheduled/);
    const un = await call("postiz_post_unschedule", { account: "social", postId: "p-queued" });
    expect(un.isError, un.text).toBe(false);
    expect(pz.posts.get("p-queued")!.state).toBe("DRAFT");
    expect((await call("postiz_post_unschedule", { account: "social", postId: "p-pub" })).text).toMatch(/only scheduled posts/);
    expect(pz.writes()).toHaveLength(2);
  });

  it("a draft's date that passes while waiting for approval is refused at approval", async () => {
    pz.posts.get("p-draft")!.publishDate = inMin(20);
    const q = await call("postiz_post_reschedule", { account: "social-ask", postId: "p-draft" });
    expect(q.json?.queued).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 3600_000);
    await expect(approveItem("social-ask", q.json!.approvalId as string, "owner@example.com")).rejects.toThrow(/has passed or is under 5 minutes away/);
    expect(pz.writes()).toEqual([]);
  });

  it("imports media by URL without fetching it, and waits a bounded time for an adjustment", async () => {
    const plain = await call("postiz_media_import", { account: "social", url: "https://images.example.com/a.jpg" });
    expect(plain.json?.result).toMatchObject({ status: "ready", url: `https://${POSTIZ_HOST}/uploads/a.jpg` });
    expect(pz.writes()[0]).toMatchObject({ path: "upload-from-url", body: { url: "https://images.example.com/a.jpg", adjust: false } });
    expect([...pz.hosts]).toEqual([POSTIZ_HOST]);
    pz.processingPolls = 2;
    const adj = await call("postiz_media_import", { account: "social", url: "https://images.example.com/v.mp4", adjust: true });
    expect(adj.json?.result).toMatchObject({ status: "ready" });
    pz.processingPolls = 99;
    const slow = await call("postiz_media_import", { account: "social", url: "https://images.example.com/w.mp4", adjust: true });
    expect(slow.json?.result).toMatchObject({ status: "processing", note: expect.stringMatching(/still adjusting/) });
    expect((await call("postiz_media_import", { account: "social", url: "http://images.example.com/a.jpg" })).isError).toBe(true);
  });
});

describe("audit and levels", () => {
  it("audits post ids, channels and the time, never the text", async () => {
    await call("postiz_post_schedule", { account: "social", posts: [{ channel: CH_LI, text: "Secret launch text" }, { channel: CH_BSKY, text: "Another secret line" }], when: inMin(60) });
    const [e] = await readAudit(5);
    expect(e).toMatchObject({ tool: "postiz_post_schedule", service: "postiz", target: expect.stringMatching(/^post-\d+,post-\d+$/), summary: expect.stringMatching(/^scheduled for \d{4}-.*linkedin-page "Acme Ltd", bluesky "Acme on Bluesky"$/) });
    const s = JSON.stringify(await readAudit(5));
    for (const v of ["Secret launch", "Another secret", POSTIZ_KEY]) expect(s).not.toContain(v);
  });

  it("is a publishing service that suggests Ask me first; drafts, unscheduling and imports do not publish", () => {
    expect(postiz.defaultRaiseTo).toBe("approve");
    const pub = Object.fromEntries(postiz.tools.filter((t) => t.level === "write").map((t) => [t.name, t.level === "write" && t.publishes === true]));
    expect(pub).toEqual({ postiz_post_schedule: true, postiz_post_draft: false, postiz_post_reschedule: true, postiz_post_unschedule: false, postiz_media_import: false });
  });

  it("a read-level label cannot write", async () => {
    const r = await call("postiz_post_draft", { account: "social-read", posts: [{ channel: CH_BSKY, text: "x" }], when: inMin(60) });
    expect(r.text).toMatch(/read only; nothing was done/);
    expect(pz.requests).toEqual([]);
  });
});
