/**
 * The guarded HTTP client every service call goes through (the only way a service module reaches the network):
 * - https only, and only to the service's `apiHosts`; redirects are followed by hand and only to those hosts;
 * - HTTP DELETE is refused unless the tool declared a reversible archive/trash (`deletes` on its ToolDef);
 * - read tools, `plan()` and `verify()` get a client that refuses every method but GET and HEAD, except POSTs to the
 *   service's declared `readOnlyPosts` (GraphQL entries: query operations only; readonly-post.ts);
 * - auth headers are added here, a timeout applies, 429/503/504 are retried honouring Retry-After (providers/http.ts);
 * - error messages carry the HTTP status and the service's own message, with every secret value redacted.
 */
import { fetchWithRetry, type RetryPolicy } from "../providers/http";
import { assertGraphqlReadBody, matchReadOnlyPost } from "./readonly-post";
import type { ReadOnlyPost } from "./types";

export const SERVICE_TIMEOUT_MS = 30_000;
/** A media upload streamed from Drive gets longer. */
export const UPLOAD_TIMEOUT_MS = 120_000;
export const MAX_REDIRECTS = 3;
const USER_AGENT = "crossdrive-mcp (self-hosted MCP server)";

export class ServiceHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "ServiceHttpError";
  }
}

export interface ServiceApiOptions {
  service: { id: string; name: string };
  baseUrl: string;
  hosts: readonly string[];
  headers: () => Promise<Record<string, string>> | Record<string, string>;
  defaultHeaders?: Record<string, string>;
  /** Values that must never appear in an error message. */
  secrets: string[];
  /** ServiceDef.longRateLimit: a throttling answer that is not retried. */
  longRateLimit?: (res: Response) => boolean;
  /** Only GET and HEAD. */
  readOnly: boolean;
  /** HTTP DELETE allowed (a declared reversible archive/trash). */
  allowDelete: boolean;
  /** POST endpoints the read-only client may call. */
  readOnlyPosts?: readonly ReadOnlyPost[];
  /** TokenAuth.pathSecret: path segment(s) holding the credential, inserted before every relative path. */
  pathSecret?: string;
  /** ServiceDef.retryAfterInBody: the wait (seconds) a 429 body asks for. */
  retryAfterInBody?: (body: unknown) => number | undefined;
  timeoutMs?: number;
  /**
   * Called right before a request other than GET/HEAD leaves the write client (after every check passed). The outbox
   * uses it to tell a failure before any write (safe to retry) from one during or after a write (outcome unknown).
   */
  onWriteAttempt?: () => void;
}

export interface RequestOpts {
  query?: Record<string, string | number | boolean | undefined>;
  /** JSON body. */
  json?: unknown;
  /** Raw body (string), with `contentType`. */
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
}

/** Replace every secret value (and its base64 form) in `text`. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < 4) continue;
    for (const v of [s, Buffer.from(s).toString("base64")]) out = out.split(v).join("[redacted]");
  }
  return out;
}

function hostAllowed(u: URL, hosts: readonly string[]): boolean {
  return u.protocol === "https:" && u.username === "" && u.password === "" && (u.port === "" || u.port === "443") && hosts.includes(u.hostname.toLowerCase());
}

async function errorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const parts = [j.message, j.description, j.error_description, j.error, (j.errors as unknown[] | undefined)?.map((e) => (typeof e === "string" ? e : (e as { message?: string })?.message)).filter(Boolean).join("; ")].filter(
      (x): x is string => typeof x === "string" && x.length > 0,
    );
    return [...new Set(parts)].join(": ").slice(0, 300);
  } catch {
    return text.replace(/\s+/g, " ").trim().slice(0, 200);
  }
}

/** Throttling and temporary unavailability; 529 is "overloaded" (Notion), treated like 503. */
export const RETRY_STATUSES = [429, 503, 504, 529] as const;
/** A Retry-After longer than this means a long limit: fail with the service's message instead of waiting. */
export const MAX_REQUESTED_WAIT_MS = 20_000;

async function bodyWait(res: Response, read: (body: unknown) => number | undefined): Promise<number | undefined> {
  try {
    const sec = read(JSON.parse(await res.text()));
    return typeof sec === "number" && Number.isFinite(sec) && sec >= 0 ? sec * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export class ServiceApi {
  readonly readOnly: boolean;
  constructor(private readonly o: ServiceApiOptions) {
    this.readOnly = o.readOnly;
  }

  /** The same client restricted to GET and HEAD. */
  readOnlyView(): ServiceApi {
    return new ServiceApi({ ...this.o, readOnly: true });
  }

  /** The pathname without the path secret (what readOnlyPosts match and what messages show). */
  private logicalPath(u: URL): string {
    const seg = this.secretSegment();
    if (seg && u.pathname.includes(seg)) return u.pathname.split(seg).join("").replace(/\/{2,}/g, "/") || "/";
    return u.pathname;
  }

  private secretSegment(): string | undefined {
    const s = this.o.pathSecret?.replace(/^\/+|\/+$/g, "");
    return s ? `/${s}` : undefined;
  }

  /** Every path printed in a message goes through here: the secret segment is shown as [redacted]. */
  private shown(u: URL): string {
    const seg = this.secretSegment();
    const out = redact(u.pathname, this.o.secrets);
    return seg && out.includes(seg) ? out.split(seg).join("/[redacted]") : out;
  }

  private check(method: string, u: URL, body?: string): void {
    if (!hostAllowed(u, this.o.hosts)) throw new Error(`${this.o.service.name}: refusing a request to ${u.protocol}//${u.hostname} (allowed: https to ${this.o.hosts.join(", ")}).`);
    if (method === "DELETE" && !this.o.allowDelete) {
      throw new Error(`${this.o.service.name}: HTTP DELETE is not allowed (nothing in Crossdrive deletes permanently; only a declared, reversible archive or trash may use it).`);
    }
    if (!this.o.readOnly || method === "GET" || method === "HEAD") return;
    const entry = method === "POST" ? matchReadOnlyPost(this.o.readOnlyPosts, this.logicalPath(u)) : undefined;
    if (!entry) throw new Error(`${this.o.service.name}: this step may only read; a ${method} request to ${this.shown(u)} was refused and nothing was changed.`);
    if (entry.graphql) {
      try {
        assertGraphqlReadBody(body);
      } catch (e) {
        throw new Error(`${this.o.service.name}: this step may only read; the GraphQL request was refused (${e instanceof Error ? e.message : String(e)}) and nothing was changed.`);
      }
    }
  }

  url(pathOrUrl: string, query?: RequestOpts["query"]): URL {
    const seg = this.secretSegment() ?? "";
    const u = /^[a-z][a-z0-9+.-]*:/i.test(pathOrUrl) ? new URL(pathOrUrl) : new URL(`${this.o.baseUrl.replace(/\/+$/, "")}${seg}/${pathOrUrl.replace(/^\/+/, "")}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return u;
  }

  /**
   * Guarded raw request; returns the Response whatever its status. A body that is a stream or bytes (media uploads)
   * is sent once, never retried (it cannot be replayed).
   */
  async fetch(pathOrUrl: string, init: { method?: string; headers?: Record<string, string>; body?: string | ReadableStream<Uint8Array> | Uint8Array } = {}): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    const textBody = typeof init.body === "string" ? init.body : undefined;
    const streamed = init.body !== undefined && textBody === undefined;
    let u = this.url(pathOrUrl);
    for (let hop = 0; ; hop++) {
      if (streamed && hop > 0) throw new ServiceHttpError(`${this.o.service.name} ${method} ${this.shown(u)}: refused to follow a redirect with an upload body`, 0);
      this.check(method, u, textBody);
      // Credentials first: an expired sign-in fails here, before anything could have reached the service.
      const headers: Record<string, string> = { "User-Agent": USER_AGENT, ...this.o.defaultHeaders, ...(await this.o.headers()), ...init.headers };
      if (!this.o.readOnly && method !== "GET" && method !== "HEAD") this.o.onWriteAttempt?.();
      const inBody = this.o.retryAfterInBody;
      const policy: RetryPolicy = {
        statuses: RETRY_STATUSES,
        maxRequestedWaitMs: MAX_REQUESTED_WAIT_MS,
        giveUp: this.o.longRateLimit,
        ...(inBody ? { bodyWaitMs: async (r: Response) => bodyWait(r, inBody) } : {}),
      };
      const reqInit = { method, headers, body: init.body as BodyInit | undefined, redirect: "manual", signal: AbortSignal.timeout(streamed ? UPLOAD_TIMEOUT_MS : (this.o.timeoutMs ?? SERVICE_TIMEOUT_MS)), ...(streamed ? { duplex: "half" } : {}) } as RequestInit;
      const res = await fetchWithRetry(u.toString(), reqInit, streamed ? 0 : undefined, policy).catch((e: unknown) => {
        const why = e instanceof Error ? (e.name === "TimeoutError" ? "timed out" : e.message) : String(e);
        throw new ServiceHttpError(redact(`${this.o.service.name} ${method} ${this.shown(u)} failed: ${why}`, this.o.secrets), 0);
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        await res.arrayBuffer().catch(() => undefined);
        if (hop >= MAX_REDIRECTS) throw new ServiceHttpError(`${this.o.service.name} ${method} ${this.shown(u)}: too many redirects`, res.status);
        const next = new URL(res.headers.get("location")!, u);
        if (!hostAllowed(next, this.o.hosts)) throw new ServiceHttpError(`${this.o.service.name} ${method} ${this.shown(u)}: refused a redirect to ${next.hostname}`, res.status);
        u = next;
        continue;
      }
      return res;
    }
  }

  /** Request returning parsed JSON (undefined for 204); throws ServiceHttpError on a non-2xx status. */
  async request<T = unknown>(method: string, path: string, opts: RequestOpts = {}): Promise<T> {
    const res = await this.raw(method, path, opts);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  /** Request returning the Response on 2xx; throws ServiceHttpError otherwise. */
  async raw(method: string, path: string, opts: RequestOpts = {}): Promise<Response> {
    const u = this.url(path, opts.query);
    const headers: Record<string, string> = { ...opts.headers };
    let body: string | undefined;
    if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers["Content-Type"] = "application/json";
    } else if (opts.body !== undefined) {
      body = opts.body;
      if (opts.contentType) headers["Content-Type"] = opts.contentType;
    }
    const res = await this.fetch(u.toString(), { method, headers, body });
    if (!res.ok) {
      const detail = await errorDetail(res);
      throw new ServiceHttpError(redact(`${this.o.service.name} ${method.toUpperCase()} ${this.shown(u)} failed (${res.status}${res.statusText ? ` ${res.statusText}` : ""}${detail ? `: ${detail}` : ""})`, this.o.secrets), res.status);
    }
    return res;
  }

  get<T = unknown>(path: string, query?: RequestOpts["query"], headers?: Record<string, string>): Promise<T> {
    return this.request<T>("GET", path, { query, headers });
  }
  post<T = unknown>(path: string, json: unknown): Promise<T> {
    return this.request<T>("POST", path, { json });
  }
  patch<T = unknown>(path: string, json: unknown): Promise<T> {
    return this.request<T>("PATCH", path, { json });
  }
  put<T = unknown>(path: string, json: unknown): Promise<T> {
    return this.request<T>("PUT", path, { json });
  }
}
