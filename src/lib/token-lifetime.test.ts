import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeJwt } from "jose";
import { jwtEnv } from "./config";
import { ADMIN_COOKIE, adminEmail } from "./http";
import { issueAccessToken, issueAdminSession, issueRefreshToken, TTL } from "./jwt";
import { handleTokenRequest, verifyBearer } from "./oauth";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

const KEYS = ["VAULT_JWT_SECRET", "VAULT_BASE_URL", "VAULT_ALLOWED_EMAILS", "VAULT_STATIC_TOKENS"] as const;
let saved: Record<string, string | undefined>;
const now = () => Math.floor(Date.now() / 1000);
const DAY = 24 * 3600;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  process.env.VAULT_JWT_SECRET = randomBytes(32).toString("base64");
  process.env.VAULT_BASE_URL = "https://vault.example.com";
  process.env.VAULT_ALLOWED_EMAILS = "alex@example.com";
  process.env.VAULT_STATIC_TOKENS = "static-token-value-123456";
  jar.clear();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const refresh = (refresh_token: string) => handleTokenRequest(new URLSearchParams({ grant_type: "refresh_token", refresh_token }));

describe("refresh tokens", () => {
  it("are refused once the email is no longer allow-listed", async () => {
    const rt = await issueRefreshToken(jwtEnv(), { email: "alex@example.com", client_id: "cid", scope: "vault" });
    await expect(refresh(rt)).resolves.toMatchObject({ token_type: "Bearer" });
    process.env.VAULT_ALLOWED_EMAILS = "someone-else@example.com";
    await expect(refresh(rt)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("carry the original sign-in time: 90 days is a hard limit, not sliding", async () => {
    const signedIn = now() - 80 * DAY;
    const rt = await issueRefreshToken(jwtEnv(), { email: "alex@example.com", client_id: "cid", scope: "vault" }, { now: signedIn });
    // A token minted before this change (no auth_time): its iat counts as the sign-in time.
    expect(decodeJwt(rt).auth_time).toBeUndefined();
    const next = await refresh(rt);
    const claims = decodeJwt(next.refresh_token);
    expect(claims.auth_time).toBe(signedIn);
    expect(claims.exp).toBe(signedIn + TTL.refresh);
    expect(decodeJwt(next.access_token).exp).toBeLessThanOrEqual(signedIn + TTL.refresh);
    // Ten days later the chain ends, however often it was refreshed.
    vi.useFakeTimers({ now: (signedIn + TTL.refresh + 60) * 1000 });
    try {
      await expect(refresh(next.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("bearer and admin session follow the allow-list", () => {
  it("access tokens of a removed email stop working; static tokens keep working", async () => {
    const at = await issueAccessToken(jwtEnv(), { email: "alex@example.com", client_id: "cid", scope: "vault" });
    const req = new Request("https://vault.example.com/api/mcp");
    await expect(verifyBearer(req, at)).resolves.toMatchObject({ clientId: "cid" });
    process.env.VAULT_ALLOWED_EMAILS = "someone-else@example.com";
    await expect(verifyBearer(req, at)).rejects.toThrow();
    await expect(verifyBearer(req, "static-token-value-123456")).resolves.toMatchObject({ clientId: "static" });
  });

  it("the admin cookie of a removed email is no longer a session", async () => {
    jar.set(ADMIN_COOKIE, await issueAdminSession(jwtEnv(), { email: "alex@example.com" }));
    expect(await adminEmail()).toBe("alex@example.com");
    process.env.VAULT_ALLOWED_EMAILS = "someone-else@example.com";
    expect(await adminEmail()).toBeNull();
  });
});
