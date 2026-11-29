import { env, envName, type EnvSource } from "./config";
import type { TextStore } from "./store";

/**
 * TextStore on a Supabase Postgres table, reached through its PostgREST API with plain fetch (no client library).
 * The table and the folded-listing function are created by `supabase/schema.sql`; row level security is on with no
 * policies, so only the service-role key can touch them. The key is sent as `apikey` and as a bearer token and never
 * appears in errors.
 */

export const SUPABASE_TABLE = "crossdrive_store";
export const SUPABASE_LIST_TOP_FN = "crossdrive_list_top";
/** Rows asked for per listing request. PostgREST may cap lower (max-rows); listPaths pages until a page is empty. */
const PAGE = 1000;
/** Highest code point: `prefix + HIGH` is above every path that starts with `prefix` in the table's "C" collation. */
const HIGH = "\u{10FFFF}";

export interface SupabaseConfig {
  url: string;
  key: string;
}

/** Both variables set (CROSSDRIVE_ names, legacy VAULT_ accepted): the config, else null. */
export function supabaseConfig(src: EnvSource = process.env): SupabaseConfig | null {
  const url = env("SUPABASE_URL", src);
  const key = env("SUPABASE_SERVICE_KEY", src);
  if (!url || !key) return null;
  return { url: url.trim().replace(/\/+$/, ""), key: key.trim() };
}

function urlProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `${envName("SUPABASE_URL")} is not a valid URL; use https://<project-ref>.supabase.co`;
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !local) return `${envName("SUPABASE_URL")} must use https (https://<project-ref>.supabase.co)`;
  return null;
}

/**
 * What kind of Supabase API key a value looks like, judged by its prefix or, for a legacy JWT key, by the `role` claim
 * of its payload (decoded, not verified). Never returns or logs any part of the value.
 */
export type SupabaseKeyKind = "secret" | "publishable" | "service_role" | "anon" | "unknown";

export function supabaseKeyKind(key: string): SupabaseKeyKind {
  const k = key.trim();
  if (k.startsWith("sb_secret_")) return "secret";
  if (k.startsWith("sb_publishable_")) return "publishable";
  const parts = k.split(".");
  if (parts.length !== 3) return "unknown";
  try {
    const role = (JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { role?: unknown }).role;
    if (role === "anon") return "anon";
    if (role === "service_role") return "service_role";
  } catch {
    /* not a JWT */
  }
  return "unknown";
}

/** Why the key cannot reach the store (a public key in the secret-key variable), or null. Names only, never the value. */
export function supabaseKeyProblem(key: string): string | null {
  const kind = supabaseKeyKind(key);
  const name = envName("SUPABASE_SERVICE_KEY");
  const fix = "use the secret key that starts with sb_secret_ (Supabase dashboard, Project Settings, API Keys) or the legacy service_role key";
  if (kind === "publishable") return `${name} looks like the publishable key (it starts with sb_publishable_), which cannot read the table; ${fix}.`;
  if (kind === "anon") return `${name} looks like the legacy anon key (a JWT with role anon), which cannot read the table; ${fix}.`;
  return null;
}

/** Why the Supabase variables cannot be used as set (names only, never values), or null when unset or fine. */
export function supabaseConfigProblem(src: EnvSource = process.env): string | null {
  const url = env("SUPABASE_URL", src);
  const key = env("SUPABASE_SERVICE_KEY", src);
  if (!url && !key) return null;
  if (!url) return `${envName("SUPABASE_SERVICE_KEY")} is set but ${envName("SUPABASE_URL")} is not; the Supabase store needs both.`;
  if (!key) return `${envName("SUPABASE_URL")} is set but ${envName("SUPABASE_SERVICE_KEY")} is not; the Supabase store needs both.`;
  return urlProblem(url.trim()) ?? supabaseKeyProblem(key);
}

const enc = encodeURIComponent;

export class SupabaseStore implements TextStore {
  kind = "supabase" as const;
  private readonly base: string;
  private readonly problem: string | null;

  constructor(
    private readonly cfg: SupabaseConfig,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {
    this.base = `${cfg.url.replace(/\/+$/, "")}/rest/v1`;
    this.problem = urlProblem(cfg.url) ?? supabaseKeyProblem(cfg.key);
  }

  private async call(op: string, path: string, init: RequestInit & { prefer?: string } = {}): Promise<Response> {
    if (this.problem) throw new Error(`Supabase store: ${this.problem}`);
    const headers: Record<string, string> = {
      apikey: this.cfg.key,
      Authorization: `Bearer ${this.cfg.key}`,
      Accept: "application/json",
    };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.prefer) headers.Prefer = init.prefer;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, { method: init.method ?? "GET", body: init.body, headers, cache: "no-store" });
    } catch (e) {
      throw new Error(`Supabase store: ${op} request failed: ${this.redact(e instanceof Error ? e.message : String(e))}`);
    }
    if (!res.ok) throw new Error(await this.failure(op, res));
    return res;
  }

  private redact(s: string): string {
    return this.cfg.key ? s.split(this.cfg.key).join("[redacted]") : s;
  }

  private async failure(op: string, res: Response): Promise<string> {
    let detail = "";
    let code = "";
    try {
      const j = (await res.json()) as { code?: unknown; message?: unknown };
      if (typeof j.code === "string") code = j.code;
      if (typeof j.message === "string") detail = `: ${this.redact(j.message).slice(0, 200)}`;
    } catch {
      /* no JSON body */
    }
    const missing = res.status === 404 || code === "PGRST202" || code === "PGRST205" || code === "42P01" || code === "42883";
    const denied = res.status === 401 || code === "42501";
    const hint = missing
      ? " (has supabase/schema.sql been run in the project's SQL editor?)"
      : denied
        ? ` (the key was refused: ${envName("SUPABASE_SERVICE_KEY")} must hold the secret key that starts with sb_secret_ or the legacy service_role key, not the publishable or anon key)`
        : "";
    return `Supabase store: ${op} failed with HTTP ${res.status}${code ? ` ${code}` : ""}${detail}${hint}`;
  }

  async read(path: string): Promise<string | null> {
    const res = await this.call("read", `/${SUPABASE_TABLE}?select=body&path=eq.${enc(path)}`);
    const rows = (await res.json()) as { body: string }[];
    return rows[0]?.body ?? null;
  }

  async write(path: string, text: string): Promise<void> {
    await this.call("write", `/${SUPABASE_TABLE}`, {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=minimal",
      body: JSON.stringify({ path, body: text, updated_at: new Date().toISOString() }),
    });
  }

  /** INSERT ... ON CONFLICT DO NOTHING: atomic; a row comes back only when this call inserted it. */
  async createIfAbsent(path: string, text: string): Promise<boolean> {
    const res = await this.call("createIfAbsent", `/${SUPABASE_TABLE}?select=path`, {
      method: "POST",
      prefer: "resolution=ignore-duplicates,return=representation",
      body: JSON.stringify({ path, body: text }),
    });
    const rows = (await res.json()) as unknown[];
    return Array.isArray(rows) && rows.length > 0;
  }

  async remove(path: string): Promise<void> {
    await this.call("remove", `/${SUPABASE_TABLE}?path=eq.${enc(path)}`, { method: "DELETE", prefer: "return=minimal" });
  }

  /** Key range on the primary key (not LIKE, so `_` and `%` are literal), paged by the last path seen. */
  async listPaths(prefix: string): Promise<string[]> {
    const out: string[] = [];
    const upper = prefix ? `&path=lt.${enc(prefix + HIGH)}` : "";
    let lower = prefix ? `&path=gte.${enc(prefix)}` : "";
    for (;;) {
      const res = await this.call("listPaths", `/${SUPABASE_TABLE}?select=path${lower}${upper}&order=path.asc&limit=${PAGE}`);
      const rows = (await res.json()) as { path: string }[];
      if (rows.length === 0) break;
      for (const r of rows) out.push(r.path);
      lower = `&path=gt.${enc(rows[rows.length - 1]!.path)}`;
    }
    return out.filter((p) => p.startsWith(prefix)).sort();
  }

  /** One RPC returning a single JSON value, so the folded listing is not cut by PostgREST's row cap. */
  async listTop(prefix: string): Promise<{ folders: string[]; files: string[] }> {
    const res = await this.call("listTop", `/rpc/${SUPABASE_LIST_TOP_FN}`, { method: "POST", body: JSON.stringify({ p_prefix: prefix }) });
    const j = (await res.json()) as { folders?: string[] | null; files?: string[] | null } | null;
    return { folders: [...(j?.folders ?? [])].sort(), files: [...(j?.files ?? [])].sort() };
  }
}
