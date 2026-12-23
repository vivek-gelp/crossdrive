import { appendAudit } from "./audit";
import { revokeGoogleToken } from "./google";
import { normaliseGroup } from "./groups";
import { hostingerToken, removeHostingerDraftRefs } from "./hostinger-account";
import { clearSupabaseTokens, revokeSupabaseToken, supabasePat } from "./providers/supabase-auth";
import { revokeDropboxToken, revokeMicrosoftToken } from "./providers/tokens";
import { revokeServiceAccount } from "./services/connect";
import { normaliseOptions } from "./services/options";
import { removeServiceRecords } from "./services/records";
import { serviceById } from "./services/index";
import { accountProvider, isCoreProvider, loadAccounts, mailGranted, removeAccount, updateAccount, type Account } from "./store";

/**
 * Owner actions from /connect: change mode / mail, disconnect one account, disconnect everything. Every action is
 * written to the audit log with the admin's e-mail as actor.
 */

export type Provider = ReturnType<typeof accountProvider>;
export type Revoker = (refreshToken: string) => Promise<boolean>;

const revokers = new Map<Provider, Revoker>([
  ["google", (t) => revokeGoogleToken(t, revokeFetch ?? fetch)],
  ["microsoft", () => revokeMicrosoftToken()],
  ["dropbox", (t) => revokeDropboxToken(t)],
  ["supabase", (t) => revokeSupabaseToken(t)],
]);
let revokeFetch: typeof fetch | undefined;

/** Providers other than Google register their token revocation here. */
export function registerRevoker(provider: Provider, fn: Revoker) {
  revokers.set(provider, fn);
}

/** Test seam: the fetch used for Google's revoke endpoint. */
export function setRevokeFetch(f: typeof fetch | undefined) {
  revokeFetch = f;
}

/**
 * The record to store after a successful provider consent. New accounts default to mode "write" and mail "draft"
 * (mail "off" for Dropbox, and for Microsoft when Outlook mail was not granted; a Hostinger mailbox is mail only and
 * also starts at "draft", and its reconnect keeps its mail setting). A new Supabase label starts at level
 * (mode) "read" with mail "off"; its reconnect keeps the level. A reconnect keeps the label's mode, and
 * for Google its mail, exactly as they were, including a legacy record's absent mail field. A Microsoft reconnect keeps
 * its mail when mail was already granted, starts at "draft" when this consent first grants it, and is "off" without it.
 */
export function connectedAccountRecord(
  fresh: { label: string; email: string; refresh_token: string; scopes: string[]; provider: Provider; supabaseOrg?: Account["supabaseOrg"] },
  existing: Account | undefined,
  now = new Date(),
): Account {
  const base: Account = { ...fresh, connectedAt: now.toISOString() };
  if (existing) {
    if (existing.mode !== undefined) base.mode = existing.mode;
    if (existing.group !== undefined) base.group = existing.group;
    if (existing.options !== undefined) base.options = existing.options;
    if (existing.mailFromName !== undefined) base.mailFromName = existing.mailFromName;
    if (existing.mailSignature !== undefined) base.mailSignature = existing.mailSignature;
    if (fresh.provider === "microsoft") base.mail = !mailGranted(fresh) ? "off" : mailGranted(existing) ? (existing.mail ?? "draft") : "draft";
    else if (fresh.provider === "hostinger") base.mail = existing.mail ?? "draft";
    else if (fresh.provider !== "google") base.mail = "off";
    else if (existing.mail !== undefined) base.mail = existing.mail;
    return base;
  }
  // Supabase and every service of the kit start read only, without mail.
  if (fresh.provider === "supabase" || !isCoreProvider(fresh.provider)) return { ...base, mode: "read", mail: "off" };
  return { ...base, mode: "write", mail: fresh.provider === "google" || mailGranted(fresh) ? "draft" : "off" };
}

/** Modes for every account; "manage" is accepted for Supabase labels only, "approve" for kit services with write tools. */
export const MODES = ["read", "approve", "write", "manage"] as const;
/** Providers with a mailbox behind the mail_* tools. */
const MAIL_PROVIDERS: readonly Provider[] = ["google", "microsoft", "hostinger"];
export const MAIL_MODES = ["off", "draft", "send"] as const;

export async function setAccountMode(label: string, mode: string, actor: string): Promise<Account> {
  if (!(MODES as readonly string[]).includes(mode)) throw new Error(`mode must be one of ${MODES.join(", ")}`);
  if (mode === "manage" || mode === "approve") {
    const cur = (await loadAccounts(true)).find((a) => a.label === label);
    if (!cur) throw new Error(`No connected account labelled "${label}"`);
    if (mode === "manage" && accountProvider(cur) !== "supabase") throw new Error(`Mode "manage" exists for Supabase accounts only; use read or write for ${label}.`);
    if (mode === "approve" && !serviceById(accountProvider(cur))?.tools.some((t) => t.level === "write")) {
      throw new Error(`"Ask me first" exists for services with write tools only; use read or write for ${label}.`);
    }
  }
  const a = await updateAccount(label, { mode: mode as Account["mode"] });
  await appendAudit({ tool: "admin_mode", account: label, actor, note: `mode=${mode}` });
  return a;
}

export async function setAccountMail(label: string, mail: string, actor: string): Promise<Account> {
  if (!(MAIL_MODES as readonly string[]).includes(mail)) throw new Error(`mail must be one of ${MAIL_MODES.join(", ")}`);
  const cur = (await loadAccounts(true)).find((a) => a.label === label);
  if (!cur) throw new Error(`No connected account labelled "${label}"`);
  if (mail !== "off" && !MAIL_PROVIDERS.includes(accountProvider(cur))) throw new Error(`Mail is only available for Google, Microsoft and Hostinger accounts.`);
  if (mail !== "off" && accountProvider(cur) === "microsoft" && !mailGranted(cur)) throw new Error(`Outlook mail is not granted for ${label}; use Reconnect on its card first.`);
  const a = await updateAccount(label, { mail: mail as Account["mail"] });
  await appendAudit({ tool: "admin_mail", account: label, actor, note: `mail=${mail}` });
  return a;
}

/** Set or clear (empty value) the company an account belongs to. Owner only, from /connect; no tool calls this. */
export async function setAccountGroup(label: string, value: string, actor: string): Promise<Account> {
  const group = normaliseGroup(value);
  const cur = (await loadAccounts(true)).find((a) => a.label === label);
  if (!cur) throw new Error(`No connected account labelled "${label}"`);
  const a = await updateAccount(label, { group });
  await appendAudit({ tool: "admin_group", account: label, actor, note: group ? `group=${group}` : "group removed" });
  return a;
}

/**
 * Set the optional capabilities (ServiceDef.options) of a kit-service label: the complete new set, empty for none.
 * Owner only, from /connect; no tool calls this.
 */
export async function setAccountOptions(label: string, values: readonly string[], actor: string): Promise<Account> {
  const cur = (await loadAccounts(true)).find((a) => a.label === label);
  if (!cur) throw new Error(`No connected account labelled "${label}"`);
  const def = serviceById(accountProvider(cur));
  if (!def?.options?.length) throw new Error(`${label} has no options to choose.`);
  const options = normaliseOptions(def, values);
  const a = await updateAccount(label, { options: options.length ? options : undefined });
  await appendAudit({ tool: "admin_options", account: label, actor, service: def.id, note: options.length ? `options=${options.join(",")}` : "options none" });
  return a;
}

export const MAX_FROM_NAME = 100;
export const MAX_SIGNATURE = 10_000;

const mailAccount = async (label: string) => {
  const cur = (await loadAccounts(true)).find((a) => a.label === label);
  if (!cur) throw new Error(`No connected account labelled "${label}"`);
  if (!MAIL_PROVIDERS.includes(accountProvider(cur))) throw new Error(`Mail settings exist for Google, Microsoft and Hostinger accounts only.`);
  return cur;
};

/** The sender display name as stored: trimmed, inner spaces collapsed; undefined clears it. Throws on control characters, angle brackets or excess length. */
export function normaliseFromName(value: string | null | undefined): string | undefined {
  const v = (value ?? "").trim().replace(/[ \t]+/g, " ");
  if (!v) return undefined;
  if (/[\u0000-\u001f\u007f<>]/.test(v)) throw new Error("The sender name may not contain line breaks or angle brackets.");
  if (v.length > MAX_FROM_NAME) throw new Error(`The sender name is longer than ${MAX_FROM_NAME} characters.`);
  return v;
}

/** Set or clear (empty value) the display name of the account's From header. Owner only, from /connect; no tool calls this. */
export async function setAccountFromName(label: string, value: string, actor: string): Promise<Account> {
  const mailFromName = normaliseFromName(value);
  await mailAccount(label);
  const a = await updateAccount(label, { mailFromName });
  await appendAudit({ tool: "admin_mail_from_name", account: label, actor, note: mailFromName ? "sender name set" : "sender name removed" });
  return a;
}

/** Set or clear (empty value) the signature appended to outgoing mail (plain text or HTML). Owner only, from /connect; no tool calls this. */
export async function setAccountSignature(label: string, value: string, actor: string): Promise<Account> {
  const v = value.replace(/\r\n/g, "\n").trim();
  if (v.length > MAX_SIGNATURE) throw new Error(`The signature is longer than ${MAX_SIGNATURE} characters.`);
  if (/\u0000/.test(v)) throw new Error("The signature contains a NUL character.");
  await mailAccount(label);
  const a = await updateAccount(label, { mailSignature: v || undefined });
  // The signature text stays out of the audit log, like mail bodies.
  await appendAudit({ tool: "admin_mail_signature", account: label, actor, note: v ? `signature set (${v.length} characters)` : "signature removed" });
  return a;
}

export interface DisconnectResult {
  label: string;
  email: string;
  /** true: the provider confirmed revocation; false: it failed (the account is removed anyway); "shared": kept because another label uses the same grant. */
  revoked: boolean | "shared";
}

async function revokeFor(account: Account, remaining: Account[]): Promise<DisconnectResult["revoked"]> {
  const provider = accountProvider(account);
  // Each kit-service label holds its own credential: revoked on its own, by the service where it can.
  if (!isCoreProvider(provider)) return revokeServiceAccount(account).catch(() => false);
  // A Supabase personal access token has no revoke call: the owner deletes it in Supabase. Report it as shared while
  // another label still uses the same token, so nobody deletes it from under that label.
  const pat = provider === "supabase" ? supabasePat(account) : undefined;
  if (pat) return remaining.some((o) => accountProvider(o) === "supabase" && supabasePat(o) === pat) ? "shared" : false;
  // A Hostinger Mail API token has no revoke call it can make itself: the owner revokes it in hPanel. "shared" while
  // another label still uses the same token.
  if (provider === "hostinger") return remaining.some((o) => accountProvider(o) === "hostinger" && sameHostingerToken(o, account)) ? "shared" : false;
  // A Google refresh-token revoke ends the whole grant for that Google account, so keep it while another label uses it.
  // Each Supabase label holds its own per-organisation authorisation, so it is always revoked on its own.
  const shared = provider !== "supabase" && remaining.some((o) => accountProvider(o) === provider && o.email.toLowerCase() === account.email.toLowerCase());
  if (shared) return "shared";
  const fn = revokers.get(provider);
  if (!fn) return false;
  try {
    return await fn(account.refresh_token);
  } catch {
    return false;
  }
}

function sameHostingerToken(a: Account, b: Account): boolean {
  try {
    return hostingerToken(a) === hostingerToken(b);
  } catch {
    return false;
  }
}

/** Revoke (best effort) then remove one account. */
export async function disconnectAccount(label: string, actor: string): Promise<DisconnectResult> {
  const accounts = await loadAccounts(true);
  const account = accounts.find((a) => a.label === label);
  if (!account) throw new Error(`No connected account labelled "${label}"`);
  const revoked = await revokeFor(
    account,
    accounts.filter((a) => a.label !== label),
  );
  await removeAccount(label);
  if (!isCoreProvider(accountProvider(account))) await removeServiceRecords(accountProvider(account), label);
  if (accountProvider(account) === "hostinger") await removeHostingerDraftRefs(label).catch(() => undefined);
  clearSupabaseTokens(label);
  await appendAudit({ tool: "admin_disconnect", account: label, actor, email: account.email, note: `revoked=${revoked}` });
  return { label, email: account.email, revoked };
}

/** Kill switch: revoke and remove every connected account. */
export async function disconnectAll(actor: string): Promise<DisconnectResult[]> {
  const accounts = await loadAccounts(true);
  const out: DisconnectResult[] = [];
  const seen = new Set<string>();
  for (const a of accounts) {
    const perLabel = accountProvider(a) === "supabase" || accountProvider(a) === "hostinger" || !isCoreProvider(accountProvider(a));
    const key = perLabel ? `${accountProvider(a)}:${a.label}` : `${accountProvider(a)}:${a.email.toLowerCase()}`;
    // Every label goes, so each grant is revoked exactly once.
    const revoked = seen.has(key) ? "shared" : await revokeFor(a, []);
    seen.add(key);
    await removeAccount(a.label);
    if (!isCoreProvider(accountProvider(a))) await removeServiceRecords(accountProvider(a), a.label);
    if (accountProvider(a) === "hostinger") await removeHostingerDraftRefs(a.label).catch(() => undefined);
    await appendAudit({ tool: "admin_disconnect", account: a.label, actor, email: a.email, note: `kill switch; revoked=${revoked}` });
    out.push({ label: a.label, email: a.email, revoked });
  }
  return out;
}
