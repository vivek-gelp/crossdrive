/**
 * Thin client for the Supabase Management API (https://api.supabase.com, OpenAPI at /api/v1-json). Only the calls the
 * supabase_* tools need. Reads go through fetchWithRetry (429/503/504 retried); calls that change something are sent
 * once (a retried SQL statement could run twice). Errors carry the HTTP status and Supabase's message, never a token.
 */
import { SUPABASE_API } from "./supabase-auth";
import { currentProviderFetch } from "./env";
import { fetchWithRetry } from "./http";
import { ProviderError } from "./types";

export const PROJECT_REF_RE = /^[a-z]{20}$/;

export interface SbOrganization {
  id?: string;
  slug: string;
  name: string;
  plan?: string;
}

export interface SbProject {
  ref: string;
  name: string;
  organization_slug?: string;
  region?: string;
  status?: string;
  created_at?: string;
  database?: { host?: string; version?: string; postgres_engine?: string; release_channel?: string };
}

export interface SbApiKey {
  api_key?: string | null;
  id?: string | null;
  type?: "legacy" | "publishable" | "secret" | null;
  prefix?: string | null;
  name: string;
  description?: string | null;
  [k: string]: unknown;
}

type Query = Record<string, string | number | undefined>;

export class SupabaseApi {
  /**
   * `onUnauthorized`, given for OAuth labels, forgets the cached access token. Supabase can end an access token before
   * its stated expiry (for example when the same organisation is authorised again); a 401 then gets one retry with a
   * freshly refreshed token. Safe for writes too: a 401 means the request was not carried out.
   */
  constructor(
    private readonly token: () => Promise<string>,
    private readonly onUnauthorized?: () => void,
  ) {}

  private async call<T>(method: string, path: string, opts: { query?: Query; body?: unknown; headers?: Record<string, string> } = {}, retried = false): Promise<T> {
    const url = new URL(path, SUPABASE_API);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        Accept: "application/json",
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...opts.headers,
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    };
    const res = method === "GET" ? await fetchWithRetry(url.href, init) : await currentProviderFetch()(url.href, init);
    if (res.status === 401 && this.onUnauthorized && !retried) {
      this.onUnauthorized();
      return this.call<T>(method, path, opts, true);
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = "";
      try {
        const j = JSON.parse(text) as { message?: unknown; error?: unknown; msg?: unknown };
        const e = j.message ?? j.msg ?? (typeof j.error === "object" && j.error ? (j.error as { message?: unknown }).message : j.error);
        msg = typeof e === "string" ? e : "";
      } catch {
        msg = text;
      }
      msg = msg.replace(/\s+/g, " ").trim().slice(0, 500);
      throw new ProviderError(`Supabase API ${method} ${url.pathname} failed (${res.status}${msg ? `: ${msg}` : ""})`, res.status);
    }
    if (!text) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  listOrganizations() {
    return this.call<SbOrganization[]>("GET", "/v1/organizations");
  }
  getOrganization(slug: string) {
    return this.call<SbOrganization>("GET", `/v1/organizations/${encodeURIComponent(slug)}`);
  }
  /** Every project of the organisation (offset pagination, 100 per page, at most 1000). */
  async listOrgProjects(slug: string): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const page = await this.call<{ projects?: Record<string, unknown>[] }>("GET", `/v1/organizations/${encodeURIComponent(slug)}/projects`, { query: { offset, limit: 100 } });
      const got = page?.projects ?? [];
      out.push(...got);
      if (got.length < 100) break;
    }
    return out;
  }
  profile() {
    return this.call<{ primary_email?: string; username?: string }>("GET", "/v1/profile");
  }
  getProject(ref: string) {
    return this.call<SbProject>("GET", `/v1/projects/${ref}`);
  }
  health(ref: string, services: string[]) {
    return this.call<unknown[]>("GET", `/v1/projects/${ref}/health`, { query: { services: services.join(",") } });
  }
  /** Runs as supabase_read_only_user (the API's own read-only execution). */
  readOnlyQuery(ref: string, sql: string) {
    return this.call<unknown>("POST", `/v1/projects/${ref}/database/query/read-only`, { body: { query: sql, disable_statement_timeout: false } });
  }
  query(ref: string, sql: string) {
    return this.call<unknown>("POST", `/v1/projects/${ref}/database/query`, { body: { query: sql, disable_statement_timeout: false } });
  }
  listMigrations(ref: string) {
    return this.call<{ version: string; name?: string }[]>("GET", `/v1/projects/${ref}/database/migrations`);
  }
  applyMigration(ref: string, name: string, sql: string, idempotencyKey: string) {
    return this.call<unknown>("POST", `/v1/projects/${ref}/database/migrations`, { body: { query: sql, name }, headers: { "Idempotency-Key": idempotencyKey } });
  }
  logs(ref: string, sql: string, start: string, end: string) {
    return this.call<{ result?: unknown[]; error?: unknown }>("GET", `/v1/projects/${ref}/analytics/endpoints/logs`, {
      query: { sql, iso_timestamp_start: start, iso_timestamp_end: end },
    });
  }
  advisors(ref: string, kind: "security" | "performance") {
    return this.call<{ lints?: unknown[] }>("GET", `/v1/projects/${ref}/advisors/${kind}`);
  }
  /** Without `reveal`: secret keys come back masked; the caller still filters them out. */
  apiKeys(ref: string) {
    return this.call<SbApiKey[]>("GET", `/v1/projects/${ref}/api-keys`);
  }
  typescriptTypes(ref: string, schemas: string[]) {
    return this.call<{ types: string }>("GET", `/v1/projects/${ref}/types/typescript`, { query: { included_schemas: schemas.join(",") } });
  }
  createProject(body: { name: string; organization_slug: string; db_pass: string; region_selection: { type: "specific"; code: string } }) {
    return this.call<SbProject>("POST", "/v1/projects", { body });
  }
  pauseProject(ref: string) {
    return this.call<unknown>("POST", `/v1/projects/${ref}/pause`);
  }
  restoreProject(ref: string) {
    return this.call<unknown>("POST", `/v1/projects/${ref}/restore`);
  }
}
