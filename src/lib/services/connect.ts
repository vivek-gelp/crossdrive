/**
 * Connecting, checking and disconnecting service accounts (the logic behind /connect/service/[id]/...; the route
 * files stay thin). Admin-only: the caller passes the admin e-mail from the session cookie.
 *
 * Token services: the pasted fields are validated, `verify` is called through the guarded client, and only then is
 * the account stored (secret fields in Account.secrets inside the encrypted record, the rest in Account.service).
 * A secret is never echoed back, put in a URL, logged or audited; errors name the HTTP status, never the value.
 * New accounts start at level "read" with mail "off"; a reconnect keeps the level.
 */
import { connectedAccountRecord } from "../accounts";
import { appendAudit } from "../audit";
import { isValidLabel, LABEL_RE } from "../config";
import { assertLabelFree } from "../providers/connect";
import { issueProviderState, verifyProviderState } from "../providers/state";
import { loadAccounts, upsertAccount, type Account, type AccountProvider } from "../store";
import { apiFor, apiForAccount, credsOf } from "./context";
import { redact } from "./http";
import { serviceById } from "./index";
import { clearOAuthTokens, exchangeCode, isOAuthService, oauthAuthorizeUrl, refreshOAuthToken, revokeOAuthToken, type OAuthService } from "./oauth";
import type { ServiceCreds, ServiceDef, ServiceIdentity, TokenAuth } from "./types";

export function requireService(id: string): ServiceDef {
  const def = serviceById(id);
  if (!def) throw new Error(`Unknown service "${id}".`);
  return def;
}

/** Validate a token service's form fields. Error messages name the field, never its value. */
export function readTokenFields(auth: TokenAuth, form: URLSearchParams): ServiceCreds {
  const creds: ServiceCreds = { secrets: {}, config: {} };
  for (const f of auth.fields) {
    const v = (form.get(f.name) ?? "").trim();
    if (!v) {
      if (f.optional) continue;
      throw new Error(`${f.label} is required.`);
    }
    if (v.length > 4096) throw new Error(`${f.label} is too long.`);
    if (f.pattern && !f.pattern.test(v)) throw new Error(`${f.label} does not look right${f.patternHint ? `: ${f.patternHint}` : "."}`);
    (f.secret ? creds.secrets : creds.config)[f.name] = v;
  }
  return creds;
}

function serviceRecord(def: ServiceDef, label: string, creds: ServiceCreds, who: ServiceIdentity, refreshToken: string, existing: Account | undefined): Account {
  const base = connectedAccountRecord({ label, email: who.identity, refresh_token: refreshToken, scopes: who.scopes?.length ? who.scopes : [def.id], provider: def.id as AccountProvider }, existing);
  return { ...base, mail: "off", ...(Object.keys(creds.secrets).length ? { secrets: creds.secrets } : {}), service: { config: creds.config, identity: who.identity, ...(who.detail ? { detail: who.detail } : {}) } };
}

/** Connect (or, with reconnect, replace the credential of) a token-service label. Returns the label. */
export async function connectTokenService(def: ServiceDef, form: URLSearchParams, admin: string): Promise<string> {
  if (def.auth.kind !== "token") throw new Error(`${def.name} is connected through its sign-in screen, not with a token.`);
  const label = (form.get("label") ?? "").trim().toLowerCase();
  if (!isValidLabel(label)) throw new Error(`The label must match ${LABEL_RE.source}: lower-case letters, digits and hyphens, starting with a letter.`);
  const existing = await assertLabelFree(label, def.id as AccountProvider);
  if (existing && form.get("reconnect") !== "1") throw new Error(`"${label}" is already connected. Use Reconnect on its card, or pick another label.`);
  const creds = readTokenFields(def.auth, form);
  const secrets = Object.values(creds.secrets);
  let who: ServiceIdentity;
  try {
    who = await def.verify(apiFor(def, creds, { readOnly: true }), creds);
  } catch (e) {
    throw new Error(redact(`${def.name} did not accept these credentials: ${e instanceof Error ? e.message : String(e)}. Nothing was stored.`, secrets));
  }
  await upsertAccount(serviceRecord(def, label, creds, who, "", existing));
  await appendAudit({ tool: existing ? "admin_reconnect" : "admin_connect", account: label, actor: admin, service: def.id, target: who.identity, note: `provider=${def.id}` }).catch(() => undefined);
  return label;
}

/** URL of an oauth service's authorise screen for `label`. */
export async function oauthStartUrl(def: ServiceDef, label: string, admin: string, reconnect: boolean): Promise<string> {
  if (!isOAuthService(def)) throw new Error(`${def.name} is connected with a token on /connect.`);
  if (!isValidLabel(label)) throw new Error(`The label must match ${LABEL_RE.source}.`);
  const existing = await assertLabelFree(label, def.id as AccountProvider);
  if (existing && !reconnect) throw new Error(`"${label}" is already connected. Use Reconnect on its card, or pick another label.`);
  const { state, challenge } = await issueProviderState({ provider: def.id, label, admin });
  return oauthAuthorizeUrl(def, state, challenge);
}

/** Handle an oauth service's redirect: verify state, exchange the code, record config and identity, store. Returns the label. */
export async function oauthCallback(def: ServiceDef, params: URLSearchParams, admin: string): Promise<string> {
  if (!isOAuthService(def)) throw new Error(`${def.name} has no sign-in callback.`);
  const st = await verifyProviderState(params.get("state") ?? "", def.id).catch(() => {
    throw new Error("Invalid or expired state; start again from /connect.");
  });
  if (st.admin !== admin) throw new Error("This consent was started by a different admin session.");
  const err = params.get("error");
  if (err) throw new Error(`${def.name} consent failed: ${params.get("error_description") ?? err}`.slice(0, 300));
  const code = params.get("code");
  if (!code) throw new Error(`Missing code from ${def.name}`);
  const existing = await assertLabelFree(st.label, def.id as AccountProvider);
  const tokens = await exchangeCode(def, code, st.verifier);
  if (!tokens.refresh_token) throw new Error(`${def.name} returned no refresh token.`);
  const refreshToken = tokens.refresh_token;
  const fail = async (msg: string): Promise<never> => {
    await revokeOAuthToken(def, refreshToken).catch(() => false);
    throw new Error(redact(`${msg} Nothing was connected.`, [refreshToken, tokens.access_token]));
  };
  const creds: ServiceCreds = { secrets: {}, config: {}, accessToken: tokens.access_token };
  try {
    if (def.auth.onConnect) creds.config = await def.auth.onConnect(apiFor(def, creds, { readOnly: true }), { params, tokens });
  } catch (e) {
    return fail(`${def.name}: ${e instanceof Error ? e.message : String(e)}.`);
  }
  let who: ServiceIdentity;
  try {
    who = await def.verify(apiFor(def, creds, { readOnly: true }), creds);
  } catch (e) {
    return fail(`${def.name} did not accept the new authorisation: ${e instanceof Error ? e.message : String(e)}.`);
  }
  if (tokens.scope) who = { ...who, scopes: tokens.scope.split(/[\s,]+/).filter(Boolean) };
  await upsertAccount(serviceRecord(def, st.label, { secrets: {}, config: creds.config }, who, refreshToken, existing));
  await appendAudit({ tool: existing ? "admin_reconnect" : "admin_connect", account: st.label, actor: admin, service: def.id, target: who.identity, note: `provider=${def.id}` }).catch(() => undefined);
  clearOAuthTokens(st.label);
  return st.label;
}

/** Live check for status and /connect: the credential still works (an oauth grant refreshes). */
export async function checkServiceAccount(account: Account): Promise<{ expiresInSec?: number }> {
  const def = requireService(account.provider ?? "");
  let expiresInSec: number | undefined;
  if (isOAuthService(def)) expiresInSec = (await refreshOAuthToken(def as OAuthService, account)).expiresInSec;
  await def.verify(apiForAccount(def, account, { readOnly: true }), credsOf(account));
  return expiresInSec === undefined ? {} : { expiresInSec };
}

/** Revoke at disconnect, where the service can. Resolves true when the service confirmed. */
export async function revokeServiceAccount(account: Account): Promise<boolean> {
  const def = serviceById(account.provider);
  if (!def) return false;
  clearOAuthTokens(account.label);
  if (isOAuthService(def)) return account.refresh_token ? revokeOAuthToken(def, account.refresh_token) : false;
  if (!def.revoke) return false;
  // The revoke call itself may need a write method (DELETE of a token grant is the service's revoke endpoint, not data).
  return def.revoke(apiFor(def, credsOf(account), { readOnly: false, allowDelete: true }), credsOf(account));
}

/** Labels of connected accounts per service id (for registering only the tools of connected services). */
export async function connectedServiceIds(accounts?: Account[]): Promise<string[]> {
  const list = accounts ?? (await loadAccounts());
  return [...new Set(list.map((a) => a.provider ?? "google").filter((p) => serviceById(p) !== undefined))].sort();
}
