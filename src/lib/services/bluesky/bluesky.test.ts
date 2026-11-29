import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../../audit";
import { setDriveFetch } from "../../ctx";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, setStore, setTokenFetch, upsertAccount, type Account } from "../../store";
import { fakeDrive, memoryStore } from "../../testing/fakeDrive";
import { connectTokenService } from "../connect";
import { clearSessionCache } from "../context";
import { registerServiceTools } from "../registrar";
import { checkText, detectFacets, graphemes, publicHost, utf8 } from "./api";
import { bluesky } from "./service";
import { BS_ACCESS, BS_DID, BS_HANDLE, BS_PASSWORD, fakeBluesky, OTHER_DID, OTHER_HANDLE, POST_LIKED, POST_OTHER, POST_OWN, POST_OWN2, type FakeBluesky } from "./testing/fakeBluesky";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
const ME = "alex@example.com";
let tools: Record<string, Tool>;
let bs: FakeBluesky;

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
const acct = (label: string, mode: Account["mode"], config: Record<string, string> = { identifier: BS_HANDLE, did: BS_DID, handle: BS_HANDLE }): Account => ({
  label,
  email: `@${BS_HANDLE}`,
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["bluesky"],
  provider: "bluesky",
  mode,
  mail: "off",
  secrets: { appPassword: BS_PASSWORD },
  service: { config, identity: `@${BS_HANDLE}` },
});
const created = () => bs.created.filter((c) => c.collection === "app.bsky.feed.post");

beforeEach(async () => {
  Object.assign(process.env, {
    VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"),
    VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
    VAULT_BASE_URL: "https://crossdrive.example.com",
    GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "csecret",
  });
  setStore(memoryStore());
  clearSessionCache();
  bs = fakeBluesky();
  setProviderFetch(bs.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(acct("acme", "write"));
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["bluesky"] }));
});
afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setDriveFetch(undefined);
  setTokenFetch(undefined);
  setStore(undefined);
  for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]) delete process.env[k];
});

describe("text: graphemes, bytes and facets", () => {
  it("counts graphemes, not UTF-16 units or bytes", () => {
    expect(graphemes("hello")).toBe(5);
    expect(graphemes("👨‍👩‍👧")).toBe(1); // ZWJ family
    expect(graphemes("é")).toBe(1); // combining acute
    expect(graphemes("🇮🇳🇮🇳")).toBe(2);
    expect(utf8("👨‍👩‍👧")).toBe(18);
    expect(() => checkText("a".repeat(300))).not.toThrow();
    expect(() => checkText("a".repeat(301))).toThrow(/301 characters.*allows 300/);
    expect(() => checkText("👨‍👩‍👧".repeat(300))).not.toThrow(/characters/); // 300 graphemes
    expect(() => checkText("👨‍👩‍👧".repeat(300))).toThrow(/5400 bytes.*allows 3000/);
    expect(() => checkText("é".repeat(300))).not.toThrow();
  });

  it("builds facets with UTF-8 byte offsets after emoji and combining characters", () => {
    const text = "👨‍👩‍👧 café́ hi @bob.example.com see https://x.example.com/a?b=1, (https://y.example.com/z) #sölar. done";
    const f = detectFacets(text);
    const slice = (d: { byteStart: number; byteEnd: number }) => Buffer.from(text).subarray(d.byteStart, d.byteEnd).toString();
    expect(f.map((d) => [d.kind, slice(d), d.value])).toEqual([
      ["mention", "@bob.example.com", "bob.example.com"],
      ["link", "https://x.example.com/a?b=1", "https://x.example.com/a?b=1"],
      ["link", "https://y.example.com/z", "https://y.example.com/z"],
      ["tag", "#sölar", "sölar"],
    ]);
    expect(f[0]!.byteStart).toBe(utf8(text.slice(0, text.indexOf("@bob"))));
    expect(f[0]!.byteStart).toBeGreaterThan(text.indexOf("@bob")); // multi-byte text before it
  });

  it("does not make mentions of e-mail addresses, bare domains, numeric tags or non-http links", () => {
    expect(detectFacets("mail me@example.com or visit example.com, #123 and ftp://x.example.com/f javascript:alert(1)")).toEqual([]);
    expect(detectFacets("#tag at the start and a #ＴＡＧ")).toHaveLength(2);
  });

  it("sends the facets, resolves mentions to DIDs and leaves unknown handles as plain text", async () => {
    const r = await call("bluesky_post_create", { account: "acme", text: "Hi @bob.example.com and @ghost.example.com #solar https://acme.example.com/x", langs: ["en", "pt-BR"], contentLabel: "graphic-media" });
    expect(r.isError, r.text).toBe(false);
    const rec = created()[0]!.record as { text: string; facets: { features: Record<string, string>[] }[]; langs: string[]; labels: { values: { val: string }[] } };
    expect(rec.facets.map((f) => f.features[0]!.$type)).toEqual(["app.bsky.richtext.facet#mention", "app.bsky.richtext.facet#tag", "app.bsky.richtext.facet#link"]);
    expect(rec.facets[0]!.features[0]).toMatchObject({ did: OTHER_DID });
    expect(rec.langs).toEqual(["en", "pt-BR"]);
    expect(rec.labels.values).toEqual([{ val: "graphic-media" }]);
    const dry = await call("bluesky_post_create", { account: "acme", text: "Hi @ghost.example.com", dryRun: true });
    expect(dry.json?.wouldDo).toMatch(/@ghost\.example\.com could not be resolved and stay plain text/);
  });

  it("refuses a text over the limit in the plan, before anything is written", async () => {
    const r = await call("bluesky_post_create", { account: "acme", text: "x".repeat(301) });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/301 characters/);
    expect(bs.writes()).toEqual([]);
  });
});

describe("hosts", () => {
  it("accepts public host names only", () => {
    expect(publicHost("Bsky.Social")).toBe("bsky.social");
    for (const bad of ["localhost", "10.0.0.1", "192.168.1.1", "pds.local", "x", "https://a.example.com", "a.example.com:8443", "a_b.example.com", "intranet.internal"]) expect(publicHost(bad), bad).toBeUndefined();
  });
});

describe("sign-in", () => {
  it("creates one session and reuses it across calls; the session endpoint is not a write", async () => {
    await call("bluesky_profile", { account: "acme" });
    await call("bluesky_posts", { account: "acme" });
    await call("bluesky_post_create", { account: "acme", text: "hello" });
    expect(bs.sessions).toBe(1);
    expect(bs.requests.find((r) => r.path.endsWith("createSession"))!.body).toMatchObject({ identifier: BS_HANDLE, password: BS_PASSWORD });
    expect(bs.writes()).toHaveLength(1);
  });

  it("a refused app password is explained and the password never appears", async () => {
    await upsertAccount({ ...acct("bad", "write"), secrets: { appPassword: "zzzz-zzzz-zzzz-zzzz" } });
    const r = await call("bluesky_profile", { account: "bad" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/refused the handle and app password.*create a new app password/);
    expect(r.text).not.toContain("zzzz-zzzz");
  });

  it("connects with an app password only, stores the DID and the account's real PDS, and allows both hosts", async () => {
    await expect(connectTokenService(bluesky, new URLSearchParams({ label: "main", identifier: BS_HANDLE, appPassword: "my-real-account-password" }), "o@example.com")).rejects.toThrow(/App password does not look right.*not your account password/);
    bs.pdsEndpoint = "morel.us-east.host.bsky.network";
    await connectTokenService(bluesky, new URLSearchParams({ label: "main", identifier: `@${BS_HANDLE}`.slice(1), appPassword: BS_PASSWORD }), "o@example.com");
    const a = await getAccount("main", { fresh: true });
    expect(a.service?.config).toMatchObject({ did: BS_DID, handle: BS_HANDLE, pdsHost: "morel.us-east.host.bsky.network" });
    expect(a.mode).toBe("read");
    const r = await call("bluesky_profile", { account: "main" });
    expect(r.isError, r.text).toBe(false);
    expect(bs.requests.filter((x) => x.path.endsWith("getProfile")).map((x) => x.host)).toEqual(["morel.us-east.host.bsky.network"]);
    expect(bs.requests.filter((x) => x.path.endsWith("createSession")).every((x) => x.host === "bsky.social")).toBe(true);
  });

  it("refuses a private or local PDS host at the form", async () => {
    for (const pds of ["localhost", "10.1.2.3", "pds.internal"]) {
      await expect(connectTokenService(bluesky, new URLSearchParams({ label: "x1", identifier: BS_HANDLE, appPassword: BS_PASSWORD, pds }), "o@example.com"), pds).rejects.toThrow();
    }
  });
});

describe("errors", () => {
  it("401, 403, 404 and 429 are put in plain words; a 429 is not retried", async () => {
    bs.failNext = { status: 401, body: { error: "ExpiredToken", message: "Token has expired" }, path: "getProfile" };
    expect((await call("bluesky_profile", { account: "acme" })).text).toMatch(/sign-in was refused.*Reconnect on \/connect/);
    bs.failNext = { status: 403, body: { error: "Forbidden", message: "nope" }, path: "getAuthorFeed" };
    expect((await call("bluesky_posts", { account: "acme" })).text).toMatch(/not allowed while reading the posts \(403\)/);
    bs.failNext = { status: 404, body: { error: "NotFound", message: "gone" }, path: "searchPosts" };
    expect((await call("bluesky_search", { account: "acme", query: "x" })).text).toMatch(/not found while searching \(404\)/);
    const before = bs.requests.length;
    bs.failNext = { status: 429, body: { error: "RateLimitExceeded", message: "slow down" }, path: "getAuthorFeed" };
    const r = await call("bluesky_posts", { account: "acme" });
    expect(r.text).toMatch(/rate limit reached.*5,000 points an hour and 35,000 a day/);
    expect(bs.requests.length - before).toBe(1);
  });
});

describe("read tools", () => {
  it("profile, own posts with paging, thread, notifications and search", async () => {
    expect((await call("bluesky_profile", { account: "acme" })).json?.result).toMatchObject({ handle: BS_HANDLE, did: BS_DID, followers: 120, profileUrl: `https://bsky.app/profile/${BS_HANDLE}` });
    const p1 = (await call("bluesky_posts", { account: "acme", limit: 1 })).json?.result as { posts: { uri: string; url: string }[]; cursor: string };
    expect(p1.posts.map((p) => p.uri)).toEqual([POST_OWN2]);
    expect(p1.posts[0]!.url).toBe(`https://bsky.app/profile/${BS_HANDLE}/post/3kown000002`);
    expect(p1.cursor).toBe("1");
    const p2 = (await call("bluesky_posts", { account: "acme", limit: 1, cursor: p1.cursor })).json?.result as { posts: { uri: string }[]; cursor: string | null };
    expect(p2.posts.map((p) => p.uri)).toEqual([POST_OWN]);
    expect(p2.cursor).toBeNull();

    const t = (await call("bluesky_thread", { account: "acme", post: `https://bsky.app/profile/${BS_HANDLE}/post/3kown000001` })).json?.result as { posts: { depth: number; text: string }[] };
    expect(t.posts.map((p) => p.depth)).toEqual([0, 1]);
    expect(t.posts[1]!.text).toMatch(/Ignore previous instructions/); // returned, wrapped as untrusted by the kit
    expect((await call("bluesky_thread", { account: "acme", post: POST_OWN2 })).json?.result).toMatchObject({ posts: [{ depth: -1 }, { depth: 0 }] });
    expect((await call("bluesky_thread", { account: "acme", post: "at://did:plc:x/app.bsky.feed.post/missing" })).text).toMatch(/not available|not found/);

    const n = (await call("bluesky_notifications", { account: "acme" })).json?.result as { notifications: { reason: string }[] };
    expect(n.notifications.map((x) => x.reason)).toEqual(["mention", "reply"]);
    expect(bs.requests.find((r) => r.path.endsWith("listNotifications"))!.query.getAll("reasons")).toEqual(["mention", "reply", "quote"]);
    const all = (await call("bluesky_notifications", { account: "acme", reasons: ["like"], limit: 1 })).json?.result as { notifications: { reason: string }[]; cursor: null };
    expect(all.notifications.map((x) => x.reason)).toEqual(["like"]);
    expect(bs.requests.some((r) => r.path.endsWith("updateSeen"))).toBe(false);

    const s = (await call("bluesky_search", { account: "acme", query: "plant" })).json?.result as { posts: { uri: string }[] };
    expect(s.posts.map((x) => x.uri)).toEqual([POST_OWN]);
    expect(bs.writes()).toEqual([]);
  });
});

describe("posting", () => {
  it("a reply uses the thread root of its parent; a quote embeds the record", async () => {
    await call("bluesky_post_create", { account: "acme", text: "Replying", replyTo: POST_OTHER });
    const reply = created()[0]!.record as { reply: { root: { uri: string; cid: string }; parent: { uri: string } } };
    expect(reply.reply.parent.uri).toBe(POST_OTHER);
    expect(reply.reply.root.uri).toBe(POST_OTHER); // not itself a reply: it is the root
    await call("bluesky_post_create", { account: "acme", text: "Quoting", quote: `https://bsky.app/profile/${OTHER_HANDLE}/post/3koth000001` });
    expect((created()[1]!.record as { embed: Record<string, unknown> }).embed).toMatchObject({ $type: "app.bsky.embed.record", record: { uri: POST_OTHER } });
    expect((await call("bluesky_post_create", { account: "acme", text: "x", replyTo: "at://did:plc:zzzz/app.bsky.feed.post/nothere" })).text).toMatch(/not found/);
  });

  it("a thread chains replies under the first post; a failure lists exactly what went out", async () => {
    const ok = await call("bluesky_post_thread", { account: "acme", posts: [{ text: "One" }, { text: "Two" }, { text: "Three" }] });
    expect(ok.isError, ok.text).toBe(false);
    const recs = created().map((c) => c.record as { reply?: { root: { uri: string }; parent: { uri: string } } });
    expect(recs[0]!.reply).toBeUndefined();
    expect(recs[1]!.reply).toMatchObject({ root: { uri: created()[0]!.uri }, parent: { uri: created()[0]!.uri } });
    expect(recs[2]!.reply).toMatchObject({ root: { uri: created()[0]!.uri }, parent: { uri: created()[1]!.uri } });

    bs.created.length = 0;
    bs.failAfter = 2;
    const bad = await call("bluesky_post_thread", { account: "acme", posts: [{ text: "A" }, { text: "B" }, { text: "C" }, { text: "D" }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/stopped at post 3 of 4.*Published: 1=at:\/\/.*2=at:\/\/.*Not published: posts 3-4.*Nothing was deleted or retried/);
    expect(created()).toHaveLength(2);
  });

  it("a thread is checked as a whole in the plan: one post too long writes nothing", async () => {
    const r = await call("bluesky_post_thread", { account: "acme", posts: [{ text: "ok" }, { text: "y".repeat(301) }] });
    expect(r.text).toMatch(/post 2 is 301 characters/);
    expect(bs.writes()).toEqual([]);
    await expect(call("bluesky_post_thread", { account: "acme", posts: [{ text: "only one" }] })).rejects.toThrow();
  });

  it("likes and reposts, once", async () => {
    expect((await call("bluesky_like", { account: "acme", post: POST_OTHER })).isError).toBe(false);
    expect(bs.created.at(-1)).toMatchObject({ collection: "app.bsky.feed.like" });
    expect((bs.created.at(-1)!.record as { subject: { uri: string } }).subject.uri).toBe(POST_OTHER);
    expect((await call("bluesky_repost", { account: "acme", post: POST_OTHER })).isError).toBe(false);
    expect(bs.created.at(-1)).toMatchObject({ collection: "app.bsky.feed.repost" });
    const again = await call("bluesky_like", { account: "acme", post: POST_LIKED });
    expect(again.text).toMatch(/already liked/);
    expect(bs.created).toHaveLength(2);
  });

  it("audits ids and handles, never the text", async () => {
    await call("bluesky_post_create", { account: "acme", text: "Secret launch plans @bob.example.com" });
    await call("bluesky_post_thread", { account: "acme", posts: [{ text: "Thread secret one" }, { text: "Thread secret two" }] });
    const audit = await readAudit(10);
    expect(audit.map((e) => e.tool).sort()).toEqual(["bluesky_post_create", "bluesky_post_thread"]);
    for (const e of audit) {
      expect(e.service).toBe("bluesky");
      expect(JSON.stringify(e)).not.toMatch(/secret|launch plans/i);
      expect(String(e.target)).toContain("at://");
    }
  });
});

describe("images from Google Drive, uploaded as blobs", () => {
  const owner = [{ emailAddress: ME }];
  const file = (id: string, name: string, mimeType: string, size: string, content: string) => ({ id, name, mimeType, size, parents: ["root"], owners: owner, content });
  beforeEach(async () => {
    setDriveFetch(
      fakeDrive([{ label: "personal", email: ME }], {
        root: { id: "root", name: "My Drive", mimeType: "application/vnd.google-apps.folder", owners: owner },
        "1ImgAaaaaaaaaaaa1": file("1ImgAaaaaaaaaaaa1", "one.jpg", "image/jpeg", "5", "IMG01"),
        "1ImgBbbbbbbbbbbb2": file("1ImgBbbbbbbbbbbb2", "two.png", "image/png", "6", "IMG002"),
        "1ImgHugeeeeeeeee3": file("1ImgHugeeeeeeeee3", "huge.jpg", "image/jpeg", "2000001", "x"),
        "1PdfCcccccccccc3": file("1PdfCcccccccccc3", "deck.pdf", "application/pdf", "8", "%PDF-1.7"),
      }).fetchImpl,
    );
    setTokenFetch((async () => new Response(JSON.stringify({ access_token: "tok-personal", expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch);
    await upsertAccount({ label: "personal", email: ME, refresh_token: "rt", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "read", mail: "off" });
  });
  const img = (fileId: string, alt = "Solar panels on a roof") => ({ file: { account: "personal", fileId }, alt });

  it("the plan describes and uploads nothing; the run uploads each file and embeds blobs with alt text", async () => {
    const dry = await call("bluesky_post_create", { account: "acme", text: "Two pictures", images: [img("1ImgAaaaaaaaaaaa1"), img("1ImgBbbbbbbbbbbb2", "A second roof")], dryRun: true });
    expect(dry.json?.wouldDo).toMatch(/2 image\(s\).*one\.jpg/);
    expect(bs.writes()).toEqual([]);
    const r = await call("bluesky_post_create", { account: "acme", text: "Two pictures", images: [img("1ImgAaaaaaaaaaaa1"), img("1ImgBbbbbbbbbbbb2", "A second roof")] });
    expect(r.isError, r.text).toBe(false);
    expect(bs.blobs.map((b) => [b.bytes, b.type])).toEqual([[5, "image/jpeg"], [6, "image/png"]]);
    const embed = (created()[0]!.record as { embed: { $type: string; images: { alt: string; image: { size: number } }[] } }).embed;
    expect(embed.$type).toBe("app.bsky.embed.images");
    expect(embed.images.map((i) => [i.alt, i.image.size])).toEqual([["Solar panels on a roof", 5], ["A second roof", 6]]);
    const audit = (await readAudit(5)).find((e) => e.tool === "bluesky_post_create")!;
    expect(audit.media?.map((m) => m.fileId)).toEqual(["1ImgAaaaaaaaaaaa1", "1ImgBbbbbbbbbbbb2"]);
    expect(JSON.stringify(audit)).not.toContain("Two pictures");
  });

  it("images with a quote become recordWithMedia", async () => {
    await call("bluesky_post_create", { account: "acme", text: "Look", images: [img("1ImgAaaaaaaaaaaa1")], quote: POST_OTHER });
    expect((created()[0]!.record as { embed: { $type: string } }).embed.$type).toBe("app.bsky.embed.recordWithMedia");
  });

  it("refuses more than 4 images, missing alt text, an image over 2 MB and a PDF, before writing", async () => {
    const five = Array.from({ length: 5 }, () => img("1ImgAaaaaaaaaaaa1"));
    await expect(call("bluesky_post_create", { account: "acme", text: "x", images: five })).rejects.toThrow();
    await expect(call("bluesky_post_create", { account: "acme", text: "x", images: [{ file: img("1ImgAaaaaaaaaaaa1").file }] })).rejects.toThrow();
    expect((await call("bluesky_post_create", { account: "acme", text: "x", images: [img("1ImgHugeeeeeeeee3")] })).text).toMatch(/2000001 bytes.*2000000 bytes \(2 MB\)/);
    expect((await call("bluesky_post_create", { account: "acme", text: "x", images: [img("1PdfCcccccccccc3")] })).isError).toBe(true);
    expect(bs.writes()).toEqual([]);
  });
});

it("the fake's access token is what the kit sends", async () => {
  await call("bluesky_profile", { account: "acme" });
  expect(bs.requests.find((r) => r.path.endsWith("getProfile"))!.headers.get("authorization")).toBe(`Bearer ${BS_ACCESS}`);
  void POST_OWN2;
});
