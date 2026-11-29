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
import { oauthCallback, oauthStartUrl } from "../connect";
import { clearOAuthTokens } from "../oauth";
import { dispatchDue, listOutbox } from "../outbox";
import { registerServiceTools } from "../registrar";
import { escapeLittle, fromLittle, LI_VERSION, toLittle, versionAgeMonths } from "./api";
import { linkedin } from "./service";
import { fakeLinkedin, LI_AT, LI_CLIENT, LI_RT, MEMBER_ID, ORG_URN, OTHER_ORG_ID, POST_OTHER, POST_OWN, type FakeLinkedin } from "./testing/fakeLinkedin";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
const OWNER = "owner@example.com";
const ME = "alex@example.com";
let tools: Record<string, Tool>;
let li: FakeLinkedin;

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
const page = (label: string, mode: Account["mode"], config: Record<string, string> = { authorUrn: ORG_URN, authorKind: "organization", authorName: "Acme Solar", vanityName: "acme-solar" }): Account => ({
  label,
  email: "Asha Rao",
  refresh_token: LI_RT,
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["w_organization_social"],
  provider: "linkedin",
  mode,
  mail: "off",
  service: { config, identity: "Asha Rao" },
});

beforeEach(async () => {
  Object.assign(process.env, {
    VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"),
    VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
    VAULT_BASE_URL: "https://crossdrive.example.com",
    VAULT_LINKEDIN_CLIENT_ID: LI_CLIENT.id,
    VAULT_LINKEDIN_CLIENT_SECRET: LI_CLIENT.secret,
    GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "csecret",
    CRON_SECRET: "cron",
  });
  setStore(memoryStore());
  clearOAuthTokens();
  li = fakeLinkedin();
  setProviderFetch(li.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(page("acme", "write"));
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["linkedin"] }));
});
afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setDriveFetch(undefined);
  setTokenFetch(undefined);
  setStore(undefined);
  for (const k of ["VAULT_LINKEDIN_CLIENT_ID", "VAULT_LINKEDIN_CLIENT_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "CRON_SECRET"]) delete process.env[k];
});

describe("version pin", () => {
  it("LinkedIn-Version is a current month: this fails once the pin is older than 10 months (LinkedIn sunsets after about a year)", () => {
    expect(LI_VERSION).toMatch(/^20\d{2}(0[1-9]|1[0-2])$/);
    expect(versionAgeMonths(new Date()), `bump LI_VERSION (${LI_VERSION}) in src/lib/services/linkedin/api.ts`).toBeLessThanOrEqual(10);
    expect(versionAgeMonths(new Date("2027-09-15T00:00:00Z"), "202611")).toBe(10);
    expect(linkedin.defaultHeaders).toMatchObject({ "LinkedIn-Version": LI_VERSION, "X-Restli-Protocol-Version": "2.0.0" });
  });

  it("an unsupported version gets a clear message", async () => {
    li.failNext = { status: 426, body: { status: 426, code: "NONEXISTENT_VERSION", message: "Requested version 202611 is not active" } };
    const r = await call("linkedin_author", { account: "acme" });
    expect(r.text).toMatch(/no longer accepts API version 202611.*bumps LI_VERSION/);
  });
});

describe("little text format", () => {
  it("escapes every reserved character and turns #words into hashtags", () => {
    expect(escapeLittle("a|b{c}d@e[f]g(h)i<j>k#l\\m*n_o~p")).toBe("a\\|b\\{c\\}d\\@e\\[f\\]g\\(h\\)i\\<j\\>k\\#l\\\\m\\*n\\_o\\~p");
    expect(toLittle("Hello @Acme (see [this]) #solar_power and 5*3")).toBe("Hello \\@Acme \\(see \\[this\\]\\) {hashtag|\\#|solar\\_power} and 5\\*3");
    expect(toLittle("#first word, mid#notatag")).toBe("{hashtag|\\#|first} word, mid\\#notatag");
    expect(fromLittle(toLittle("Plain (text) @x #tag_1 ~ok~"))).toBe("Plain (text) @x #tag_1 ~ok~");
  });

  it("sends the escaped text and never a mention", async () => {
    await call("linkedin_post_create", { account: "acme", text: "Hi @[Someone](urn:li:person:1) #news" });
    const body = li.requests.find((r) => r.method === "POST" && r.path === "/rest/posts")!.body!;
    expect(body.commentary).toBe("Hi \\@\\[Someone\\]\\(urn:li:person:1\\) {hashtag|\\#|news}");
  });
});

async function connect(target: string | undefined, label = "brand") {
  const url = new URL(await oauthStartUrl(linkedin, label, OWNER, false, target));
  expect(url.origin + url.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
  expect(url.searchParams.get("scope")).toContain("w_organization_social");
  return oauthCallback(linkedin, new URLSearchParams({ state: url.searchParams.get("state")!, code: "auth-code" }), OWNER);
}

describe("connect: one label, one author", () => {
  it("binds the only page when no target is given, a named page, or the member's profile", async () => {
    await connect(undefined);
    expect((await getAccount("brand", { fresh: true })).service?.config).toMatchObject({ authorUrn: ORG_URN, authorKind: "organization", authorName: "Acme Solar", memberUrn: `urn:li:person:${MEMBER_ID}` });
    li.adminOrgs = ["2414183", OTHER_ORG_ID];
    await expect(connect(undefined, "brand2")).rejects.toThrow(/administers several pages: Acme Solar \(page:acme-solar\), Beta Wind \(page:beta-wind\)/);
    await expect(oauthStartUrl(linkedin, "brand", OWNER, false, "page:x")).rejects.toThrow(/already connected/);
  });

  it("page:<vanity>, page:<id>, me, and unknown pages", async () => {
    li.adminOrgs = ["2414183", OTHER_ORG_ID];
    const attempt = async (label: string, target: string) => {
      const url = new URL(await oauthStartUrl(linkedin, label, OWNER, false, target));
      return oauthCallback(linkedin, new URLSearchParams({ state: url.searchParams.get("state")!, code: "c" }), OWNER);
    };
    await attempt("wind", "page:beta-wind");
    expect((await getAccount("wind", { fresh: true })).service?.config?.authorUrn).toBe(`urn:li:organization:${OTHER_ORG_ID}`);
    await attempt("acme2", "page:2414183");
    expect((await getAccount("acme2", { fresh: true })).service?.config?.authorName).toBe("Acme Solar");
    await attempt("asha", "me");
    expect((await getAccount("asha", { fresh: true })).service?.config).toMatchObject({ authorKind: "person", authorUrn: `urn:li:person:${MEMBER_ID}`, authorName: "Asha Rao" });
    await expect(attempt("nope", "page:unknown-co")).rejects.toThrow(/does not administer a page "unknown-co"/);
    await expect(oauthStartUrl(linkedin, "bad", OWNER, false, "acme")).rejects.toThrow(/page:<vanity name or id>/);
  });

  it("records when to reconnect; without a refresh token keeps the access token and the card counts down", async () => {
    await connect(undefined);
    const a = await getAccount("brand", { fresh: true });
    expect(a.refresh_token).toBe(LI_RT);
    expect(Date.parse(a.service!.config!.reconnectBy!) - Date.now()).toBeGreaterThan(364 * 86_400_000);
    li.noRefresh = true;
    await upsertAccount({ ...a, label: "old" });
    const url = new URL(await oauthStartUrl(linkedin, "solo", OWNER, false, "me"));
    await oauthCallback(linkedin, new URLSearchParams({ state: url.searchParams.get("state")!, code: "c" }), OWNER);
    const s = await getAccount("solo", { fresh: true });
    expect(s.refresh_token).toBe("");
    expect(s.secrets?.accessToken).toBe(LI_AT);
    const days = (Date.parse(s.service!.config!.reconnectBy!) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(59);
    expect(days).toBeLessThan(61);
    const status = (reconnectBy: string) => ({ label: "solo", provider: "linkedin", token: { ok: true }, reconnectBy }) as unknown as AccountStatus;
    expect(accountHealth(status(new Date(Date.now() + 30 * 86_400_000).toISOString())).tone).toBe("ok");
    expect(accountHealth(status(new Date(Date.now() + 5 * 86_400_000).toISOString()))).toMatchObject({ word: "Needs attention", tone: "warn" });
    expect(accountHealth(status(new Date(Date.now() - 86_400_000).toISOString()))).toMatchObject({ word: "Needs reconnecting", tone: "err" });
  });

  it("an expired sign-in fails a scheduled post loudly as failed with 'reconnect LinkedIn'", async () => {
    await upsertAccount({ ...page("solo", "write"), refresh_token: "", secrets: { accessToken: LI_AT }, service: { config: { authorUrn: ORG_URN, authorKind: "organization", authorName: "Acme Solar", reconnectBy: new Date(Date.now() + 86_400_000).toISOString() }, identity: "Asha Rao" } });
    const at = new Date(Math.floor((Date.now() + 10 * 60_000) / 1000) * 1000).toISOString();
    const q = await call("linkedin_post_create", { account: "solo", text: "Launch at ten", sendAt: at });
    expect(q.json?.queued, q.text).toBe(true);
    const a = await getAccount("solo", { fresh: true });
    await upsertAccount({ ...a, service: { ...a.service, config: { ...a.service!.config, reconnectBy: new Date(Date.now() - 1000).toISOString() } } });
    clearOAuthTokens();
    const r = await dispatchDue({ now: new Date(Date.parse(at) + 1000) });
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.error).toMatch(/reconnect LinkedIn/);
    expect((await listOutbox("solo"))[0]!.state).toBe("failed");
    expect(li.requests.filter((x) => x.method === "POST" && x.path === "/rest/posts")).toEqual([]);
  });
});

describe("errors", () => {
  it("401 says reconnect, 403 names the permission, 429 names the daily limits and is not retried", async () => {
    li.failNext = { status: 401 };
    expect((await call("linkedin_posts", { account: "acme" })).text).toMatch(/Reconnect LinkedIn on \/connect/);
    li.failNext = { status: 403, body: { status: 403, message: "Not enough permissions to access: posts" } };
    expect((await call("linkedin_posts", { account: "acme" })).text).toMatch(/r_organization_social/);
    const before = li.requests.length;
    li.failNext = { status: 429, body: { status: 429, message: "Resource level throttle limit" } };
    const r = await call("linkedin_posts", { account: "acme" });
    expect(r.text).toMatch(/daily call limit.*500 calls a day.*100 a day.*midnight UTC/);
    expect(li.requests.length - before).toBe(1);
  });
});

describe("tools", () => {
  it("reads the bound page, its posts, one post, counts and statistics", async () => {
    expect((await call("linkedin_author", { account: "acme" })).json?.result).toMatchObject({ kind: "page", name: "Acme Solar", followers: 1234, pageUrl: "https://www.linkedin.com/company/acme-solar/" });
    const posts = (await call("linkedin_posts", { account: "acme" })).json?.result as { posts: { urn: string; text: string; url: string }[] };
    expect(posts.posts.map((p) => p.urn)).toEqual([POST_OWN]);
    expect(posts.posts[0]!.text).toBe("Our new #solar plant is live");
    expect(posts.posts[0]!.url).toBe(`https://www.linkedin.com/feed/update/${POST_OWN}/`);
    expect((await call("linkedin_post_social", { account: "acme", postUrn: POST_OWN })).json?.result).toMatchObject({ reactions: { like: 7, praise: 2 }, reactionsTotal: 9, comments: 4 });
    const stats = (await call("linkedin_page_stats", { account: "acme", from: "2026-10-01", to: "2026-10-08" })).json?.result as { rows: { impressions: number }[] };
    expect(stats.rows[0]!.impressions).toBe(331);
    expect((await call("linkedin_page_stats", { account: "acme", from: "2025-01-01", to: "2026-10-08" })).text).toMatch(/at most one year/);
  });

  it("refuses posts by anyone but the bound author", async () => {
    for (const [tool, args] of [
      ["linkedin_post", { postUrn: POST_OTHER }],
      ["linkedin_post_social", { postUrn: POST_OTHER }],
      ["linkedin_post_update", { postUrn: POST_OTHER, text: "x" }],
    ] as const) {
      const r = await call(tool, { account: "acme", ...args });
      expect(r.isError, tool).toBe(true);
      expect(r.text).toMatch(/was not posted by Acme Solar/);
    }
    expect(li.writes()).toEqual([]);
  });

  it("a profile-bound label cannot list posts (r_member_social is closed) and posts as the member", async () => {
    await upsertAccount(page("asha", "write", { authorUrn: `urn:li:person:${MEMBER_ID}`, authorKind: "person", authorName: "Asha Rao" }));
    expect((await call("linkedin_posts", { account: "asha" })).text).toMatch(/r_member_social/);
    const r = await call("linkedin_post_create", { account: "asha", text: "Hello network", visibility: "CONNECTIONS" });
    expect(r.isError, r.text).toBe(false);
    expect(li.requests.find((x) => x.path === "/rest/posts" && x.method === "POST")!.body).toMatchObject({ author: `urn:li:person:${MEMBER_ID}`, visibility: "CONNECTIONS" });
    expect((await call("linkedin_post_create", { account: "acme", text: "x", visibility: "CONNECTIONS" })).text).toMatch(/pages post publicly/);
  });

  it("updates text with a partial update and reshares with reshareContext", async () => {
    await call("linkedin_post_update", { account: "acme", postUrn: POST_OWN, text: "New text" });
    const upd = li.requests.find((x) => x.method === "POST" && x.path.startsWith("/rest/posts/"))!;
    expect(upd.headers.get("x-restli-method")).toBe("PARTIAL_UPDATE");
    expect(upd.body).toEqual({ patch: { $set: { commentary: "New text" } } });
    await call("linkedin_reshare", { account: "acme", postUrn: POST_OTHER });
    expect(li.requests.filter((x) => x.method === "POST" && x.path === "/rest/posts").pop()!.body).toMatchObject({ author: ORG_URN, reshareContext: { parent: POST_OTHER } });
    li.posts.get(POST_OTHER)!.isReshareDisabledByAuthor = true;
    expect((await call("linkedin_reshare", { account: "acme", postUrn: POST_OTHER })).text).toMatch(/disabled resharing/);
  });

  describe("media from Google Drive, uploaded straight to LinkedIn", () => {
    const owner = [{ emailAddress: ME }];
    beforeEach(async () => {
      setDriveFetch(
        fakeDrive([{ label: "personal", email: ME }], {
          root: { id: "root", name: "My Drive", mimeType: "application/vnd.google-apps.folder", owners: owner },
          "1ImgAaaaaaaaaaaa1": { id: "1ImgAaaaaaaaaaaa1", name: "one.jpg", mimeType: "image/jpeg", size: "5", parents: ["root"], owners: owner, content: "IMG01" },
          "1ImgBbbbbbbbbbbb2": { id: "1ImgBbbbbbbbbbbb2", name: "two.png", mimeType: "image/png", size: "6", parents: ["root"], owners: owner, content: "IMG002" },
          "1PdfCcccccccccc3": { id: "1PdfCcccccccccc3", name: "deck.pdf", mimeType: "application/pdf", size: "8", parents: ["root"], owners: owner, content: "%PDF-1.7" },
        }).fetchImpl,
      );
      setTokenFetch((async () => new Response(JSON.stringify({ access_token: "tok-personal", expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch);
      await upsertAccount({ label: "personal", email: ME, refresh_token: "rt", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "read", mail: "off" });
    });
    const img = (fileId: string) => ({ account: "personal", fileId });

    it("plan describes the files and uploads nothing; the run initialises, PUTs the bytes and posts multiImage", async () => {
      const dry = await call("linkedin_post_create", { account: "acme", text: "Two pictures", images: [img("1ImgAaaaaaaaaaaa1"), img("1ImgBbbbbbbbbbbb2")], dryRun: true });
      expect(dry.json?.wouldDo).toMatch(/image from personal Drive: one\.jpg, 5 B; uploaded straight to LinkedIn when sent/);
      expect(li.writes()).toEqual([]);
      const r = await call("linkedin_post_create", { account: "acme", text: "Two pictures", images: [img("1ImgAaaaaaaaaaaa1"), img("1ImgBbbbbbbbbbbb2")], altText: "Panels" });
      expect(r.isError, r.text).toBe(false);
      const puts = li.requests.filter((x) => x.method === "PUT");
      expect(puts.map((p) => [p.host, p.bytes])).toEqual([["www.linkedin.com", 5], ["www.linkedin.com", 6]]);
      const body = li.requests.find((x) => x.method === "POST" && x.path === "/rest/posts")!.body!;
      expect((body.content as { multiImage: { images: { id: string; altText: string }[] } }).multiImage.images).toHaveLength(2);
      const audit = (await readAudit(5)).find((e) => e.tool === "linkedin_post_create")!;
      expect(audit.media?.map((m) => m.fileId)).toEqual(["1ImgAaaaaaaaaaaa1", "1ImgBbbbbbbbbbbb2"]);
      expect(audit.media?.every((m) => m.staged === undefined)).toBe(true);
      expect(JSON.stringify(audit)).not.toContain("Two pictures");
    });

    it("one document post with its title; the wrong type is refused", async () => {
      const r = await call("linkedin_post_create", { account: "acme", text: "Our brochure", document: { file: img("1PdfCcccccccccc3"), title: "Brochure 2026" } });
      expect(r.isError, r.text).toBe(false);
      expect(li.requests.some((x) => x.path === "/rest/documents" && x.query.get("action") === "initializeUpload")).toBe(true);
      expect(li.requests.find((x) => x.method === "POST" && x.path === "/rest/posts")!.body!.content).toMatchObject({ media: { title: "Brochure 2026" } });
      expect((await call("linkedin_post_create", { account: "acme", text: "x", images: [img("1PdfCcccccccccc3")] })).text).toMatch(/this needs image/);
      expect((await call("linkedin_post_create", { account: "acme", text: "x", images: [img("1ImgAaaaaaaaaaaa1")], document: { file: img("1PdfCcccccccccc3"), title: "t" } })).text).toMatch(/at most one of/);
    });

    it("a link card takes a Drive thumbnail", async () => {
      const r = await call("linkedin_post_create", { account: "acme", text: "Read this", link: { url: "https://acme.example.com/blog/1", title: "Our blog", thumbnail: img("1ImgAaaaaaaaaaaa1") } });
      expect(r.isError, r.text).toBe(false);
      expect(li.requests.find((x) => x.method === "POST" && x.path === "/rest/posts")!.body!.content).toMatchObject({ article: { source: "https://acme.example.com/blog/1", title: "Our blog", thumbnail: expect.stringMatching(/^urn:li:image:/) } });
    });
  });
});
