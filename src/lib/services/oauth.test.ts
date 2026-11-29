/** The generic oauth pieces, exercised with a test-only service (not in the registry). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProviderFetch } from "../providers/env";
import { getAccount, getStore, setStore, upsertAccount, type Account } from "../store";
import { memoryStore } from "../testing/fakeDrive";
import { oauthCallback, oauthStartUrl } from "./connect";
import { apiForAccount } from "./context";
import { clearOAuthTokens, oauthAccessToken, refreshOAuthToken, serviceMissingEnv, type OAuthService } from "./oauth";
import { defineService } from "./types";

const demo = defineService({
  id: "demo",
  name: "Demo Books",
  category: "Money",
  blurb: "Test only.",
  beta: true,
  auth: {
    kind: "oauth",
    authorizeUrl: "https://login.demo.example/authorize",
    tokenUrl: "https://login.demo.example/token",
    revokeUrl: "https://login.demo.example/revoke",
    scopes: ["books.read", "offline_access"],
    pkce: true,
    clientAuth: "basic",
    env: { clientId: "DEMO_CLIENT_ID", clientSecret: "DEMO_CLIENT_SECRET" },
    createUrl: "https://developer.demo.example",
    steps: [],
    readPermissions: [],
    writePermissions: [],
    headers: (c) => ({ Authorization: `Bearer ${c.accessToken}`, "Demo-Tenant": c.config.tenant ?? "" }),
    onConnect: async (_api, { params }) => ({ tenant: params.get("realmId") ?? "" }),
  },
  apiBase: "https://api.demo.example/v1",
  apiHosts: ["api.demo.example"],
  verify: async (api) => ({ identity: (await api.get<{ email: string }>("/me")).email }),
  levels: { read: "r", write: "w" },
  instructions: "",
  docs: "services/README.md",
  tools: [],
}) as OAuthService;

let calls: { url: string; body: string; headers: Record<string, string> }[];
let issued = 0;
/** Optional hook run while the provider answers a refresh (simulates another instance) and a per-token verdict. */
let duringRefresh: ((usedRefreshToken: string) => Promise<void>) | undefined;
let refreshAnswer: ((usedRefreshToken: string) => { access_token: string; refresh_token?: string } | "invalid_grant") | undefined;

beforeEach(() => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  process.env.VAULT_BASE_URL = "https://crossdrive.example.com";
  process.env.VAULT_DEMO_CLIENT_ID = "cid";
  process.env.VAULT_DEMO_CLIENT_SECRET = "csecret";
  setStore(memoryStore());
  clearOAuthTokens();
  calls = [];
  issued = 0;
  duringRefresh = undefined;
  refreshAnswer = undefined;
  setProviderFetch((async (u: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: u, body: String(init?.body ?? ""), headers });
    const url = new URL(u);
    if (url.pathname === "/token") {
      const used = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
      if (duringRefresh) await duringRefresh(used);
      if (refreshAnswer) {
        const a = refreshAnswer(used);
        if (a === "invalid_grant") return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({ ...a, expires_in: 1800 });
      }
      issued++;
      return Response.json({ access_token: `at-${issued}`, refresh_token: `rt-${issued}`, expires_in: 1800, scope: "books.read offline_access" });
    }
    if (url.pathname === "/revoke") return new Response(null, { status: 200 });
    if (url.pathname === "/v1/me") return Response.json({ email: "books@example.com" });
    return new Response("{}", { status: 404 });
  }) as typeof fetch);
});

afterEach(() => {
  setProviderFetch(undefined);
  setStore(undefined);
  for (const k of ["VAULT_ENC_KEY", "VAULT_JWT_SECRET", "VAULT_BASE_URL", "VAULT_DEMO_CLIENT_ID", "VAULT_DEMO_CLIENT_SECRET"]) delete process.env[k];
});

describe("oauth kit", () => {
  it("reports missing app variables by name", () => {
    expect(serviceMissingEnv(demo, {})).toEqual(["CROSSDRIVE_DEMO_CLIENT_ID", "CROSSDRIVE_DEMO_CLIENT_SECRET"]);
    expect(serviceMissingEnv(demo, { CROSSDRIVE_DEMO_CLIENT_ID: "a", CROSSDRIVE_DEMO_CLIENT_SECRET: "b" })).toEqual([]);
  });

  it("starts with signed state and PKCE, exchanges the code, stores config and identity at level read", async () => {
    const start = new URL(await oauthStartUrl(demo, "books", "owner@example.com", false));
    expect(start.origin + start.pathname).toBe("https://login.demo.example/authorize");
    expect(start.searchParams.get("redirect_uri")).toBe("https://crossdrive.example.com/connect/service/demo/callback");
    expect(start.searchParams.get("code_challenge_method")).toBe("S256");
    expect(start.searchParams.get("scope")).toBe("books.read offline_access");
    const params = new URLSearchParams({ state: start.searchParams.get("state")!, code: "c1", realmId: "r-42" });
    await expect(oauthCallback(demo, params, "intruder@example.com")).rejects.toThrow(/different admin/);
    expect(await oauthCallback(demo, params, "owner@example.com")).toBe("books");
    expect(calls[0]!.body).toContain("code_verifier=");
    expect(calls[0]!.headers.Authorization).toBe(`Basic ${Buffer.from("cid:csecret").toString("base64")}`);
    const a = await getAccount("books");
    expect(a).toMatchObject({ provider: "demo", mode: "read", mail: "off", refresh_token: "rt-1", email: "books@example.com", service: { config: { tenant: "r-42" } } });
    expect(calls.at(-1)!.headers["Demo-Tenant"]).toBe("r-42");
  });

  it("refreshes and persists a rotated refresh token compare-and-set", async () => {
    const acct: Account = { label: "books", email: "b", refresh_token: "rt-old", connectedAt: "2026-01-01T00:00:00Z", scopes: ["demo"], provider: "demo" as Account["provider"], mode: "read", mail: "off", service: { config: { tenant: "t" } } };
    await upsertAccount(acct);
    expect(await oauthAccessToken(demo, acct)).toBe("at-1");
    expect((await getAccount("books", { fresh: true })).refresh_token).toBe("rt-1");
    expect(await oauthAccessToken(demo, acct)).toBe("at-1");
    expect(issued).toBe(1);
    const res = await apiForAccount(demo, acct, { readOnly: true }).get<{ email: string }>("/me");
    expect(res.email).toBe("books@example.com");
  });

  const books = (rt: string): Account => ({ label: "books", email: "b", refresh_token: rt, connectedAt: "2026-01-01T00:00:00Z", scopes: ["demo"], provider: "demo" as Account["provider"], mode: "read", mail: "off", service: { config: { tenant: "t" } } });

  it("on a compare-and-set conflict keeps the other instance's refresh token, uses its own access token, and keeps its new refresh token only as a fallback", async () => {
    await upsertAccount(books("rt-0"));
    // While the provider answers our refresh of rt-0, another instance rotates first and stores rt-other.
    duringRefresh = async (used) => {
      if (used === "rt-0") await upsertAccount(books("rt-other"));
    };
    refreshAnswer = (used) => (used === "rt-0" ? { access_token: "at-mine", refresh_token: "rt-mine" } : "invalid_grant");
    expect((await refreshOAuthToken(demo, { label: "books" })).token).toBe("at-mine");
    expect((await getAccount("books", { fresh: true })).refresh_token).toBe("rt-other");

    // If the provider honours only the newer token (rt-mine), the next refresh falls back to it and saves the rotation.
    duringRefresh = undefined;
    refreshAnswer = (used) => (used === "rt-mine" ? { access_token: "at-2", refresh_token: "rt-2" } : "invalid_grant");
    expect((await refreshOAuthToken(demo, { label: "books" })).token).toBe("at-2");
    expect((await getAccount("books", { fresh: true })).refresh_token).toBe("rt-2");
  });

  it("when the other instance's token is the valid one, the next refresh uses it and drops the fallback", async () => {
    await upsertAccount(books("rt-0"));
    duringRefresh = async (used) => {
      if (used === "rt-0") await upsertAccount(books("rt-other"));
    };
    refreshAnswer = (used) => (used === "rt-0" ? { access_token: "at-mine", refresh_token: "rt-mine" } : used === "rt-other" ? { access_token: "at-3", refresh_token: "rt-3" } : "invalid_grant");
    await refreshOAuthToken(demo, { label: "books" });
    duringRefresh = undefined;
    expect((await refreshOAuthToken(demo, { label: "books" })).token).toBe("at-3");
    expect((await getAccount("books", { fresh: true })).refresh_token).toBe("rt-3");
  });

  it("fails loudly when the rotated refresh token cannot be saved, and saves it on the next call", async () => {
    await upsertAccount(books("rt-0"));
    const base = getStore();
    let failWrites = true;
    setStore({ ...base, write: (p, t) => (failWrites && p === "accounts.enc" ? Promise.reject(new Error("store down")) : base.write(p, t)) });
    refreshAnswer = (used) => (used === "rt-0" ? { access_token: "at-a", refresh_token: "rt-a" } : used === "rt-a" ? { access_token: "at-b", refresh_token: "rt-b" } : "invalid_grant");
    await expect(refreshOAuthToken(demo, { label: "books" })).rejects.toThrow(/saving it failed \(store down\)/);
    failWrites = false;
    // rt-0 is spent at the provider; the in-memory rt-a still works and its rotation is saved.
    refreshAnswer = (used) => (used === "rt-a" ? { access_token: "at-b", refresh_token: "rt-b" } : "invalid_grant");
    expect((await refreshOAuthToken(demo, { label: "books" })).token).toBe("at-b");
    expect((await getAccount("books", { fresh: true })).refresh_token).toBe("rt-b");
  });
});
