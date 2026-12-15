/**
 * Several Notion workspaces, each under its own label, connected the three ways: an integration secret, a personal
 * access token, or "Sign in with Notion" (ServiceDef.signIn). The sign-in runs against the strict token endpoint of
 * fakeNotion (JSON only, Basic auth, Notion-Version, rotating refresh tokens). No network.
 */
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, loadAccounts, setStore, updateAccount } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { checkServiceAccount, connectTokenService, oauthCallback, oauthStartUrl, revokeServiceAccount } from "../connect";
import { assertServiceShape } from "../index";
import { clearOAuthTokens, defForAccount, serviceMissingEnv, signInView } from "../oauth";
import { registerServiceTools } from "../registrar";
import { notion } from "./service";
import { ACME_WORKSPACE, CLIENT_WORKSPACE, fakeNotion, ID, NOTION_OAUTH_CLIENT, NOTION_PAT, NOTION_TOKEN, type FakeNotion } from "./testing/fakeNotion";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
const OWNER = "owner@example.com";
const ENV = {
  VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"),
  VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
  VAULT_BASE_URL: "https://crossdrive.example.com",
  VAULT_NOTION_CLIENT_ID: NOTION_OAUTH_CLIENT.id,
  VAULT_NOTION_CLIENT_SECRET: NOTION_OAUTH_CLIENT.secret,
};
let fake: FakeNotion;
let tools: Record<string, Tool>;

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  return { isError: r.isError === true, text: r.content[0]?.text ?? "" };
}

/** Start the sign-in for `label`, then come back from Notion's screen with a code for `workspace`. */
async function signIn(label: string, opts: { reconnect?: boolean; workspace?: { id: string; name: string }; note?: { notice?: string } } = {}) {
  const start = new URL(await oauthStartUrl(notion, label, OWNER, opts.reconnect === true));
  const code = fake.oauth.issueCode(opts.workspace);
  return oauthCallback(notion, new URLSearchParams({ state: start.searchParams.get("state")!, code }), OWNER, opts.note);
}

const OTHER_WORKSPACE = { id: "c0000000-0000-4000-8000-0000000000c2", name: "Personal" };

beforeEach(() => {
  Object.assign(process.env, ENV);
  setStore(memoryStore());
  clearOAuthTokens();
  fake = fakeNotion();
  setProviderFetch(fake.fetch);
  setProviderSleep(async () => undefined);
  const collected: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (n: string, d: Tool["def"], h: Handler) => void (collected[n] = { def: d, handler: h }) } as unknown as McpServer, { full: true, services: ["notion"] });
  tools = collected;
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  clearOAuthTokens();
  for (const k of Object.keys(ENV)) delete process.env[k];
});

describe("Sign in with Notion", () => {
  it("opens Notion's authorise screen for a user, with no scope and no PKCE, back to this server's callback", async () => {
    const start = new URL(await oauthStartUrl(notion, "client-co", OWNER, false));
    expect(start.origin + start.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(start.searchParams.get("client_id")).toBe(NOTION_OAUTH_CLIENT.id);
    expect(start.searchParams.get("redirect_uri")).toBe("https://crossdrive.example.com/connect/service/notion/callback");
    expect(start.searchParams.get("response_type")).toBe("code");
    expect(start.searchParams.get("owner")).toBe("user");
    expect(start.searchParams.has("scope")).toBe(false);
    expect(start.searchParams.has("code_challenge")).toBe(false);
    expect(start.searchParams.get("state")).toBeTruthy();
  });

  it("stores the workspace under its label, read only, with the refresh token; the exchange is JSON with Basic auth and Notion-Version", async () => {
    expect(await signIn("client-co")).toBe("client-co");
    const a = await getAccount("client-co");
    expect(a).toMatchObject({ provider: "notion", mode: "read", mail: "off", service: { identity: "Crossdrive", detail: CLIENT_WORKSPACE.name, config: { connectedWith: "sign-in", workspaceId: CLIENT_WORKSPACE.id } } });
    expect(a.refresh_token).toBeTruthy();
    expect(a.secrets ?? {}).toEqual({});
    const exchange = fake.oauth.calls[0]!;
    expect(exchange.headers["content-type"]).toBe("application/json");
    expect(exchange.headers["notion-version"]).toBe("2026-03-11");
    expect(exchange.auth).toBe(`Basic ${Buffer.from(`${NOTION_OAUTH_CLIENT.id}:${NOTION_OAUTH_CLIENT.secret}`).toString("base64")}`);
    expect(exchange.body).toMatchObject({ grant_type: "authorization_code", redirect_uri: "https://crossdrive.example.com/connect/service/notion/callback" });
    expect(exchange.body).not.toHaveProperty("client_secret");
  });

  it("tools on a signed-in label call Notion with that sign-in's access token; refreshing rotates and saves the refresh token", async () => {
    await signIn("client-co");
    const first = (await getAccount("client-co")).refresh_token;
    clearOAuthTokens();
    fake.requests.length = 0;
    const r = await call("notion_page", { account: "client-co", page: ID.home });
    expect(r.isError).toBe(false);
    const refresh = fake.oauth.calls.at(-1)!;
    expect(refresh.body).toMatchObject({ grant_type: "refresh_token", refresh_token: first });
    expect(refresh.headers["content-type"]).toBe("application/json");
    const page = fake.requests.find((x) => x.path === `/v1/pages/${ID.home}`)!;
    expect(page.auth).toMatch(/^Bearer ntn_fakeSignInAccessToken2/);
    const saved = (await getAccount("client-co", { fresh: true })).refresh_token;
    expect(saved).not.toBe(first);
    expect(fake.oauth.refreshTokens.has(saved)).toBe(true);
    expect(fake.oauth.refreshTokens.has(first)).toBe(false);
  });

  it("keeps several workspaces side by side: two sign-ins and an integration secret, each label reaching its own", async () => {
    await signIn("client-co");
    await signIn("partner", { workspace: { id: "c0000000-0000-4000-8000-0000000000c2", name: "Partner Ltd" } });
    await connectTokenService(notion, new URLSearchParams({ label: "work", token: NOTION_TOKEN }), OWNER);
    const accounts = await loadAccounts(true);
    expect(accounts.map((a) => [a.label, a.service?.detail])).toEqual(
      expect.arrayContaining([
        ["client-co", "Client Co"],
        ["partner", "Partner Ltd"],
        ["work", "Acme HQ"],
      ]),
    );
    fake.requests.length = 0;
    await call("notion_page", { account: "work", page: ID.home });
    await call("notion_page", { account: "partner", page: ID.home });
    const auths = fake.requests.filter((x) => x.path === `/v1/pages/${ID.home}`).map((x) => x.auth);
    expect(auths[0]).toBe(`Bearer ${NOTION_TOKEN}`);
    expect(auths[1]).not.toBe(`Bearer ${NOTION_TOKEN}`);
  });

  it("a refused consent or a reused code connects nothing", async () => {
    const start = new URL(await oauthStartUrl(notion, "nope", OWNER, false));
    const state = start.searchParams.get("state")!;
    await expect(oauthCallback(notion, new URLSearchParams({ state, error: "access_denied" }), OWNER)).rejects.toThrow(/Notion consent failed: access_denied/);
    const start2 = new URL(await oauthStartUrl(notion, "nope", OWNER, false));
    await expect(oauthCallback(notion, new URLSearchParams({ state: start2.searchParams.get("state")!, code: "never-issued" }), OWNER)).rejects.toThrow(/invalid_grant/);
    expect((await loadAccounts(true)).map((a) => a.label)).not.toContain("nope");
  });

  it("without the client id and secret the token form still works and the sign-in says what is missing", async () => {
    delete process.env.VAULT_NOTION_CLIENT_ID;
    delete process.env.VAULT_NOTION_CLIENT_SECRET;
    expect(serviceMissingEnv(notion)).toEqual([]);
    expect(serviceMissingEnv(signInView(notion)!)).toEqual(["CROSSDRIVE_NOTION_CLIENT_ID", "CROSSDRIVE_NOTION_CLIENT_SECRET"]);
    await expect(oauthStartUrl(notion, "x", OWNER, false)).rejects.toThrow(/Notion app is not configured \(CROSSDRIVE_NOTION_CLIENT_ID \/ CROSSDRIVE_NOTION_CLIENT_SECRET\)/);
    await connectTokenService(notion, new URLSearchParams({ label: "work", token: NOTION_TOKEN }), OWNER);
    expect((await getAccount("work")).service?.identity).toBe("Crossdrive");
  });
});

describe("Personal access tokens and switching how a label connects", () => {
  it("accepts a personal access token (no integration prefix) and checks it against /users/me", async () => {
    fake.tokens.add(NOTION_PAT);
    await connectTokenService(notion, new URLSearchParams({ label: "client-pat", token: NOTION_PAT }), OWNER);
    const a = await getAccount("client-pat");
    expect(a).toMatchObject({ provider: "notion", mode: "read", secrets: { token: NOTION_PAT }, service: { identity: "Alice Example", config: { credentialKind: "person" } } });
    expect(a.service?.config?.connectedWith).toBeUndefined();
    expect(a.service?.config?.workspaceId).toBeUndefined();
    await expect(connectTokenService(notion, new URLSearchParams({ label: "bad", token: "has spaces in it, not a token" }), OWNER)).rejects.toThrow(/does not look right/);
  });

  it("a token label can be reconnected by sign-in and back; nothing of the old way is kept and switching ends the sign-in at Notion", async () => {
    await connectTokenService(notion, new URLSearchParams({ label: "work", token: NOTION_TOKEN }), OWNER);
    await signIn("work", { reconnect: true, workspace: ACME_WORKSPACE });
    let a = await getAccount("work", { fresh: true });
    expect(a.secrets ?? {}).toEqual({});
    expect(a.refresh_token).toBeTruthy();
    expect(defForAccount(notion, a).auth.kind).toBe("oauth");
    await connectTokenService(notion, new URLSearchParams({ label: "work", token: NOTION_TOKEN, reconnect: "1" }), OWNER);
    a = await getAccount("work", { fresh: true });
    expect(fake.oauth.revoked).toHaveLength(1);
    expect(fake.oauth.refreshTokens.size).toBe(0);
    expect(a.refresh_token).toBe("");
    expect(a.service?.config?.connectedWith).toBeUndefined();
    expect(defForAccount(notion, a)).toBe(notion);
    fake.requests.length = 0;
    await call("notion_page", { account: "work", page: ID.home });
    expect(fake.requests.at(-1)!.auth).toBe(`Bearer ${NOTION_TOKEN}`);
  });

  it("the health check refreshes a sign-in and only reads for a token; disconnect ends a sign-in at Notion and leaves a token alone", async () => {
    await signIn("client-co");
    await connectTokenService(notion, new URLSearchParams({ label: "work", token: NOTION_TOKEN }), OWNER);
    const before = fake.oauth.calls.length;
    await checkServiceAccount(await getAccount("work", { fresh: true }));
    expect(fake.oauth.calls.length).toBe(before);
    const r = await checkServiceAccount(await getAccount("client-co", { fresh: true }));
    expect(fake.oauth.calls.length).toBe(before + 1);
    expect(r.expiresInSec).toBeGreaterThan(0);
    expect(await revokeServiceAccount(await getAccount("client-co", { fresh: true }))).toBe(true);
    const revoke = fake.oauth.calls.at(-1)!;
    expect(revoke.path).toBe("/v1/oauth/revoke");
    expect(revoke.headers["notion-version"]).toBe("2026-03-11");
    expect(String(revoke.headers["content-type"])).toMatch(/^application\/json/);
    expect(Object.keys(revoke.body ?? {})).toEqual(["token"]);
    expect(fake.oauth.refreshTokens.size).toBe(0);
    const n = fake.requests.length;
    expect(await revokeServiceAccount(await getAccount("work", { fresh: true }))).toBe(false);
    expect(fake.requests.length).toBe(n);
  });
});

describe("a label stays one workspace", () => {
  it("refuses a reconnect that reaches another workspace, changes nothing, and ends the new grant", async () => {
    await signIn("client-co");
    await updateAccount("client-co", { mode: "write" });
    const before = await getAccount("client-co", { fresh: true });
    await expect(signIn("client-co", { reconnect: true, workspace: OTHER_WORKSPACE })).rejects.toThrow(/workspace "Personal", but "client-co" is "Client Co".*Nothing was connected/);
    const after = await getAccount("client-co", { fresh: true });
    expect(after.refresh_token).toBe(before.refresh_token);
    expect(after.mode).toBe("write");
    expect(after.service?.config?.workspaceId).toBe(CLIENT_WORKSPACE.id);
    expect(fake.oauth.revoked).toHaveLength(1);
  });

  it("refuses a pasted integration secret for another workspace on a signed-in label", async () => {
    await signIn("client-co");
    await expect(connectTokenService(notion, new URLSearchParams({ label: "client-co", token: NOTION_TOKEN, reconnect: "1" }), OWNER)).rejects.toThrow(/workspace "Acme HQ", but "client-co" is "Client Co"/);
    expect((await getAccount("client-co", { fresh: true })).service?.config?.connectedWith).toBe("sign-in");
  });

  it("signing in again to the same workspace keeps the level; a change of method or an unconfirmed workspace puts it back to read only", async () => {
    await signIn("client-co");
    await updateAccount("client-co", { mode: "write" });
    const same: { notice?: string } = {};
    await signIn("client-co", { reconnect: true, note: same });
    expect((await getAccount("client-co", { fresh: true })).mode).toBe("write");
    expect(same.notice).toBeUndefined();

    fake.tokens.add(NOTION_PAT);
    const widened: { notice?: string } = {};
    await connectTokenService(notion, new URLSearchParams({ label: "client-co", token: NOTION_PAT, reconnect: "1" }), OWNER, widened);
    const a = await getAccount("client-co", { fresh: true });
    expect(a.mode).toBe("read");
    expect(widened.notice).toMatch(/"client-co" is back to Read only/);

    // Renewing the personal access token: Notion reports no workspace for it, so the level is reset again.
    await updateAccount("client-co", { mode: "approve" });
    const renewed: { notice?: string } = {};
    await connectTokenService(notion, new URLSearchParams({ label: "client-co", token: NOTION_PAT, reconnect: "1" }), OWNER, renewed);
    expect((await getAccount("client-co", { fresh: true })).mode).toBe("read");
    expect(renewed.notice).toBeTruthy();
  });

  it("replacing an integration secret with a new one for the same workspace keeps the level", async () => {
    await connectTokenService(notion, new URLSearchParams({ label: "work", token: NOTION_TOKEN }), OWNER);
    await updateAccount("work", { mode: "write" });
    const note: { notice?: string } = {};
    await connectTokenService(notion, new URLSearchParams({ label: "work", token: NOTION_TOKEN, reconnect: "1" }), OWNER, note);
    expect((await getAccount("work", { fresh: true })).mode).toBe("write");
    expect(note.notice).toBeUndefined();
  });
});

describe("a public connection without refresh tokens", () => {
  it("keeps Notion's non-expiring access token, encrypted with the account, and the tools use it", async () => {
    fake.oauth.noRefreshToken = true;
    await signIn("old-app");
    const a = await getAccount("old-app", { fresh: true });
    expect(a.refresh_token).toBe("");
    expect(a.secrets?.accessToken).toBeTruthy();
    clearOAuthTokens();
    fake.requests.length = 0;
    const r = await call("notion_page", { account: "old-app", page: ID.home });
    expect(r.isError).toBe(false);
    expect(fake.requests.at(-1)!.auth).toBe(`Bearer ${a.secrets!.accessToken}`);
    expect(await revokeServiceAccount(a)).toBe(true);
    expect(fake.oauth.revoked).toEqual([a.secrets!.accessToken]);
  });
});

describe("the kit's second way to connect", () => {
  it("is only for token services, and the sign-in marker is not a token field name", () => {
    expect(() => assertServiceShape({ ...signInView(notion)!, signIn: notion.signIn })).toThrow(/only a second way to connect a token service/);
    const auth = notion.auth.kind === "token" ? notion.auth : undefined;
    expect(() => assertServiceShape({ ...notion, auth: { ...auth!, fields: [...auth!.fields, { name: "connectedWith", label: "x", secret: false }] } })).toThrow(/bad field name connectedWith/);
  });
});

describe("Notion's token endpoint is strict", () => {
  it("the kit's token calls carry what Notion requires; a form body or a missing Notion-Version is refused in Notion's words", async () => {
    const formBody = await fake.fetch("https://api.notion.com/v1/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Notion-Version": "2026-03-11", Authorization: `Basic ${Buffer.from(`${NOTION_OAUTH_CLIENT.id}:${NOTION_OAUTH_CLIENT.secret}`).toString("base64")}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code: fake.oauth.issueCode() }),
    });
    expect(formBody.status).toBe(400);
    const noVersion = await fake.fetch("https://api.notion.com/v1/oauth/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: "x" }) });
    expect(((await noVersion.json()) as { code: string }).code).toBe("missing_version");
    await signIn("client-co");
    expect(fake.oauth.calls.at(-1)!.headers["notion-version"]).toBe("2026-03-11");
  });
});
