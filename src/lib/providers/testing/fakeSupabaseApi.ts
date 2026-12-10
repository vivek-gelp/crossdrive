/**
 * In-memory fake of the slice of the Supabase Management API (https://api.supabase.com) that the supabase_* tools and
 * the /connect/supabase flow use: OAuth token (authorization_code with PKCE S256, refresh_token with optional rotation)
 * and revoke, organisations, profile, projects (get, list per organisation, create, pause, restore, health), SQL
 * (read-only and full), migrations, logs, advisors, API keys and TypeScript types. Not to be confused with
 * testing/fakeSupabase.ts, which fakes PostgREST for Crossdrive's own storage backend.
 *
 * Access tokens are bound to a set of organisation slugs; project endpoints answer 404 for projects outside them, like
 * the real API is expected to. Every request is recorded (method, path, query, parsed body).
 */
import { createHash, randomBytes } from "node:crypto";
import type { SbApiKey } from "../supabase-api";

export interface FakeSbOrg {
  slug: string;
  name: string;
  plan: string;
}

export interface FakeSbProject {
  ref: string;
  name: string;
  organization_slug: string;
  region: string;
  status: string;
}

export interface FakeSbRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: unknown;
  auth: string | null;
}

export interface FakeSupabaseApi {
  fetch: typeof fetch;
  orgs: Map<string, FakeSbOrg>;
  projects: Map<string, FakeSbProject>;
  migrations: Map<string, { version: string; name?: string }[]>;
  apiKeys: Map<string, SbApiKey[]>;
  requests: FakeSbRequest[];
  /** Refresh tokens that were revoked through /v1/oauth/revoke. */
  revoked: string[];
  /** Live refresh tokens (rotated ones are removed when `rotate` is on). */
  refreshTokens: Map<string, string[]>;
  /** Rows answered by both query endpoints. */
  queryRows: (sql: string, readOnly: boolean) => unknown[];
  logLines: unknown[];
  /** Whether a refresh issues a new refresh token and invalidates the old one. */
  rotate: boolean;
  /** A code as if the user had approved the authorise screen for these organisations. */
  issueCode(challenge: string, orgSlugs: string[], redirectUri: string): string;
  /** A refresh token for these organisations (for accounts seeded straight into the store). */
  issueRefresh(orgSlugs: string[]): string;
  /** A personal access token (sbp_...) reaching these organisations; it never expires. */
  issuePersonalToken(orgSlugs: string[]): string;
  /** Delete a personal access token, as the owner would in the dashboard. */
  deletePersonalToken(token: string): void;
  failNext(status: number, message?: string): void;
  profileEmail: string;
}

const PROJECT_PATH = /^\/v1\/projects\/([a-z]{20})(\/.*)?$/;

export function fakeSupabaseApi(opts: { clientId: string; clientSecret: string; rotate?: boolean }): FakeSupabaseApi {
  const orgs = new Map<string, FakeSbOrg>();
  const projects = new Map<string, FakeSbProject>();
  const migrations = new Map<string, { version: string; name?: string }[]>();
  const apiKeys = new Map<string, SbApiKey[]>();
  const requests: FakeSbRequest[] = [];
  const revoked: string[] = [];
  const codes = new Map<string, { challenge: string; orgs: string[]; redirectUri: string }>();
  const refreshTokens = new Map<string, string[]>();
  const accessTokens = new Map<string, string[]>();
  let fail: { status: number; message: string } | undefined;
  const rand = () => randomBytes(12).toString("hex");

  const json = (status: number, value: unknown) => new Response(value === undefined ? null : JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  const err = (status: number, message: string) => json(status, { message });

  const mintTokens = (orgSlugs: string[], withRefresh: boolean) => {
    const at = `sbat-${rand()}`;
    accessTokens.set(at, orgSlugs);
    const out: Record<string, unknown> = { access_token: at, expires_in: 3600, token_type: "Bearer", project_refs: null, scope: "projects:read database:read" };
    if (withRefresh) {
      const rt = `sbrt-${rand()}`;
      refreshTokens.set(rt, orgSlugs);
      out.refresh_token = rt;
    }
    return out;
  };

  const api: FakeSupabaseApi = {
    fetch: undefined as unknown as typeof fetch,
    orgs,
    projects,
    migrations,
    apiKeys,
    requests,
    revoked,
    refreshTokens,
    queryRows: () => [],
    logLines: [],
    rotate: opts.rotate ?? true,
    profileEmail: "owner@example.com",
    issueCode(challenge, orgSlugs, redirectUri) {
      const code = `code-${rand()}`;
      codes.set(code, { challenge, orgs: orgSlugs, redirectUri });
      return code;
    },
    issueRefresh(orgSlugs) {
      const rt = `sbrt-${rand()}`;
      refreshTokens.set(rt, orgSlugs);
      return rt;
    },
    issuePersonalToken(orgSlugs) {
      // Built at runtime so no literal looks like a real token (push protection).
      const pat = ["sbp", randomBytes(20).toString("hex")].join("_");
      accessTokens.set(pat, orgSlugs);
      return pat;
    },
    deletePersonalToken(token) {
      accessTokens.delete(token);
    },
    failNext(status, message = "injected failure") {
      fail = { status, message };
    },
  };

  api.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== "https://api.supabase.com") throw new Error(`fake Supabase API: unexpected host ${url.origin}`);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const raw = typeof init.body === "string" ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : undefined;
    const isForm = (headers.get("content-type") ?? "").includes("x-www-form-urlencoded");
    const body: Record<string, unknown> | undefined = raw === undefined ? undefined : isForm ? Object.fromEntries(new URLSearchParams(raw)) : (JSON.parse(raw) as Record<string, unknown>);
    requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: headers.get("authorization") });
    if (fail) {
      const f = fail;
      fail = undefined;
      return err(f.status, f.message);
    }

    // ---- OAuth ----
    if (url.pathname === "/v1/oauth/token" && method === "POST") {
      const basic = `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString("base64")}`;
      if (headers.get("authorization") !== basic) return json(401, { error: "invalid_client" });
      const b = body as Record<string, string>;
      if (b.grant_type === "authorization_code") {
        const c = codes.get(b.code ?? "");
        if (!c) return json(400, { error: "invalid_grant", error_description: "unknown code" });
        codes.delete(b.code!);
        if (b.redirect_uri !== c.redirectUri) return json(400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
        if (createHash("sha256").update(b.code_verifier ?? "").digest("base64url") !== c.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE mismatch" });
        return json(200, mintTokens(c.orgs, true));
      }
      if (b.grant_type === "refresh_token") {
        const o = refreshTokens.get(b.refresh_token ?? "");
        if (!o) return json(400, { error: "invalid_grant", error_description: "refresh token is invalid" });
        if (api.rotate) {
          refreshTokens.delete(b.refresh_token!);
          return json(200, mintTokens(o, true));
        }
        return json(200, { ...mintTokens(o, false), refresh_token: b.refresh_token });
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.pathname === "/v1/oauth/revoke" && method === "POST") {
      const b = body as Record<string, string>;
      if (b.client_id !== opts.clientId || b.client_secret !== opts.clientSecret) return err(401, "invalid client");
      if (!refreshTokens.delete(b.refresh_token ?? "")) return err(403, "unknown token");
      revoked.push(b.refresh_token!);
      return new Response(null, { status: 204 });
    }

    // ---- authenticated endpoints ----
    const bearer = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1];
    const visible = bearer ? accessTokens.get(bearer) : undefined;
    if (!visible) return err(401, "Unauthorized");

    if (url.pathname === "/v1/organizations" && method === "GET") {
      return json(200, visible.map((s) => orgs.get(s)).filter(Boolean).map((o) => ({ id: `id-${o!.slug}`, slug: o!.slug, name: o!.name })));
    }
    const orgM = /^\/v1\/organizations\/([\w-]+)(\/projects)?$/.exec(url.pathname);
    if (orgM && method === "GET") {
      const o = orgs.get(orgM[1]!);
      if (!o || !visible.includes(o.slug)) return err(404, "Organization not found");
      if (!orgM[2]) return json(200, { id: `id-${o.slug}`, name: o.name, plan: o.plan, opt_in_tags: [], allowed_release_channels: ["ga"] });
      const all = [...projects.values()].filter((p) => p.organization_slug === o.slug);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 100);
      return json(200, {
        projects: all.slice(offset, offset + limit).map((p) => ({ ref: p.ref, name: p.name, region: p.region, status: p.status, is_branch: false, inserted_at: "2026-01-01T00:00:00Z" })),
        pagination: { count: all.length, limit, offset },
      });
    }
    if (url.pathname === "/v1/profile" && method === "GET") return json(200, { gotrue_id: "u1", primary_email: api.profileEmail, username: "owner" });
    if (url.pathname === "/v1/projects" && method === "POST") {
      const b = body as { name: string; organization_slug: string; db_pass?: string; region_selection?: { code: string } };
      if (!visible.includes(b.organization_slug)) return err(403, "Forbidden action");
      if (!b.db_pass) return err(400, "db_pass is required");
      const ref = Array.from({ length: 20 }, (_, i) => String.fromCharCode(97 + ((projects.size * 7 + i * 3) % 26))).join("");
      const p: FakeSbProject = { ref, name: b.name, organization_slug: b.organization_slug, region: b.region_selection?.code ?? "us-east-1", status: "COMING_UP" };
      projects.set(ref, p);
      return json(201, { id: ref, ref, organization_id: `id-${p.organization_slug}`, organization_slug: p.organization_slug, name: p.name, region: p.region, created_at: "2026-11-29T00:00:00Z", status: p.status });
    }

    const pm = PROJECT_PATH.exec(url.pathname);
    if (pm) {
      const p = projects.get(pm[1]!);
      if (!p || !visible.includes(p.organization_slug)) return err(404, "Project not found");
      const sub = pm[2] ?? "";
      if (sub === "" && method === "GET") {
        return json(200, {
          id: p.ref,
          ref: p.ref,
          organization_id: `id-${p.organization_slug}`,
          organization_slug: p.organization_slug,
          name: p.name,
          region: p.region,
          created_at: "2026-01-01T00:00:00Z",
          status: p.status,
          database: { host: `db.${p.ref}.supabase.co`, version: "17.4", postgres_engine: "17", release_channel: "ga" },
        });
      }
      if (sub === "/health" && method === "GET") {
        return json(200, (url.searchParams.get("services") ?? "").split(",").map((name) => ({ name, healthy: true, status: "ACTIVE_HEALTHY" })));
      }
      if (sub === "/database/query/read-only" && method === "POST") return json(201, api.queryRows(String((body as { query: string }).query), true));
      if (sub === "/database/query" && method === "POST") return json(201, api.queryRows(String((body as { query: string }).query), false));
      if (sub === "/database/migrations" && method === "GET") return json(200, migrations.get(p.ref) ?? []);
      if (sub === "/database/migrations" && method === "POST") {
        const b = body as { name?: string; query: string };
        const list = migrations.get(p.ref) ?? [];
        list.push({ version: `2026112900000${list.length}`, name: b.name });
        migrations.set(p.ref, list);
        return json(200, undefined);
      }
      if (sub === "/analytics/endpoints/logs" && method === "GET") return json(200, { result: api.logLines });
      if ((sub === "/advisors/security" || sub === "/advisors/performance") && method === "GET") {
        return json(200, { lints: [{ name: sub.endsWith("security") ? "rls_disabled_in_public" : "unindexed_foreign_keys", title: "lint", level: "WARN", facing: "EXTERNAL", categories: [], description: "d", detail: "x", remediation: "r" }] });
      }
      if (sub === "/api-keys" && method === "GET") return json(200, apiKeys.get(p.ref) ?? []);
      if (sub === "/types/typescript" && method === "GET") return json(200, { types: `export type Database = { /* ${url.searchParams.get("included_schemas")} */ }` });
      if (sub === "/pause" && method === "POST") {
        p.status = "PAUSING";
        return json(200, undefined);
      }
      if (sub === "/restore" && method === "POST") {
        p.status = "RESTORING";
        return json(200, undefined);
      }
    }
    return err(404, `fake Supabase API: no route for ${method} ${url.pathname}`);
  }) as typeof fetch;

  return api;
}
