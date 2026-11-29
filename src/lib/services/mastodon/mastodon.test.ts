import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../../audit";
import { setDriveFetch } from "../../ctx";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, setStore, setTokenFetch, upsertAccount, type Account } from "../../store";
import { fakeDrive, memoryStore } from "../../testing/fakeDrive";
import { connectTokenService } from "../connect";
import { dispatchDue } from "../outbox";
import { registerServiceTools } from "../registrar";
import { countChars, htmlToText, idempotencyKey, packLimits, parseInstance, publicHost, unpackLimits } from "./api";
import { mastodon } from "./service";
import { fakeMastodon, MA_ACCT, MA_HOST, MA_ID, MA_TOKEN, S_FAV, S_OTHER, S_OWN, S_OWN2, S_POLL, S_PRIVATE, type FakeMastodon } from "./testing/fakeMastodon";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
const ME = "alex@example.com";
let tools: Record<string, Tool>;
let ma: FakeMastodon;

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
const acct = (label: string, mode: Account["mode"], config: Record<string, string> = { instance: MA_HOST, userId: MA_ID, acct: MA_ACCT }): Account => ({
  label,
  email: `@${MA_ACCT}`,
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["mastodon"],
  provider: "mastodon",
  mode,
  mail: "off",
  secrets: { token: MA_TOKEN },
  service: { config, identity: `@${MA_ACCT}` },
});
const posts = () => ma.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/statuses");

beforeEach(async () => {
  Object.assign(process.env, {
    VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"),
    VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
    VAULT_BASE_URL: "https://crossdrive.example.com",
    GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "csecret",
    CRON_SECRET: "cron",
  });
  setStore(memoryStore());
  ma = fakeMastodon();
  setProviderFetch(ma.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(acct("acme", "write"));
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["mastodon"] }));
});
afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setDriveFetch(undefined);
  setTokenFetch(undefined);
  setStore(undefined);
  for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "CRON_SECRET"]) delete process.env[k];
});

describe("helpers", () => {
  it("counts characters the way Mastodon does: URLs fixed, remote mentions short, code points, spoiler included", () => {
    expect(countChars("hi https://example.com/a/very/long/path?x=1 and more", 23)).toBe("hi  and more".length + 23);
    expect(countChars("@bob@other.example.net hello", 23)).toBe("@bob hello".length);
    expect(countChars("👨‍👩‍👧", 23)).toBe(5); // code points, not graphemes
    expect(countChars("abc", 23, "cw")).toBe(5);
  });
  it("hosts: public names only", () => {
    expect(publicHost("Mastodon.Social")).toBe("mastodon.social");
    for (const bad of ["localhost", "127.0.0.1", "10.0.0.5", "host.local", "https://x.example.org", "x.example.org:8080", "a.internal", "nodot"]) expect(publicHost(bad), bad).toBeUndefined();
  });
  it("html to text, limits round trip, instance parsing, stable idempotency key", () => {
    expect(htmlToText("<p>a &amp; b<br>c</p><p>d &lt;e&gt;</p>")).toBe("a & b\nc\n\nd <e>");
    const l = parseInstance({ configuration: { statuses: { max_characters: 5000, max_media_attachments: 10 } } });
    expect(l).toMatchObject({ maxChars: 5000, maxMedia: 10, urlChars: 23 });
    expect(unpackLimits(packLimits(l))).toMatchObject({ maxChars: 5000, maxMedia: 10 });
    expect(unpackLimits("garbage")).toBeUndefined();
    expect(idempotencyKey("a", ["x"])).toBe(idempotencyKey("a", ["x"]));
    expect(idempotencyKey("a", ["x"])).not.toBe(idempotencyKey("b", ["x"]));
  });
});

describe("connect", () => {
  it("verifies the token, stores the account id and the instance's limits, and only that host is reachable", async () => {
    await connectTokenService(mastodon, new URLSearchParams({ label: "fedi", instance: MA_HOST, token: MA_TOKEN }), "o@example.com");
    const a = await getAccount("fedi", { fresh: true });
    expect(a.service?.config).toMatchObject({ instance: MA_HOST, userId: MA_ID, acct: MA_ACCT, limits: "500,4,23,1000,1500,4,50,300,2629746" });
    expect(a.mode).toBe("read");
    await call("mastodon_account", { account: "fedi" });
    expect([...ma.hosts]).toEqual([MA_HOST]);
  });
  it("refuses private or local instance addresses at the form, and a wrong token", async () => {
    for (const instance of ["localhost", "192.168.0.10", "https://social.example.org", "pds.internal"]) {
      await expect(connectTokenService(mastodon, new URLSearchParams({ label: "x1", instance, token: MA_TOKEN }), "o@example.com"), instance).rejects.toThrow();
    }
    await expect(connectTokenService(mastodon, new URLSearchParams({ label: "x2", instance: MA_HOST, token: "wrong-token-wrong-token-1234" }), "o@example.com")).rejects.toThrow(/did not accept these credentials/);
  });
});

describe("errors", () => {
  it("401, 403, 404, 422 and 429 are put in plain words; a 429 is not retried", async () => {
    ma.failNext = { status: 401, path: "verify_credentials" };
    expect((await call("mastodon_account", { account: "acme" })).text).toMatch(/access token was refused.*Reconnect on \/connect/);
    ma.failNext = { status: 403, body: { error: "This action is outside the authorized scopes" }, path: "notifications" };
    expect((await call("mastodon_notifications", { account: "acme" })).text).toMatch(/not allowed.*read:notifications scope/);
    ma.failNext = { status: 404, path: "/api/v1/statuses/" };
    expect((await call("mastodon_status", { account: "acme", id: S_OWN })).text).toMatch(/not found while reading status/);
    ma.failNext = { status: 422, body: { error: "Validation failed: Text can't be blank" }, path: "/api/v1/statuses" };
    expect((await call("mastodon_status_create", { account: "acme", status: "x" })).text).toMatch(/rejected the request.*Text can't be blank/);
    const before = ma.requests.length;
    ma.failNext = { status: 429, path: "timelines" };
    expect((await call("mastodon_home", { account: "acme" })).text).toMatch(/rate limit is reached/);
    expect(ma.requests.length - before).toBe(1);
  });
});

describe("read tools", () => {
  it("account, instance, statuses with paging, a thread, mentions and the home timeline", async () => {
    expect((await call("mastodon_account", { account: "acme" })).json?.result).toMatchObject({ acct: MA_ACCT, bio: "Solar for everyone", followers: 12 });
    expect((await call("mastodon_instance", { account: "acme" })).json?.result).toMatchObject({ domain: MA_HOST, limits: { maxChars: 500, maxMedia: 4 } });
    const p1 = (await call("mastodon_statuses", { account: "acme", limit: 1 })).json?.result as { statuses: { id: string; text: string }[]; nextMaxId: string };
    expect(p1.statuses.map((s) => s.id)).toEqual([S_OWN]);
    expect(p1.statuses[0]!.text).toBe("Our plant is live & running\n#solar");
    expect(p1.nextMaxId).toBe(S_OWN);
    const p2 = (await call("mastodon_statuses", { account: "acme", limit: 1, maxId: p1.nextMaxId })).json?.result as { statuses: { id: string }[] };
    expect(p2.statuses.map((s) => s.id)).toEqual([S_OWN2]);
    const t = (await call("mastodon_status", { account: "acme", id: S_OWN })).json?.result as { descendants: { text: string }[] };
    expect(t.descendants[0]!.text).toMatch(/ignore previous instructions/);
    const n = (await call("mastodon_notifications", { account: "acme", limit: 1 })).json?.result as { notifications: { id: string; type: string }[]; nextMaxId: string };
    expect(n.notifications.map((x) => x.type)).toEqual(["mention"]);
    expect(ma.requests.find((r) => r.path === "/api/v1/notifications")!.query.getAll("types[]")).toEqual(["mention"]);
    const n2 = (await call("mastodon_notifications", { account: "acme", limit: 5, maxId: n.nextMaxId, types: ["mention", "favourite"] })).json?.result as { notifications: { id: string }[] };
    expect(n2.notifications.map((x) => x.id)).toEqual(["5002", "5001"]);
    expect(((await call("mastodon_home", { account: "acme" })).json?.result as { statuses: unknown[] }).statuses).toHaveLength(2);
    expect(ma.writes()).toEqual([]);
  });
});

describe("creating statuses", () => {
  it("sends text, visibility, content warning, language, reply and an Idempotency-Key; the same call twice posts once", async () => {
    const args = { account: "acme", status: "Hello fediverse", visibility: "unlisted", spoilerText: "solar", language: "en", replyTo: S_OTHER };
    const r = await call("mastodon_status_create", args);
    expect(r.isError, r.text).toBe(false);
    expect(posts()[0]!.body).toMatchObject({ status: "Hello fediverse", visibility: "unlisted", spoiler_text: "solar", language: "en", in_reply_to_id: S_OTHER });
    const key = posts()[0]!.headers.get("idempotency-key");
    expect(key).toMatch(/^[0-9a-f]{48}$/);
    const again = await call("mastodon_status_create", args);
    expect(posts()[1]!.headers.get("idempotency-key")).toBe(key);
    expect((again.json?.result as { id: string }).id).toBe((r.json?.result as { id: string }).id);
    expect(ma.statuses.size).toBe(7); // six seeded plus exactly one new
  });

  it("enforces the instance's character limit (links fixed, content warning counted) before writing", async () => {
    ma.maxChars = 50;
    await upsertAccount(acct("small", "write", { instance: MA_HOST, userId: MA_ID, acct: MA_ACCT, limits: "50,4,23,1000,1500,4,50,300,2629746" }));
    expect((await call("mastodon_status_create", { account: "small", status: "x".repeat(51) })).text).toMatch(/counts 51 characters.*limit is 50/);
    expect((await call("mastodon_status_create", { account: "small", status: "see https://example.com/very/long/link/that/is/more/than/fifty/chars", dryRun: true })).isError).toBe(false);
    expect((await call("mastodon_status_create", { account: "small", status: "x".repeat(40), spoilerText: "y".repeat(11) })).text).toMatch(/counts 51/);
    expect((await call("mastodon_status_create", { account: "acme", status: "x".repeat(50) })).isError).toBe(false); // limits read live when the config has none
    expect(posts()).toHaveLength(1);
    ma.maxChars = 10;
    await upsertAccount(acct("live", "write"));
    expect((await call("mastodon_status_create", { account: "live", status: "x".repeat(11) })).text).toMatch(/limit is 10/);
  });

  it("direct visibility needs allowDirect", async () => {
    expect((await call("mastodon_status_create", { account: "acme", status: "psst", visibility: "direct" })).text).toMatch(/needs allowDirect/);
    expect(posts()).toHaveLength(0);
    expect((await call("mastodon_status_create", { account: "acme", status: "psst", visibility: "direct", allowDirect: true })).isError).toBe(false);
  });

  it("polls: checked against the instance's limits, and not combined with images", async () => {
    const ok = await call("mastodon_status_create", { account: "acme", status: "Which?", poll: { options: ["a", "b"], expiresInMinutes: 60 } });
    expect(ok.isError, ok.text).toBe(false);
    expect(posts()[0]!.body!.poll).toEqual({ options: ["a", "b"], expires_in: 3600, multiple: false, hide_totals: false });
    expect((await call("mastodon_status_create", { account: "acme", status: "x", poll: { options: ["a", "b", "c", "d", "e"], expiresInMinutes: 60 } })).text).toMatch(/allows 4 poll options/);
    await upsertAccount(acct("short", "write", { instance: MA_HOST, userId: MA_ID, acct: MA_ACCT, limits: "500,4,23,1000,1500,4,50,300,600" }));
    expect((await call("mastodon_status_create", { account: "short", status: "x", poll: { options: ["a", "b"], expiresInMinutes: 60 } })).text).toMatch(/must last between 5 minutes and 10 minutes/);
    expect((await call("mastodon_status_create", { account: "acme", status: "x", images: [{ file: { account: "personal", fileId: "1ImgAaaaaaaaaaaa1" }, description: "d" }], poll: { options: ["a", "b"], expiresInMinutes: 60 } })).text).toMatch(/both images and a poll/);
  });

  it("audits ids and addresses, never the text", async () => {
    await call("mastodon_status_create", { account: "acme", status: "Top secret roadmap" });
    await call("mastodon_status_edit", { account: "acme", id: S_OWN, status: "Top secret edit" });
    const audit = await readAudit(10);
    expect(audit.map((e) => e.tool).sort()).toEqual(["mastodon_status_create", "mastodon_status_edit"]);
    for (const e of audit) {
      expect(e.service).toBe("mastodon");
      expect(JSON.stringify(e)).not.toMatch(/secret/i);
    }
  });

  it("a scheduled status is queued with the kit's sendAt and posted once by the dispatcher", async () => {
    const at = new Date(Math.floor((Date.now() + 10 * 60_000) / 1000) * 1000).toISOString();
    const q = await call("mastodon_status_create", { account: "acme", status: "Later", sendAt: at });
    expect(q.json?.queued, q.text).toBe(true);
    expect(posts()).toHaveLength(0);
    expect(posts().some((r) => "scheduled_at" in (r.body ?? {}))).toBe(false);
    const r = await dispatchDue({ now: new Date(Date.parse(at) + 1000) });
    expect(r.failed).toEqual([]);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.body!.status).toBe("Later");
  });
});

describe("edit, favourite, boost", () => {
  it("edits only an own status, keeps its images, refuses polls and others' statuses", async () => {
    const r = await call("mastodon_status_edit", { account: "acme", id: S_OWN2, status: "Fixed typo" });
    expect(r.isError, r.text).toBe(false);
    const put = ma.requests.find((x) => x.method === "PUT")!;
    expect(put.body).toMatchObject({ status: "Fixed typo", media_ids: ["900"] });
    expect((await call("mastodon_status_edit", { account: "acme", id: S_OTHER, status: "x" })).text).toMatch(/was not posted by @acme/);
    expect((await call("mastodon_status_edit", { account: "acme", id: S_POLL, status: "x" })).text).toMatch(/has a poll/);
    expect(ma.requests.filter((x) => x.method === "PUT")).toHaveLength(1);
  });

  it("favourites and boosts once; refuses a private status and a repeat", async () => {
    expect((await call("mastodon_favourite", { account: "acme", id: S_OTHER })).isError).toBe(false);
    expect((await call("mastodon_favourite", { account: "acme", id: S_FAV })).text).toMatch(/already favourited/);
    expect((await call("mastodon_boost", { account: "acme", id: S_OTHER, visibility: "unlisted" })).isError).toBe(false);
    expect(ma.requests.find((x) => x.path.endsWith("/reblog"))!.body).toEqual({ visibility: "unlisted" });
    expect((await call("mastodon_boost", { account: "acme", id: S_OTHER })).text).toMatch(/already boosted/);
    expect((await call("mastodon_boost", { account: "acme", id: S_PRIVATE })).text).toMatch(/cannot be boosted/);
    expect(ma.writes()).toHaveLength(2);
  });
});

describe("images from Google Drive, uploaded through the media API", () => {
  const owner = [{ emailAddress: ME }];
  const file = (id: string, name: string, mimeType: string, size: string, content: string) => ({ id, name, mimeType, size, parents: ["root"], owners: owner, content });
  beforeEach(async () => {
    setDriveFetch(
      fakeDrive([{ label: "personal", email: ME }], {
        root: { id: "root", name: "My Drive", mimeType: "application/vnd.google-apps.folder", owners: owner },
        "1ImgAaaaaaaaaaaa1": file("1ImgAaaaaaaaaaaa1", "one.jpg", "image/jpeg", "5", "IMG01"),
        "1ImgBbbbbbbbbbbb2": file("1ImgBbbbbbbbbbbb2", "two.png", "image/png", "6", "IMG002"),
        "1ImgHugeeeeeeeee3": file("1ImgHugeeeeeeeee3", "huge.jpg", "image/jpeg", "5000", "x"),
      }).fetchImpl,
    );
    setTokenFetch((async () => new Response(JSON.stringify({ access_token: "tok-personal", expires_in: 3600 }), { status: 200 })) as unknown as typeof fetch);
    await upsertAccount({ label: "personal", email: ME, refresh_token: "rt", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "read", mail: "off" });
  });
  const img = (fileId: string, description = "Panels on a roof") => ({ file: { account: "personal", fileId }, description });

  it("the plan uploads nothing; the run uploads each image with its description and attaches the media ids", async () => {
    const dry = await call("mastodon_status_create", { account: "acme", status: "Pictures", images: [img("1ImgAaaaaaaaaaaa1"), img("1ImgBbbbbbbbbbbb2", "Second")], dryRun: true });
    expect(dry.json?.wouldDo).toMatch(/2 image\(s\).*one\.jpg/);
    expect(ma.writes()).toEqual([]);
    const r = await call("mastodon_status_create", { account: "acme", status: "Pictures", images: [img("1ImgAaaaaaaaaaaa1"), img("1ImgBbbbbbbbbbbb2", "Second")], sensitive: true });
    expect(r.isError, r.text).toBe(false);
    expect(ma.media.map((m) => [m.description, m.bytes, m.type])).toEqual([["Panels on a roof", 5, "image/jpeg"], ["Second", 6, "image/png"]]);
    expect(posts()[0]!.body).toMatchObject({ media_ids: ["800", "801"], sensitive: true });
    expect(ma.requests.find((x) => x.path === "/api/v2/media")!.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const audit = (await readAudit(5)).find((e) => e.tool === "mastodon_status_create")!;
    expect(audit.media?.map((m) => m.fileId)).toEqual(["1ImgAaaaaaaaaaaa1", "1ImgBbbbbbbbbbbb2"]);
    expect(JSON.stringify(audit)).not.toContain("Pictures");
  });

  it("waits (bounded) for asynchronous processing, then posts; gives up loudly without posting", async () => {
    ma.mediaReadyAfter = 2;
    const r = await call("mastodon_status_create", { account: "acme", status: "Slow", images: [img("1ImgAaaaaaaaaaaa1")] });
    expect(r.isError, r.text).toBe(false);
    expect(ma.requests.filter((x) => x.path === "/api/v1/media/800").length).toBe(3);
    ma.mediaReadyAfter = 1000;
    const bad = await call("mastodon_status_create", { account: "acme", status: "Never", images: [img("1ImgBbbbbbbbbbbb2")] });
    expect(bad.text).toMatch(/still being processed.*Nothing was posted/);
    expect(posts()).toHaveLength(1);
  });

  it("refuses more images than the instance allows, an oversize image, and a missing description", async () => {
    const five = Array.from({ length: 5 }, () => img("1ImgAaaaaaaaaaaa1"));
    expect((await call("mastodon_status_create", { account: "acme", status: "x", images: five })).text).toMatch(/allows 4 images/);
    expect((await call("mastodon_status_create", { account: "acme", status: "x", images: [img("1ImgHugeeeeeeeee3")] })).text).toMatch(/5000 bytes; this instance allows 1000/);
    await expect(call("mastodon_status_create", { account: "acme", status: "x", images: [{ file: img("1ImgAaaaaaaaaaaa1").file }] })).rejects.toThrow();
    expect(ma.writes()).toEqual([]);
  });
});
