/**
 * Generic OAuth 2.0 pieces for oauth-kind services (a registered app: Xero, QuickBooks, ...). A service supplies only
 * endpoints, scopes and env var names in its `OAuthAuth`; this module does the rest:
 * - client from CROSSDRIVE_<key> (legacy VAULT_<key>), "needs setup" when either is missing;
 * - signed, expiring state (providers/state.ts) binding provider, label and admin; PKCE S256 when `pkce`;
 * - code exchange, refresh, rotation persisted compare-and-set (providers/rotation.ts), revoke;
 * - an in-memory access-token cache per label.
 * Same rotation rules as Supabase (providers/supabase-auth.ts).
 */
import { baseUrl, env, envName, type EnvSource } from "../config";
import { getAccount, replaceServiceAccessToken, type Account } from "../store";
import { persistRotatedRefreshToken, type RotationOutcome } from "../providers/rotation";
import { currentProviderFetch } from "../providers/env";
import { ProviderError } from "../providers/types";
import { redact } from "./http";
import type { OAuthAuth, OAuthCall, OAuthTokenSet, ServiceDef } from "./types";

export type OAuthService = ServiceDef & { auth: OAuthAuth };

export function isOAuthService(def: ServiceDef): def is OAuthService {
  return def.auth.kind === "oauth";
}

/** A token service's second way in (ServiceDef.signIn) as an oauth service with the same id, name and API. */
export function signInView(def: ServiceDef): OAuthService | undefined {
  return def.signIn && def.auth.kind === "token" ? { ...def, auth: def.signIn } : undefined;
}

/** The oauth service behind /connect/service/<id>/start and /callback: the service itself, or its sign-in. */
export function oauthDefFor(def: ServiceDef): OAuthService | undefined {
  return isOAuthService(def) ? def : signInView(def);
}

/** Marks, in the account's config, a label of a token service that was connected through its sign-in. */
export const SIGNED_IN = { key: "connectedWith", value: "sign-in" } as const;

/** How a stored account is used: through its sign-in when it was connected that way, else as the service itself. */
export function defForAccount(def: ServiceDef, account: { service?: { config?: Record<string, string> } }): ServiceDef {
  const view = signInView(def);
  if (!view) return def;
  return account.service?.config?.[SIGNED_IN.key] === SIGNED_IN.value ? view : def;
}

export function oauthEnvNames(def: OAuthService): string[] {
  return [envName(def.auth.env.clientId), envName(def.auth.env.clientSecret)];
}

export function oauthClient(def: OAuthService, src: EnvSource = process.env): { clientId: string; clientSecret: string } | null {
  const clientId = env(def.auth.env.clientId, src)?.trim();
  const clientSecret = env(def.auth.env.clientSecret, src)?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/** Variable names an oauth service still needs (empty for token services and configured oauth ones). */
export function serviceMissingEnv(def: ServiceDef, src: EnvSource = process.env): string[] {
  if (!isOAuthService(def)) return [];
  return [def.auth.env.clientId, def.auth.env.clientSecret].filter((k) => !env(k, src)?.trim()).map(envName);
}

function requireClient(def: OAuthService) {
  const c = oauthClient(def);
  if (!c) throw new Error(`${def.name} app is not configured (${oauthEnvNames(def).join(" / ")}); see /setup.`);
  return c;
}

export function oauthRedirectUri(def: ServiceDef): string {
  return `${baseUrl()}/connect/service/${def.id}/callback`;
}

export function oauthAuthorizeUrl(def: OAuthService, state: string, challenge: string): string {
  const { clientId } = requireClient(def);
  // A sign-in without scopes (Notion: capabilities are set on the connection) sends no scope parameter at all.
  const scope: Record<string, string> = def.auth.scopes.length ? { scope: def.auth.scopes.join(def.auth.scopeSeparator ?? " ") } : {};
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: oauthRedirectUri(def), response_type: "code", state, ...scope, ...def.auth.authorizeParams });
  if (def.auth.pkce) {
    q.set("code_challenge", challenge);
    q.set("code_challenge_method", "S256");
  }
  return `${def.auth.authorizeUrl}?${q}`;
}

export type OAuthTokens = OAuthTokenSet;

/** The service's own words from a token-endpoint error body (RFC 6749, Meta's `error.message` / `error_message`, or Notion's `{object: "error", code, message}`). */
function errorWords(j: unknown): string {
  const o = (j ?? {}) as { error?: unknown; error_description?: unknown; error_message?: unknown; object?: unknown; code?: unknown; message?: unknown };
  const nested = o.error && typeof o.error === "object" ? (o.error as { message?: unknown }).message : undefined;
  const notion = o.object === "error" ? [o.code, o.message] : [];
  return [o.error, o.error_description, o.error_message, nested, ...notion].filter((x): x is string => typeof x === "string").join(": ").slice(0, 300);
}

/** The guarded GET the token hooks use: https, the token endpoint's host only, secrets redacted. */
export function oauthCall(def: OAuthService): OAuthCall {
  const { clientId, clientSecret } = requireClient(def);
  const host = new URL(def.auth.tokenUrl).hostname;
  return {
    clientId,
    clientSecret,
    async get(url, query) {
      const u = new URL(url);
      if (u.protocol !== "https:" || u.hostname !== host) throw new Error(`${def.name}: a token step may only call ${host}.`);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      const res = await currentProviderFetch()(u.toString(), { method: "GET", headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      let j: unknown = {};
      try {
        j = text ? JSON.parse(text) : {};
      } catch {
        /* not JSON */
      }
      if (!res.ok) {
        const detail = errorWords(j);
        throw new ProviderError(redact(`${def.name} token step ${u.pathname} failed (${res.status}${detail ? `: ${detail}` : ""})`, [clientSecret, ...Object.values(query)]), res.status, detail || undefined);
      }
      return j as Record<string, unknown>;
    },
  };
}

async function tokenRequest(def: OAuthService, body: Record<string, string>, what: string): Promise<OAuthTokens> {
  const { clientId, clientSecret } = requireClient(def);
  const json = def.auth.tokenBody === "json";
  const headers: Record<string, string> = { ...def.auth.tokenHeaders, "Content-Type": json ? "application/json" : "application/x-www-form-urlencoded", Accept: "application/json" };
  const fields: Record<string, string> = { ...body };
  if (def.auth.clientAuth === "basic") headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  else Object.assign(fields, { client_id: clientId, client_secret: clientSecret });
  const res = await currentProviderFetch()(def.auth.tokenUrl, { method: "POST", headers, body: json ? JSON.stringify(fields) : new URLSearchParams(fields), redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    let detail = "";
    try {
      const j = (await res.json()) as { error?: unknown; error_description?: unknown };
      detail = errorWords(j);
    } catch {
      /* no body */
    }
    throw new ProviderError(redact(`${what} failed (${res.status}${detail ? `: ${detail}` : ""})`, [clientSecret, body.refresh_token ?? "", body.code ?? ""]), res.status, detail || undefined);
  }
  const t = (await res.json()) as OAuthTokens;
  if (!t.access_token) throw new Error(`${what} returned no access token`);
  return t;
}

export async function exchangeCode(def: OAuthService, code: string, verifier: string): Promise<OAuthTokens> {
  const t = await tokenRequest(def, { grant_type: "authorization_code", code, redirect_uri: oauthRedirectUri(def), ...(def.auth.pkce ? { code_verifier: verifier } : {}) }, `${def.name} token exchange`);
  if (!def.auth.afterExchange) return t;
  const next = await def.auth.afterExchange(t, oauthCall(def));
  if (!next.access_token) throw new Error(`${def.name} returned no access token`);
  return next;
}

/** Revoke a refresh token where the service has a revoke endpoint. Resolves true when it confirms. */
export async function revokeOAuthToken(def: OAuthService, refreshToken: string): Promise<boolean> {
  return revokeTokenAt(def, refreshToken, "refresh_token");
}

/**
 * Revoke a grant with the token the service's endpoint takes (OAuthAuth.revokeToken): the refresh token, or an access
 * token (fetched with the refresh token when none is given). Resolves true when the service confirms.
 */
export async function revokeGrant(def: OAuthService, t: { refreshToken?: string; accessToken?: string; label?: string }): Promise<boolean> {
  if (!def.auth.revokeUrl) return false;
  if (def.auth.revokeToken !== "access") return t.refreshToken ? revokeTokenAt(def, t.refreshToken, "refresh_token") : false;
  const access = t.accessToken ?? (t.label ? (await refreshOAuthToken(def, { label: t.label })).token : "");
  return access ? revokeTokenAt(def, access, "access_token") : false;
}

async function revokeTokenAt(def: OAuthService, token: string, hint: "refresh_token" | "access_token"): Promise<boolean> {
  if (!def.auth.revokeUrl) return false;
  const { clientId, clientSecret } = requireClient(def);
  const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  const json = def.auth.revokeBody === "json";
  const extra = def.auth.tokenHeaders ?? {};
  const res = await currentProviderFetch()(def.auth.revokeUrl, {
    method: "POST",
    headers: json ? { ...extra, "Content-Type": "application/json", Accept: "application/json", Authorization: basic } : { ...extra, "Content-Type": "application/x-www-form-urlencoded", Authorization: basic },
    body: json ? JSON.stringify({ token }) : new URLSearchParams({ token, token_type_hint: hint }),
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  return res.ok;
}

// ---- access-token cache and refresh with rotation ----------------------------------

const cache = new Map<string, { token: string; exp: number }>();
const unsaved = new Map<string, string>();
const inflight = new Map<string, Promise<{ token: string; expiresInSec: number }>>();

export function clearOAuthTokens(label?: string) {
  if (!label) {
    cache.clear();
    unsaved.clear();
    inflight.clear();
    return;
  }
  cache.delete(label);
  unsaved.delete(label);
  inflight.delete(label);
}

const isGrantError = (e: unknown) => e instanceof ProviderError && (e.status === 400 || e.status === 401 || e.status === 403);

/** Account plus the message used when its sign-in has run out. */
export function reconnectMessage(def: ServiceDef, label: string, at?: string): string {
  return `${def.name} sign-in for ${label} ${at ? `expired on ${at.slice(0, 10)}` : "has no usable token"}; reconnect ${def.name} on /connect (Reconnect on the ${label} card). Nothing was sent.`;
}

async function doRefresh(def: OAuthService, label: string): Promise<{ token: string; expiresInSec: number }> {
  const account = await getAccount(label, { fresh: true });
  const stored = account.refresh_token;
  if (!stored && def.auth.allowNoRefreshToken) {
    // No refresh token (allowNoRefreshToken): the stored access token works until it expires, then only a reconnect helps.
    const token = account.secrets?.accessToken ?? "";
    const by = account.service?.config?.reconnectBy;
    const left = by ? Date.parse(by) - Date.now() : NaN;
    // A token with no recorded expiry (a service that does not track reconnects, e.g. Notion's non-expiring tokens) is used as is.
    const expired = by ? !(left > 60_000) : Boolean(def.auth.trackReconnect);
    if (!token || expired) throw new Error(reconnectMessage(def, label, by));
    const renew = def.auth.refreshAccessToken;
    const issued = Date.parse(account.service?.config?.tokenIssuedAt ?? "");
    if (renew && Number.isFinite(issued) && Date.now() - issued >= renew.minAgeMs) {
      try {
        const t = await renew.refresh(token, oauthCall(def));
        const now = Date.now();
        const config = { tokenIssuedAt: new Date(now).toISOString(), ...(t.expires_in ? { reconnectBy: new Date(now + t.expires_in * 1000).toISOString() } : {}) };
        await replaceServiceAccessToken(label, token, { accessToken: t.access_token, config });
        const exp = t.expires_in ? now + t.expires_in * 1000 : by ? Date.parse(by) : now + 3_600_000;
        cache.set(label, { token: t.access_token, exp });
        return { token: t.access_token, expiresInSec: Math.floor((exp - now) / 1000) };
      } catch {
        // Keep the current token while it is still valid; the next use tries again.
      }
    }
    // Without a recorded expiry the token is cached for an hour and checked again after that.
    const exp = by ? Date.parse(by) : Date.now() + 3_600_000;
    cache.set(label, { token, exp });
    return { token, expiresInSec: Math.floor((exp - Date.now()) / 1000) };
  }
  const candidates = [...new Set([stored, unsaved.get(label)].filter((x): x is string => !!x))];
  let t: OAuthTokens | undefined;
  let used = "";
  let lastErr: unknown = new Error(`${label} has no refresh token; reconnect it on /connect.`);
  for (const rt of candidates) {
    try {
      t = await tokenRequest(def, { grant_type: "refresh_token", refresh_token: rt }, `${def.name} token refresh`);
      used = rt;
      break;
    } catch (e) {
      lastErr = e;
      if (!isGrantError(e)) throw e;
    }
  }
  if (!t) throw lastErr;
  const expiresInSec = t.expires_in || 3600;
  cache.set(label, { token: t.access_token, exp: Date.now() + expiresInSec * 1000 });
  const next = t.refresh_token && t.refresh_token !== used ? t.refresh_token : used !== stored ? used : undefined;
  if (next) {
    unsaved.set(label, next);
    let outcome: RotationOutcome;
    try {
      outcome = await persistRotatedRefreshToken(label, { stored, used, next });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new Error(`${def.name} issued a new refresh token for ${label} but saving it failed (${why}). This server instance keeps it in memory and retries on the next call; if the error persists, reconnect ${label} on /connect.`);
    }
    // "superseded": another instance saved its own rotation first; ours stays in memory only as a fallback (see rotation.ts).
    if (outcome === "saved") unsaved.delete(label);
  }
  return { token: t.access_token, expiresInSec };
}

/** Always refreshes (proves the grant works), caches the access token, persists a rotated refresh token. */
export function refreshOAuthToken(def: OAuthService, account: Pick<Account, "label">): Promise<{ token: string; expiresInSec: number }> {
  const running = inflight.get(account.label);
  if (running) return running;
  const p = doRefresh(def, account.label).finally(() => inflight.delete(account.label));
  inflight.set(account.label, p);
  return p;
}

export async function oauthAccessToken(def: OAuthService, account: Pick<Account, "label">): Promise<string> {
  const hit = cache.get(account.label);
  if (hit && hit.exp - 60_000 > Date.now()) return hit.token;
  return (await refreshOAuthToken(def, account)).token;
}
