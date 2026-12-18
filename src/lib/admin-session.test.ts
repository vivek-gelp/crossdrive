import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jwtEnv } from "./config";
import { csrfToken } from "./csrf";
import { ADMIN_COOKIE } from "./http";
import { issueAdminSession, issueState } from "./jwt";
import { safeNext } from "./safe-next";
import { setStore } from "./store";
import { memoryStore } from "./testing/fakeDrive";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));
vi.mock("./google", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./google")>();
  return {
    ...orig,
    loginRedirectUri: () => "https://vault.example.com/oauth/google-callback",
    exchangeCode: async () => ({ access_token: "a", id_token: "id" }),
    verifyGoogleIdToken: async () => ({ email: "alex@example.com", sub: "1" }),
  };
});

const BASE = "https://vault.example.com";
const KEYS = ["VAULT_JWT_SECRET", "VAULT_BASE_URL", "VAULT_ALLOWED_EMAILS", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  process.env.VAULT_JWT_SECRET = randomBytes(32).toString("base64");
  process.env.VAULT_BASE_URL = BASE;
  process.env.VAULT_ALLOWED_EMAILS = "alex@example.com";
  process.env.GOOGLE_CLIENT_ID = "1234567890-abcdefghijklmnop.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_SECRET = "GOCSPX-test-secret-value";
  jar.clear();
  setStore(memoryStore());
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setStore(undefined);
});

describe("safeNext", () => {
  it("keeps same-origin paths and refuses everything that could leave the site", () => {
    expect(safeNext("/connect?open=work#account-work", BASE)).toBe("/connect?open=work#account-work");
    expect(safeNext("/outbox", BASE)).toBe("/outbox");
    for (const bad of ["//evil.example", "/\\evil.example", "\\\\evil.example", "https://evil.example", "evil.example", "/\t/evil.example", "/\n/evil.example", "", null, undefined, "javascript:alert(1)"]) {
      expect(safeNext(bad, BASE), JSON.stringify(bad)).toBe("/connect");
    }
    // Encoded slashes stay a path on this origin.
    const enc = safeNext("/%2F%2Fevil.example", BASE);
    expect(new URL(enc, BASE).origin).toBe(BASE);
  });
});

describe("admin sign-in redirects stay on this site", () => {
  it("/connect/login puts only a safe next into the state", async () => {
    const { GET } = await import("../../app/connect/login/route");
    const { verifyState } = await import("./jwt");
    for (const next of ["//evil.example", "/\\evil.example"]) {
      const r = await GET(new Request(`${BASE}/connect/login?next=${encodeURIComponent(next)}`));
      expect(r.status).toBe(302);
      const state = new URL(r.headers.get("location")!).searchParams.get("state")!;
      expect((await verifyState(jwtEnv(), state)).next).toBe("/connect");
    }
  });

  it("the Google callback never redirects off-site after admin sign-in", async () => {
    const { GET } = await import("../../app/oauth/google-callback/route");
    for (const next of ["//evil.example", "/\\evil.example", "/connect?open=x"]) {
      const state = await issueState(jwtEnv(), { purpose: "admin", next });
      const r = await GET(new Request(`${BASE}/oauth/google-callback?code=c&state=${encodeURIComponent(state)}`));
      expect(r.status).toBe(302);
      const loc = new URL(r.headers.get("location")!);
      expect(loc.origin).toBe(BASE);
      expect(loc.pathname.startsWith("/connect")).toBe(true);
    }
  });
});

describe("POST /connect/logout", () => {
  async function post(session: string | undefined, csrf: string | undefined, headers: Record<string, string> = {}) {
    const { POST } = await import("../../app/connect/logout/route");
    if (session) jar.set(ADMIN_COOKIE, session);
    return POST(
      new Request(`${BASE}/connect/logout`, {
        method: "POST",
        headers: { ...(session ? { cookie: `${ADMIN_COOKIE}=${session}` } : {}), origin: BASE, "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(csrf ? { csrf } : {}).toString(),
      }),
    );
  }

  it("clears the admin cookie with a valid CSRF token", async () => {
    const session = await issueAdminSession(jwtEnv(), { email: "alex@example.com" });
    const r = await post(session, csrfToken(session, process.env.VAULT_JWT_SECRET!));
    expect(r.status).toBe(303);
    expect(new URL(r.headers.get("location")!).pathname).toBe("/connect");
    expect(r.headers.get("set-cookie")).toMatch(new RegExp(`^${ADMIN_COOKIE}=;.*Max-Age=0`));
  });

  it("refuses a missing token or a cross-site request and keeps the cookie", async () => {
    const session = await issueAdminSession(jwtEnv(), { email: "alex@example.com" });
    expect((await post(session, undefined)).headers.get("set-cookie")).toBeNull();
    expect((await post(session, csrfToken(session, process.env.VAULT_JWT_SECRET!), { origin: "https://evil.example" })).headers.get("set-cookie")).toBeNull();
  });
});

describe("connect start routes refuse cross-site navigation", () => {
  it("every start route sends a cross-site request back to /connect without starting a flow", async () => {
    const session = await issueAdminSession(jwtEnv(), { email: "alex@example.com" });
    jar.set(ADMIN_COOKIE, session);
    const routes: [string, (req: Request) => Promise<Response>][] = [
      ["/connect/start?label=work", (await import("../../app/connect/start/route")).GET],
      ["/connect/microsoft/start?label=work", (await import("../../app/connect/microsoft/start/route")).GET],
      ["/connect/dropbox/start?label=work", (await import("../../app/connect/dropbox/start/route")).GET],
      ["/connect/supabase/start?label=work", (await import("../../app/connect/supabase/start/route")).GET],
    ];
    const svc = (await import("../../app/connect/service/[id]/start/route")).GET;
    routes.push(["/connect/service/github/start?label=gh", (req) => svc(req, { params: Promise.resolve({ id: "github" }) })]);
    for (const [path, GET] of routes) {
      const r = await GET(new Request(`${BASE}${path}`, { headers: { "sec-fetch-site": "cross-site" } }));
      const loc = new URL(r.headers.get("location") ?? `${BASE}/none`);
      expect(loc.origin, path).toBe(BASE);
      expect(loc.pathname, path).toBe("/connect");
      expect(loc.searchParams.get("error"), path).toMatch(/another site/);
    }
    // Same-origin still starts the Google flow.
    const ok = await routes[0]![1](new Request(`${BASE}/connect/start?label=work`, { headers: { "sec-fetch-site": "same-origin" } }));
    expect(new URL(ok.headers.get("location")!).hostname).toBe("accounts.google.com");
  });
});
