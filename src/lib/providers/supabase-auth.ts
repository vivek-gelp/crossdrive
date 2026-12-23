/**
 * OAuth for Supabase organisations (Management API OAuth app, BETA): consent URL, code exchange, refresh with
 * rotation, revocation, and the in-memory access-token cache.
 *
 * Endpoints (https://api.supabase.com/api/v1-json, docs/guides/integrations/build-a-supabase-oauth-integration):
 * GET /v1/oauth/authorize (client_id, redirect_uri, response_type=code, state, code_challenge S256, optional
 * organization_slug), POST /v1/oauth/token (form body; client id and secret as a Basic auth header), POST
 * /v1/oauth/revoke (JSON client_id, client_secret, refresh_token). Scopes are set on the OAuth app, not requested.
 *
 * Rotation: the docs do not say whether refresh tokens rotate, so we assume they may. A new refresh token is saved
 * before the access token is used (rotation.ts: compare-and-set on the stored record, conflicts resolved there) and kept in memory
 * until saved; a refresh that fails with the stored token is retried once with the in-memory one, and a token that
 * another instance rotated is picked up because every refresh starts from a fresh store read.
 *
 * Personal access tokens: Supabase keeps one authorisation per user and OAuth app, so authorising the app for a second
 * organisation ends the refresh token issued for the first ("No such refresh token found"). A label can therefore also
 * be connected with a personal access token (sbp_..., `secrets.accessToken`), which reaches every organisation of its
 * user and does not end when another label connects. The label stays bound to one organisation either way.
 */
import { baseUrl, envName } from "../config";
import { getAccount, type Account } from "../store";
import { persistRotatedRefreshToken, type RotationOutcome } from "./rotation";
import { currentProviderFetch, supabaseOAuthClient } from "./env";
import { ProviderError } from "./types";

export const SUPABASE_API = "https://api.supabase.com";
export const SUPABASE_AUTHORIZE_URL = `${SUPABASE_API}/v1/oauth/authorize`;
export const SUPABASE_TOKEN_URL = `${SUPABASE_API}/v1/oauth/token`;
export const SUPABASE_REVOKE_URL = `${SUPABASE_API}/v1/oauth/revoke`;

export const ORG_SLUG_RE = /^[\w-]{1,64}$/;
/** Shape of a Supabase personal access token (sbp_ followed by letters and digits). */
export const SUPABASE_PAT_RE = /^sbp_[A-Za-z0-9_]{16,200}$/;

/** The label's personal access token, when it was connected with one instead of OAuth. */
export function supabasePat(account: Pick<Account, "secrets">): string | undefined {
  const t = account.secrets?.accessToken;
  return t && SUPABASE_PAT_RE.test(t) ? t : undefined;
}

export function supabaseRedirectUri(): string {
  return `${baseUrl()}/connect/supabase/callback`;
}

function requireClient() {
  const c = supabaseOAuthClient();
  if (!c) throw new Error(`Supabase OAuth app is not configured (${envName("SUPABASE_OAUTH_CLIENT_ID")} / ${envName("SUPABASE_OAUTH_CLIENT_SECRET")})`);
  return c;
}

export function supabaseConsentUrl(state: string, codeChallenge: string, orgSlug?: string): string {
  const { clientId } = requireClient();
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: supabaseRedirectUri(),
    response_type: "code",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  if (orgSlug) q.set("organization_slug", orgSlug);
  return `${SUPABASE_AUTHORIZE_URL}?${q}`;
}

export interface SupabaseTokens {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type?: string;
  scope?: string;
  project_refs?: string[] | null;
}

async function errorDetail(res: Response): Promise<string> {
  try {
    const j = (await res.json()) as { error?: unknown; error_description?: unknown; message?: unknown };
    const parts = [j.error, j.error_description, j.message].filter((x): x is string => typeof x === "string" && x.length > 0);
    return [...new Set(parts)].join(": ").slice(0, 300);
  } catch {
    return "";
  }
}

async function tokenRequest(body: Record<string, string>, what: string): Promise<SupabaseTokens> {
  const { clientId, clientSecret } = requireClient();
  const res = await currentProviderFetch()(SUPABASE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams(body),
  });
  if (!res.ok) {
    const detail = await errorDetail(res);
    throw new ProviderError(`${what} failed (${res.status}${detail ? `: ${detail}` : ""})`, res.status, detail || undefined);
  }
  const t = (await res.json()) as SupabaseTokens;
  if (!t.access_token) throw new Error(`${what} returned no access token`);
  return t;
}

export function exchangeSupabaseCode(code: string, codeVerifier: string): Promise<SupabaseTokens> {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: supabaseRedirectUri(), code_verifier: codeVerifier }, "Supabase token exchange");
}

function refreshRequest(refreshToken: string): Promise<SupabaseTokens> {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }, "Supabase token refresh");
}

/** Revoke the app's authorisation for this refresh token. Resolves true when Supabase confirms (204 / 2xx). */
export async function revokeSupabaseToken(refreshToken: string): Promise<boolean> {
  const { clientId, clientSecret } = requireClient();
  const res = await currentProviderFetch()(SUPABASE_REVOKE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken }),
  });
  return res.ok;
}

// ---- access-token cache and refresh (memory only) ------------------------------

const cache = new Map<string, { token: string; exp: number }>();
/** Rotated refresh tokens not (yet) confirmed in the store, per label. */
const unsaved = new Map<string, string>();
const inflight = new Map<string, Promise<{ token: string; expiresInSec: number }>>();

/** Forget cached tokens (tests, reconnects, disconnects). */
export function clearSupabaseTokens(label?: string) {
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

/** Forget only the cached access token of a label (after Supabase answered 401), so the next call refreshes. */
export function forgetSupabaseAccessToken(label: string) {
  cache.delete(label);
}

const isGrantError = (e: unknown) => e instanceof ProviderError && (e.status === 400 || e.status === 401 || e.status === 403);

async function persistRotated(label: string, t: { stored: string; used: string; next: string }): Promise<void> {
  let outcome: RotationOutcome;
  try {
    outcome = await persistRotatedRefreshToken(label, t);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(
      `Supabase issued a new refresh token for ${label} but saving it failed (${why}). This server instance keeps it in memory and retries on the next call; if the error persists, reconnect ${label} on /connect.`,
    );
  }
  // "superseded": another instance saved its own rotation first; ours stays in memory only as a fallback (see rotation.ts).
  if (outcome === "saved") unsaved.delete(label);
}

async function doRefresh(label: string): Promise<{ token: string; expiresInSec: number }> {
  const stored = (await getAccount(label, { fresh: true })).refresh_token;
  const candidates = [...new Set([stored, unsaved.get(label)].filter((x): x is string => !!x))];
  let t: SupabaseTokens | undefined;
  let used = "";
  let lastErr: unknown;
  for (const rt of candidates) {
    try {
      t = await refreshRequest(rt);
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
    await persistRotated(label, { stored, used, next });
  }
  return { token: t.access_token, expiresInSec };
}

/** Always refreshes (proves the grant still works), caches the access token and persists a rotated refresh token. One refresh per label at a time per instance. */
export function refreshSupabaseToken(account: Pick<Account, "label">): Promise<{ token: string; expiresInSec: number }> {
  const running = inflight.get(account.label);
  if (running) return running;
  const p = doRefresh(account.label).finally(() => inflight.delete(account.label));
  inflight.set(account.label, p);
  return p;
}

/** A valid Management API access token for a Supabase label: its personal access token, or an OAuth access token refreshed within a minute of expiry. */
export async function supabaseAccessToken(account: Pick<Account, "label" | "secrets">): Promise<string> {
  const pat = supabasePat(account);
  if (pat) return pat;
  const hit = cache.get(account.label);
  if (hit && hit.exp - 60_000 > Date.now()) return hit.token;
  return (await refreshSupabaseToken(account)).token;
}

/** Live token check for the `status` tool and /connect (registered in status.ts). */
export async function checkSupabaseToken(account: Account): Promise<{ expiresInSec?: number }> {
  const pat = supabasePat(account);
  if (pat) {
    // No refresh to prove: ask for the bound organisation instead (proves the token works and still reaches it).
    const slug = account.supabaseOrg?.slug;
    if (!slug) throw new Error("No organisation recorded; reconnect the label.");
    const res = await currentProviderFetch()(`${SUPABASE_API}/v1/organizations/${encodeURIComponent(slug)}`, { headers: { Authorization: `Bearer ${pat}`, Accept: "application/json" } });
    if (!res.ok) {
      const detail = await errorDetail(res);
      throw new ProviderError(`Supabase access token check failed (${res.status}${detail ? `: ${detail}` : ""})`, res.status, detail || undefined);
    }
    return {};
  }
  return { expiresInSec: (await refreshSupabaseToken(account)).expiresInSec };
}

