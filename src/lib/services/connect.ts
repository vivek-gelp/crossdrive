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
import { encKey, isValidLabel, LABEL_RE } from "../config";
import { decryptJson, encryptJson } from "../crypto";
import { assertLabelFree } from "../providers/connect";
import { issueProviderState, verifyProviderState } from "../providers/state";
import { getStore, loadAccounts, upsertAccount, type Account, type AccountProvider } from "../store";
import { apiFor, apiForAccount, credsOf } from "./context";
import { redact } from "./http";
import { serviceById } from "./index";
import { rpcFor } from "./rpc";
import { clearOAuthTokens, defForAccount, exchangeCode, isOAuthService, oauthAuthorizeUrl, oauthDefFor, refreshOAuthToken, revokeGrant, signInView, SIGNED_IN, type OAuthService } from "./oauth";
import type { AdminDetails, ServiceCreds, ServiceDef, ServiceIdentity, TokenAuth } from "./types";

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

/** verify()'s discovered config, kept only when it is plain, short and does not shadow a secret or an entered value. */
function discoveredConfig(def: ServiceDef, creds: ServiceCreds, who: ServiceIdentity): Record<string, string> {
  const secretNames = new Set([...Object.keys(creds.secrets), ...(def.auth.kind === "token" ? def.auth.fields.filter((f) => f.secret).map((f) => f.name) : [])]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(who.config ?? {})) {
    if (/^[a-z][a-zA-Z0-9]{0,31}$/.test(k) && k !== SIGNED_IN.key && typeof v === "string" && v.length <= 200 && !secretNames.has(k) && !creds.config[k]) out[k] = v;
  }
  return out;
}

function serviceRecord(def: ServiceDef, label: string, creds: ServiceCreds, who: ServiceIdentity, refreshToken: string, existing: Account | undefined): Account {
  const base = connectedAccountRecord({ label, email: who.identity, refresh_token: refreshToken, scopes: who.scopes?.length ? who.scopes : [def.id], provider: def.id as AccountProvider }, existing);
  const config = { ...discoveredConfig(def, creds, who), ...creds.config };
  return { ...base, mail: "off", ...(Object.keys(creds.secrets).length ? { secrets: creds.secrets } : {}), service: { config, identity: who.identity, ...(who.detail ? { detail: who.detail } : {}) } };
}

/** What a connect tells the owner beyond "connected" (a level put back to read only). */
export interface ConnectNote {
  notice?: string;
}

/**
 * ServiceDef.workspaceKey: a reconnect must reach the same workspace (else this throws the reason), and one that may
 * widen what the label sees or does (sign-in or token, credential kind, identity, or a workspace it cannot confirm)
 * puts the label back to read only. Returns the record to store and, when the level was reset, the owner's notice.
 */
function guardWorkspace(def: ServiceDef, existing: Account | undefined, record: Account): { record: Account; notice?: string } {
  const key = def.workspaceKey;
  if (!key || !existing) return { record };
  const before = existing.service?.config ?? {};
  const after = record.service?.config ?? {};
  if (before[key] && after[key] && before[key] !== after[key]) {
    const now = record.service?.detail ?? after[key];
    const was = existing.service?.detail ?? before[key];
    throw new Error(`This reaches the ${def.name} workspace "${now}", but "${record.label}" is "${was}". Connect it under its own label instead.`);
  }
  const how = (c: Record<string, string>) => `${c[SIGNED_IN.key] ?? "token"}|${c.credentialKind ?? ""}`;
  const unchanged = Boolean(before[key] && after[key]) && how(before) === how(after) && existing.service?.identity === record.service?.identity;
  if (unchanged || !record.mode || record.mode === "read") return { record };
  return {
    record: { ...record, mode: "read" },
    notice: `"${record.label}" is back to Read only, because the new connection may see or do more than the old one. Set its level again when you are ready.`,
  };
}

/** Connect (or, with reconnect, replace the credential of) a token-service label. Returns the label. */
export async function connectTokenService(def: ServiceDef, form: URLSearchParams, admin: string, note?: ConnectNote): Promise<string> {
  if (def.auth.kind !== "token") throw new Error(`${def.name} is connected through its sign-in screen, not with a token.`);
  const label = (form.get("label") ?? "").trim().toLowerCase();
  if (!isValidLabel(label)) throw new Error(`The label must match ${LABEL_RE.source}: lower-case letters, digits and hyphens, starting with a letter.`);
  const existing = await assertLabelFree(label, def.id as AccountProvider);
  if (existing && form.get("reconnect") !== "1") throw new Error(`"${label}" is already connected. Use Reconnect on its card, or pick another label.`);
  const creds = readTokenFields(def.auth, form);
  const secrets = Object.values(creds.secrets);
  let who: ServiceIdentity;
  const rpc = rpcFor(def, creds, "read");
  try {
    who = await def.verify(apiFor(def, creds, { readOnly: true }), creds, rpc);
  } catch (e) {
    throw new Error(redact(`${def.name} did not accept these credentials: ${e instanceof Error ? e.message : String(e)}. Nothing was stored.`, secrets));
  } finally {
    await rpc?.close();
  }
  const guarded = guardWorkspace(def, existing, serviceRecord(def, label, creds, who, "", existing));
  // Switching a signed-in label to a pasted token: end the sign-in's grant too, where the service can.
  const wasSignedIn = existing && existing.service?.config?.[SIGNED_IN.key] === SIGNED_IN.value ? signInView(def) : undefined;
  if (wasSignedIn && existing) await revokeGrant(wasSignedIn, { refreshToken: existing.refresh_token || undefined, accessToken: existing.secrets?.accessToken, label }).catch(() => false);
  await upsertAccount(guarded.record);
  // A label that was signed in before keeps no cached access token from that sign-in.
  clearOAuthTokens(label);
  await appendAudit({ tool: existing ? "admin_reconnect" : "admin_connect", account: label, actor: admin, service: def.id, target: who.identity, note: `provider=${def.id}${guarded.notice ? " level=read" : ""}` }).catch(() => undefined);
  if (note && guarded.notice) note.notice = guarded.notice;
  return label;
}

/**
 * Store an account a multi-step sign-in (StepsAuth) has verified: the same record and audit entry as a token connect
 * (level "read", mail "off"; a reconnect keeps the level). `creds.secrets` are stored encrypted with the account.
 */
export async function storeConnectedService(def: ServiceDef, label: string, creds: ServiceCreds, who: ServiceIdentity, admin: string, reconnect: boolean): Promise<string> {
  if (def.auth.kind !== "steps") throw new Error(`${def.name} is not connected through its own sign-in pages.`);
  if (!isValidLabel(label)) throw new Error(`The label must match ${LABEL_RE.source}.`);
  const existing = await assertLabelFree(label, def.id as AccountProvider);
  if (existing && !reconnect) throw new Error(`"${label}" is already connected. Use Reconnect on its card, or pick another label.`);
  await upsertAccount(serviceRecord(def, label, creds, who, "", existing));
  await appendAudit({ tool: existing ? "admin_reconnect" : "admin_connect", account: label, actor: admin, service: def.id, target: who.identity, note: `provider=${def.id}` }).catch(() => undefined);
  return label;
}

/** Before the first step of a multi-step sign-in: the label is valid and free (or this is a reconnect of it). */
export async function assertConnectableLabel(def: ServiceDef, label: string, reconnect: boolean): Promise<void> {
  if (!isValidLabel(label)) throw new Error(`The label must match ${LABEL_RE.source}: lower-case letters, digits and hyphens, starting with a letter.`);
  const existing = await assertLabelFree(label, def.id as AccountProvider);
  if (existing && !reconnect) throw new Error(`"${label}" is already connected. Use Reconnect on its card, or pick another label.`);
  if (!existing && reconnect) throw new Error(`"${label}" is not connected; connect it as a new account.`);
}

/** Where an unfinished multi-step sign-in waits: one encrypted row per service and label. */
const PENDING_PREFIX = "connect-pending/";
/** Each step gives the next one 10 minutes ... */
export const PENDING_CONNECT_TTL_MS = 10 * 60_000;
/** ... but a sign-in never stays open longer than 15 minutes from its first step. */
export const PENDING_CONNECT_MAX_MS = 15 * 60_000;

interface PendingRow {
  admin: string;
  state: Record<string, string>;
  startedAt: string;
  expiresAt: string;
}

function pendingPath(def: ServiceDef, label: string): string {
  if (!isValidLabel(label)) throw new Error(`The label must match ${LABEL_RE.source}.`);
  return `${PENDING_PREFIX}${def.id}/${label}`;
}

async function readPendingRow(def: ServiceDef, label: string): Promise<PendingRow | undefined> {
  const text = await getStore().read(pendingPath(def, label));
  if (!text) return undefined;
  try {
    return decryptJson<PendingRow>(text, encKey());
  } catch {
    return undefined;
  }
}

/**
 * Keep the state between two steps of a sign-in (StepsAuth), encrypted with the accounts key, bound to the admin who
 * started it: 10 minutes for the next step, at most 15 minutes from the first one. `continued` marks a later step of
 * the same sign-in (it keeps the first step's start time); without it the sign-in starts afresh. The state may hold
 * secrets (an api hash, a partial session); never log it.
 */
export async function savePendingConnect(def: ServiceDef, label: string, admin: string, state: Record<string, string>, opts: { now?: Date; continued?: boolean } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const prev = opts.continued ? await readPendingRow(def, label) : undefined;
  if (opts.continued && (!prev || prev.admin !== admin)) throw new Error(`No sign-in for "${label}" is waiting; start again from /connect.`);
  const startedAt = prev && Date.parse(prev.startedAt) ? prev.startedAt : now.toISOString();
  const expires = Math.min(now.getTime() + PENDING_CONNECT_TTL_MS, Date.parse(startedAt) + PENDING_CONNECT_MAX_MS);
  const row: PendingRow = { admin, state, startedAt, expiresAt: new Date(expires).toISOString() };
  await getStore().write(pendingPath(def, label), encryptJson(row, encKey()));
}

/** The pending state, or an error saying to start again (missing, expired, or started by another admin). */
export async function readPendingConnect(def: ServiceDef, label: string, admin: string, now = new Date()): Promise<Record<string, string>> {
  const text = await getStore().read(pendingPath(def, label));
  const again = "start again from /connect";
  if (!text) throw new Error(`No sign-in for "${label}" is waiting; ${again}.`);
  let row: PendingRow;
  try {
    row = decryptJson(text, encKey());
  } catch {
    await clearPendingConnect(def, label);
    throw new Error(`The waiting sign-in for "${label}" could not be read; ${again}.`);
  }
  if (!(Date.parse(row.expiresAt) > now.getTime())) {
    await clearPendingConnect(def, label);
    throw new Error(`The sign-in for "${label}" expired (each step has 10 minutes, the whole sign-in 15); ${again}.`);
  }
  if (row.admin !== admin) throw new Error(`This sign-in was started by a different admin session; ${again}.`);
  return row.state;
}

/** Remove the pending row (Crossdrive's own bookkeeping, never a user's data). */
export async function clearPendingConnect(def: ServiceDef, label: string): Promise<void> {
  const store = getStore();
  const path = pendingPath(def, label);
  if (store.remove) await store.remove(path);
  else await store.write(path, "");
}

/** URL of an oauth service's authorise screen for `label`; `target` is the owner's OAuthAuth.connectTarget choice. */
export async function oauthStartUrl(service: ServiceDef, label: string, admin: string, reconnect: boolean, target?: string): Promise<string> {
  const def = oauthDefFor(service);
  if (!def) throw new Error(`${service.name} is connected with a token on /connect.`);
  if (!isValidLabel(label)) throw new Error(`The label must match ${LABEL_RE.source}.`);
  const existing = await assertLabelFree(label, def.id as AccountProvider);
  if (existing && !reconnect) throw new Error(`"${label}" is already connected. Use Reconnect on its card, or pick another label.`);
  const ct = def.auth.connectTarget;
  let chosen = (target ?? "").trim();
  if (chosen && !ct) throw new Error(`${def.name} takes no extra choice at connect.`);
  if (ct && chosen && (chosen.length > 120 || !ct.pattern.test(chosen))) throw new Error(`${ct.label} does not look right: ${ct.patternHint}`);
  if (ct && !chosen && reconnect) chosen = existing?.service?.config?.target ?? "";
  const { state, challenge } = await issueProviderState({ provider: def.id, label, admin, ...(chosen ? { target: chosen } : {}) });
  return oauthAuthorizeUrl(def, state, challenge);
}

/** Handle an oauth service's redirect: verify state, exchange the code, record config and identity, store. Returns the label. */
export async function oauthCallback(service: ServiceDef, params: URLSearchParams, admin: string, note?: ConnectNote): Promise<string> {
  const def = oauthDefFor(service);
  if (!def) throw new Error(`${service.name} has no sign-in callback.`);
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
  if (!tokens.refresh_token && !def.auth.allowNoRefreshToken) throw new Error(`${def.name} returned no refresh token.`);
  const refreshToken = tokens.refresh_token ?? "";
  const fail = async (msg: string): Promise<never> => {
    await revokeGrant(def, { refreshToken: refreshToken || undefined, accessToken: tokens.access_token }).catch(() => false);
    throw new Error(redact(`${msg} Nothing was connected.`, [refreshToken, tokens.access_token].filter(Boolean)));
  };
  const creds: ServiceCreds = { secrets: {}, config: {}, accessToken: tokens.access_token };
  try {
    if (def.auth.onConnect) creds.config = await def.auth.onConnect(apiFor(def, creds, { readOnly: true }), { params, tokens, ...(st.target ? { target: st.target } : {}) });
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
  const config: Record<string, string> = { ...creds.config, ...(st.target ? { target: st.target } : {}), ...reconnectConfig(def, tokens) };
  // A token service's sign-in (ServiceDef.signIn): the account is used through that sign-in from now on.
  if (!isOAuthService(service)) config[SIGNED_IN.key] = SIGNED_IN.value;
  // Without a refresh token (allowNoRefreshToken) the access token itself is kept, encrypted with the account.
  const secrets: Record<string, string> = refreshToken ? {} : { accessToken: tokens.access_token };
  let guarded: { record: Account; notice?: string };
  try {
    guarded = guardWorkspace(service, existing, serviceRecord(def, st.label, { secrets, config }, who, refreshToken, existing));
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  await upsertAccount(guarded.record);
  await appendAudit({ tool: existing ? "admin_reconnect" : "admin_connect", account: st.label, actor: admin, service: def.id, target: who.identity, note: `provider=${def.id}${guarded.notice ? " level=read" : ""}` }).catch(() => undefined);
  clearOAuthTokens(st.label);
  if (note && guarded.notice) note.notice = guarded.notice;
  return st.label;
}

/** OAuthAuth.trackReconnect: when the owner must sign in again (refresh token's lifetime, else the access token's). */
function reconnectConfig(def: OAuthService, t: { refresh_token?: string; expires_in?: number; refresh_token_expires_in?: number }, now = Date.now()): Record<string, string> {
  if (!def.auth.trackReconnect) return {};
  const sec = t.refresh_token ? t.refresh_token_expires_in : t.expires_in;
  return typeof sec === "number" && sec > 0 ? { reconnectBy: new Date(now + sec * 1000).toISOString(), ...(def.auth.refreshAccessToken ? { tokenIssuedAt: new Date(now).toISOString() } : {}) } : {};
}

/** Live check for status and /connect: the credential still works (an oauth grant refreshes). */
export async function checkServiceAccount(account: Account): Promise<{ expiresInSec?: number }> {
  const def = defForAccount(requireService(account.provider ?? ""), account);
  let expiresInSec: number | undefined;
  if (isOAuthService(def)) expiresInSec = (await refreshOAuthToken(def as OAuthService, account)).expiresInSec;

  const rpc = rpcFor(def, credsOf(account), "read", accountSecretValues(account));
  try {
    await def.verify(apiForAccount(def, account, { readOnly: true }), credsOf(account), rpc);
  } finally {
    await rpc?.close();
  }
  return expiresInSec === undefined ? {} : { expiresInSec };
}

/** Revoke at disconnect, where the service can. Resolves true when the service confirmed. */
export async function revokeServiceAccount(account: Account): Promise<boolean> {
  const service = serviceById(account.provider);
  if (!service) return false;
  const def = defForAccount(service, account);
  clearOAuthTokens(account.label);
  if (isOAuthService(def)) return revokeGrant(def, { refreshToken: account.refresh_token || undefined, accessToken: account.secrets?.accessToken, label: account.label }).catch(() => false);
  if (!def.revoke) return false;
  // The revoke call itself may need a write method (DELETE of a token grant is the service's revoke endpoint, not data).
  const rpc = rpcFor(def, credsOf(account), "revoke", accountSecretValues(account));
  try {
    return await def.revoke(apiFor(def, credsOf(account), { readOnly: false, allowDelete: true }), credsOf(account), rpc);
  } finally {
    await rpc?.close();
  }
}

function accountSecretValues(account: Account): string[] {
  return [...Object.values(account.secrets ?? {}), account.refresh_token].filter(Boolean);
}

/** Labels of connected accounts per service id (for registering only the tools of connected services). */
export async function connectedServiceIds(accounts?: Account[]): Promise<string[]> {
  const list = accounts ?? (await loadAccounts());
  return [...new Set(list.map((a) => a.provider ?? "google").filter((p) => serviceById(p) !== undefined))].sort();
}

/** ServiceDef.adminDetails of every connected kit account, by label: for the owner's /connect page only. */
export function adminDetailsFor(accounts: Account[]): Record<string, AdminDetails> {
  const out: Record<string, AdminDetails> = {};
  for (const a of accounts) {
    const def = serviceById(a.provider ?? "");
    if (!def?.adminDetails) continue;
    try {
      const d = def.adminDetails({ label: a.label, config: { ...a.service?.config }, secretNames: Object.keys(a.secrets ?? {}).filter((k) => (a.secrets?.[k] ?? "") !== "") });
      if (d) out[a.label] = d;
    } catch {
      // A card without its extra facts is better than no page.
    }
  }
  return out;
}
