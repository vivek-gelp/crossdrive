/**
 * Meta Graph API client shared by the facebook and instagram services. Every call goes through the kit's ServiceApi
 * (graph.facebook.com only, read-only views in read tools and plan()). The token travels in the Authorization header
 * (`Bearer`), never in the query string, so it stays out of URLs and error messages. Graph errors arrive as
 * `{ error: { message, type, code, error_subcode, error_user_title, error_user_msg, fbtrace_id } }`, usually with HTTP
 * 400 even for throttling; graphFailure() turns them into plain sentences (expired token, missing permission, rate
 * limit with the usage headers, Page Publishing Authorization).
 * https://developers.facebook.com/docs/graph-api/guides/error-handling, .../overview/rate-limiting
 */
import type { ServiceApi } from "../http";

/** Pinned Graph API version (v27.0, released 2026-11-04; Meta keeps a version for at least two years). */
export const GRAPH_VERSION = "v27.0";
export const GRAPH_HOST = "graph.facebook.com";
export const GRAPH_BASE = `https://${GRAPH_HOST}/${GRAPH_VERSION}`;

/** Meta object ids: digits; post ids are `<pageId>_<postId>`. */
export const NUMERIC_ID = /^\d{3,30}$/;
/** Meta access tokens (System User, user or Page): long, letters and digits. */
export const META_TOKEN_RE = /^[A-Za-z0-9_-]{40,1024}$/;
export const COMPOSITE_ID = /^\d{3,30}_\d{3,30}$/;

export type Obj = Record<string, unknown>;

export class GraphError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: number,
    public readonly subcode?: number,
  ) {
    super(message);
    this.name = "GraphError";
  }
}

const RATE_CODES = new Set([4, 17, 32, 613, 80001, 80002]);
const USAGE_HEADERS = ["x-app-usage", "x-business-use-case-usage", "x-page-usage"];
const PERMISSION_RE = /\b(pages_[a-z_]+|instagram_[a-z_]+|read_insights|ads_read|ads_management|business_management|publish_video)\b/g;

interface GraphErrorBody {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  error_user_title?: string;
  error_user_msg?: string;
  fbtrace_id?: string;
}

/** Map a failed Graph answer to a plain sentence. `need` names the permission(s) the call needs. */
export function graphFailure(service: string, what: string, status: number, body: unknown, headers: Headers, need?: string): GraphError {
  const e = ((body as { error?: GraphErrorBody } | undefined)?.error ?? {}) as GraphErrorBody;
  const code = typeof e.code === "number" ? e.code : undefined;
  const sub = typeof e.error_subcode === "number" ? e.error_subcode : undefined;
  const msg = [e.message, e.error_user_title, e.error_user_msg].filter((x): x is string => typeof x === "string" && x.length > 0).join(" / ").slice(0, 300);
  const ref = `${code !== undefined ? `code ${code}${sub !== undefined ? `/${sub}` : ""}` : `HTTP ${status}`}${e.fbtrace_id ? `, fbtrace_id ${e.fbtrace_id}` : ""}`;
  const said = msg ? `: ${msg}` : "";
  if (code === 190 && sub === 2069032) return new GraphError(`${service}: Meta needs a Page access token for ${what} (${ref}). Use a token that can manage the Page (see the setup steps) and replace it on /connect.`, status, code, sub);
  if (code === 190 || code === 102 || (status === 401 && code === undefined)) {
    return new GraphError(`${service}: token expired or revoked; replace it on /connect (Meta rejected it, ${ref}${said}). Nothing was done.`, status, code, sub);
  }
  if (sub === 2424008 || /publishing authori[sz]ation/i.test(msg)) {
    return new GraphError(
      `${service}: Meta requires Page Publishing Authorization before this Page can post through the API (${ref}${said}). A Page admin completes it in Meta Business Suite or the Page's settings (identity confirmation); then try again. Nothing was done.`,
      status,
      code,
      sub,
    );
  }
  if (code !== undefined && RATE_CODES.has(code)) {
    const usage = USAGE_HEADERS.map((h) => (headers.get(h) ? `${h}: ${headers.get(h)!.slice(0, 300)}` : "")).filter(Boolean).join("; ");
    return new GraphError(`${service}: Meta is rate limiting ${what} (${ref}${said}). Nothing was done; wait and try again later.${usage ? ` Usage reported by Meta: ${usage}.` : ""}`, status, code, sub);
  }
  if (code === 10 || (code !== undefined && code >= 200 && code <= 299) || code === 283) {
    const named = [...new Set([...(msg.match(PERMISSION_RE) ?? []), ...(need ? need.split(/[ ,]+/).filter(Boolean) : [])])];
    return new GraphError(
      `${service}: Meta refused ${what} for lack of permission (${ref}${said}).${named.length ? ` The token needs: ${named.join(", ")}.` : ""} Generate a new token with that permission (and the Page or Instagram account assigned to it) and replace it on /connect.`,
      status,
      code,
      sub,
    );
  }
  if (sub === 2874008) return new GraphError(`${service}: Meta shows Page insights only for Pages with at least 100 followers (${ref}).`, status, code, sub);
  if (code === 506) return new GraphError(`${service}: Meta refused a duplicate post (${ref}${said}). Change the text before trying again.`, status, code, sub);
  if (status === 404 || (code === 100 && sub === 33)) return new GraphError(`${service}: ${what}: not found, or not visible to this token (${ref}${said}).`, status || 404, code, sub);
  return new GraphError(`${service}: ${what} failed (HTTP ${status}, ${ref}${said}).`, status, code, sub);
}

export interface GraphOpts {
  method?: "GET" | "POST";
  query?: Record<string, string | number | boolean | undefined>;
  /** JSON body for POST. */
  body?: Obj;
  /** Use this token instead of the account's (a Page access token derived at call time). */
  token?: string;
  /** Permission(s) to name if Meta refuses for lack of permission. */
  need?: string;
  /** Words for messages ("the Page's posts"). */
  what?: string;
}

/** One Graph call. Resolves to the parsed JSON body. */
export async function graph<T = Obj>(api: ServiceApi, service: string, path: string, o: GraphOpts = {}): Promise<T> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) q.set(k, String(v));
  const qs = q.toString();
  const method = o.method ?? "GET";
  const headers: Record<string, string> = { ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}) };
  if (o.body) headers["Content-Type"] = "application/json";
  const res = await api.fetch(qs ? `${path}?${qs}` : path, { method, headers, ...(o.body ? { body: JSON.stringify(o.body) } : {}) });
  const text = await res.text();
  let j: unknown;
  try {
    j = text ? JSON.parse(text) : {};
  } catch {
    if (res.ok) throw new GraphError(`${service}: unexpected answer from Meta for ${o.what ?? path} (HTTP ${res.status}).`, res.status);
    j = {};
  }
  if (!res.ok || (j && typeof j === "object" && "error" in (j as Obj))) throw graphFailure(service, o.what ?? path, res.status, j, res.headers, o.need);
  return j as T;
}

export interface Paged<T> {
  data?: T[];
  paging?: { cursors?: { after?: string; before?: string }; next?: string };
}

/** The cursor for the next page, only when Meta says there is one. */
export function nextCursor(p: Paged<unknown>): string | null {
  return p.paging?.next && p.paging.cursors?.after ? p.paging.cursors.after : null;
}

/** Cap long text returned to the AI client. */
export function cap(s: unknown, n = 2000): string | null {
  if (typeof s !== "string") return null;
  return s.length > n ? `${s.slice(0, n)}… (${s.length - n} more characters)` : s;
}

/** Summary count of an edge requested as `x.limit(0).summary(total_count)`. */
export function summaryCount(v: unknown): number | null {
  const n = (v as { summary?: { total_count?: unknown } } | undefined)?.summary?.total_count;
  return typeof n === "number" ? n : null;
}

/** YYYY-MM-DD (UTC) to unix seconds. */
export function dayToUnix(d: string, endOfDay = false): number {
  const t = Date.parse(`${d}T00:00:00Z`);
  if (Number.isNaN(t)) throw new Error(`"${d}" is not a date (YYYY-MM-DD).`);
  return Math.floor(t / 1000) + (endOfDay ? 86400 : 0);
}

/** Check a since/until day range: until after since, at most `maxDays`, not in the future. Returns unix seconds. */
export function dayRange(since: string, until: string, maxDays: number, now = Date.now()): { since: number; until: number } {
  const s = dayToUnix(since);
  const u = dayToUnix(until, true);
  if (u <= s) throw new Error("until must be on or after since.");
  if ((u - s) / 86400 > maxDays) throw new Error(`The date range may span at most ${maxDays} days (Meta's limit for this report); split it into several calls.`);
  if (s * 1000 > now) throw new Error("since is in the future.");
  return { since: s, until: Math.min(u, Math.floor(now / 1000)) };
}

export const dayArg = /^\d{4}-\d{2}-\d{2}$/;
