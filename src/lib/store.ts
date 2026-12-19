import { del, get, list, put } from "@vercel/blob";
import { decryptJson, encryptJson } from "./crypto";
import { encKey, isValidLabel, LABEL_RE } from "./config";
import type { AccountLabel } from "./config";
import { refreshAccessToken } from "./google";
import { SupabaseStore, supabaseConfig } from "./store-supabase";
import type { ServiceProviderId } from "./services/index";

/**
 * Persistence. Supabase Postgres (store-supabase.ts) when CROSSDRIVE_SUPABASE_URL and CROSSDRIVE_SUPABASE_SERVICE_KEY
 * are both set, else Vercel Blob (private) when BLOB_READ_WRITE_TOKEN is present, otherwise an in-memory map (loudly
 * reported by /health; data is lost on cold start).
 */

export interface Account {
  label: AccountLabel;
  email: string;
  refresh_token: string;
  connectedAt: string;
  /** Short names of the granted Google scopes (`drive`, `gmail.modify`, ...). Records from before 0.4.0 have none and mean `["drive"]`. */
  scopes?: string[];
  /**
   * Provider. Absent on records from before 1.0 and means "google". "supabase" is a Supabase organisation (Management
   * API), not a file store. "hostinger" is one Hostinger mailbox (Mail API token), mail only.
   */
  provider?: AccountProvider;
  /**
   * Server-enforced access mode. Absent means "write" ("read" for Supabase). "read" blocks every write tool for this
   * account. "manage" exists for Supabase labels only: it adds project creation, pause and restore to "write".
   * "approve" exists for kit services only (src/lib/services): write tools are checked and queued in the outbox, and
   * nothing reaches the service until the owner approves the item on /outbox.
   */
  mode?: "read" | "approve" | "write" | "manage";
  /** Mail capability (Gmail, Outlook on Microsoft accounts, or a Hostinger mailbox). Absent (legacy record) means "send"; new connections default to "draft". "off" hides mail entirely. */
  mail?: "off" | "draft" | "send";
  /** Supabase only: the organisation this label's token is bound to. Every supabase_* tool refuses projects outside it. */
  supabaseOrg?: { slug: string; name: string };
  /** Hostinger Mail only: the Mail API's resource id of the one mailbox this label works on (hostinger-account.ts). */
  hostingerMailbox?: string;
  /**
   * Pasted credentials that are secret: the fields of a service of the service kit (src/lib/services), a Supabase
   * access token, a Hostinger Mail API token. Lives in the encrypted accounts record like refresh_token, is never
   * returned by any tool or page, and is removed with the account. OAuth services keep their refresh token in
   * refresh_token instead.
   */
  secrets?: Record<string, string>;
  /** Services only: non-secret settings (site URL, e-mail) and the identity verify() reported (login, workspace). */
  service?: { config?: Record<string, string>; identity?: string; detail?: string };
  /**
   * Optional company or brand the account belongs to (any provider), set by the owner on /connect (groups.ts). Lets
   * the AI client act per company. Absent on older records. No tool can change it.
   */
  group?: string;
  /**
   * Kit services only: the optional capabilities (ServiceDef.options ids, e.g. GitHub "merge") the owner turned on for
   * this label on /connect (services/options.ts). Absent means none. No tool can change it; a reconnect keeps it.
   */
  options?: string[];
  /** Mail (Google, Microsoft and Hostinger): display name for the From header of the account's own address, set by the owner on /connect. No tool can change it. */
  mailFromName?: string;
  /** Mail: signature appended to outgoing mail (plain text or HTML), set by the owner on /connect; takes precedence over Gmail's. No tool can change it. */
  mailSignature?: string;
}

/** The providers built into Crossdrive before the service kit. */
export type CoreProvider = "google" | "microsoft" | "dropbox" | "supabase" | "hostinger";
export const CORE_PROVIDERS: readonly CoreProvider[] = ["google", "microsoft", "dropbox", "supabase", "hostinger"];
/** A core provider or the id of a service in the registry (src/lib/services/index.ts); the type follows the registry. */
export type AccountProvider = CoreProvider | ServiceProviderId;
export type AccountMode = "read" | "approve" | "write" | "manage";

export function accountProvider(a: Pick<Account, "provider">): AccountProvider {
  return a.provider ?? "google";
}
export function isCoreProvider(p: string | undefined): p is CoreProvider {
  return p === undefined || (CORE_PROVIDERS as readonly string[]).includes(p);
}
/**
 * The account's mode. A record without one is "write" for Google, OneDrive and Dropbox (legacy records) and "read" for
 * everything else: Supabase and every kit service always store a mode, so an absent one fails closed. "approve" means
 * something only to the kit's registrar; on a core provider it reads as "read" (fails closed if one was ever stored).
 */
export function accountMode(a: Pick<Account, "mode"> & { provider?: Account["provider"] }): AccountMode {
  const core = a.provider === undefined || (CORE_PROVIDERS as readonly string[]).includes(a.provider);
  if (a.mode === "approve") return core ? "read" : "approve";
  return a.mode ?? (a.provider === undefined || a.provider === "google" || a.provider === "microsoft" || a.provider === "dropbox" ? "write" : "read");
}
export function accountMail(a: Pick<Account, "mail">): "off" | "draft" | "send" {
  return a.mail ?? "send";
}

/** Short names of the three Gmail scopes the consent flow asks for; all must be granted for the mail tools. */
export const GMAIL_SCOPE_NAMES = ["gmail.modify", "gmail.compose", "gmail.send"] as const;

export function accountScopes(a: Pick<Account, "scopes">): string[] {
  return a.scopes && a.scopes.length > 0 ? a.scopes : ["drive"];
}

export function gmailGranted(a: Pick<Account, "scopes">): boolean {
  const have = accountScopes(a);
  return GMAIL_SCOPE_NAMES.every((s) => have.includes(s));
}

/** Microsoft Graph scopes the Outlook mail tools need (stored by name on the account). */
export const MS_MAIL_SCOPE_NAMES = ["Mail.ReadWrite", "Mail.Send"] as const;

/**
 * Whether the mail tools can work on this account: Gmail scopes on Google, Outlook mail scopes on Microsoft, always on
 * a Hostinger mailbox (mail is all it is), never on Dropbox.
 */
export function mailGranted(a: Pick<Account, "scopes" | "provider">): boolean {
  const p = accountProvider(a);
  if (p === "google") return gmailGranted(a);
  if (p === "microsoft") return MS_MAIL_SCOPE_NAMES.every((s) => (a.scopes ?? []).includes(s));
  if (p === "hostinger") return true;
  return false;
}

/** Google Calendar scope (events only, not calendar management), as a short name. */
export const CALENDAR_SCOPE_NAME = "calendar.events";
/** Microsoft Graph scope the Outlook calendar tools need. */
export const MS_CALENDAR_SCOPE_NAMES = ["Calendars.ReadWrite"] as const;

/** Whether the calendar_* tools can work on this account: calendar.events on Google, Calendars.ReadWrite on Microsoft. */
export function calendarGranted(a: Pick<Account, "scopes" | "provider">): boolean {
  const p = accountProvider(a);
  if (p === "google") return accountScopes(a).includes(CALENDAR_SCOPE_NAME);
  if (p === "microsoft") return MS_CALENDAR_SCOPE_NAMES.every((s) => (a.scopes ?? []).includes(s));
  return false;
}

/** Google contacts scopes (read only), as short names: saved contacts and "Other contacts" (people the account has e-mailed). */
export const CONTACTS_SCOPE_NAMES = ["contacts.readonly", "contacts.other.readonly"] as const;
/** Microsoft Graph scope the Outlook contacts tools need. */
export const MS_CONTACTS_SCOPE_NAMES = ["Contacts.Read"] as const;

/**
 * Whether the contacts_* tools can work on this account: either Google contacts scope (Google's granular consent lets
 * the owner untick one; only the granted sources are searched), Contacts.Read on Microsoft.
 */
export function contactsGranted(a: Pick<Account, "scopes" | "provider">): boolean {
  const p = accountProvider(a);
  if (p === "google") return CONTACTS_SCOPE_NAMES.some((s) => accountScopes(a).includes(s));
  if (p === "microsoft") return MS_CONTACTS_SCOPE_NAMES.every((s) => (a.scopes ?? []).includes(s));
  return false;
}

/** Gmail basic settings (filters, vacation responder), as a short name; optional, asked for when the owner grants Mail settings. */
export const MAIL_SETTINGS_SCOPE_NAME = "gmail.settings.basic";
/** Microsoft Graph scope for mailbox settings (automatic replies, Outlook categories). */
export const MS_MAIL_SETTINGS_SCOPE_NAMES = ["MailboxSettings.ReadWrite"] as const;

/** Whether the mail settings tools (filters, auto-replies, Outlook categories) can work on this account. */
export function mailSettingsGranted(a: Pick<Account, "scopes" | "provider">): boolean {
  const p = accountProvider(a);
  if (p === "google") return accountScopes(a).includes(MAIL_SETTINGS_SCOPE_NAME);
  if (p === "microsoft") return MS_MAIL_SETTINGS_SCOPE_NAMES.every((s) => (a.scopes ?? []).includes(s));
  return false;
}

const ACCOUNTS_PATH = "accounts.enc";

// ---- raw text store ---------------------------------------------------------

export type StoreKind = "supabase" | "blob" | "memory";

export interface TextStore {
  kind: StoreKind;
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
  /** Every path under `prefix`, sorted. */
  listPaths(prefix: string): Promise<string[]>;
  /**
   * Create `path` only when it does not exist yet. Resolves true when this call created it, false when it existed.
   * Optional: without it, callers fall back to read-then-write (not atomic).
   */
  createIfAbsent?(path: string, text: string): Promise<boolean>;
  /**
   * One level below `prefix` (which ends in "/"): the sub-folders (each ending in "/") and the files directly in it,
   * both sorted. Optional: without it, callers derive the same from listPaths.
   */
  listTop?(prefix: string): Promise<{ folders: string[]; files: string[] }>;
  /**
   * Remove one bookkeeping blob (never a user's file: the store only holds Crossdrive's own records). Optional:
   * callers that need it fall back to writing a tombstone.
   */
  remove?(path: string): Promise<void>;
}

/** listTop for any store: the native one when present, else derived from a full listPaths. */
export async function listTopOf(store: TextStore, prefix: string): Promise<{ folders: string[]; files: string[] }> {
  if (store.listTop) return store.listTop(prefix);
  const folders = new Set<string>();
  const files: string[] = [];
  for (const p of await store.listPaths(prefix)) {
    const rest = p.slice(prefix.length);
    const i = rest.indexOf("/");
    if (i >= 0) folders.add(prefix + rest.slice(0, i + 1));
    else files.push(p);
  }
  return { folders: [...folders].sort(), files: files.sort() };
}

class MemoryStore implements TextStore {
  kind = "memory" as const;
  private readonly data = new Map<string, string>();
  async read(path: string) {
    return this.data.get(path) ?? null;
  }
  async write(path: string, text: string) {
    this.data.set(path, text);
  }
  async listPaths(prefix: string) {
    return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async remove(path: string) {
    this.data.delete(path);
  }
  async createIfAbsent(path: string, text: string) {
    if (this.data.has(path)) return false;
    this.data.set(path, text);
    return true;
  }
}

/** Vercel Blob refuses `allowOverwrite: false` on an existing pathname with an "already exists" error. */
function isAlreadyExists(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return e.name === "BlobPreconditionFailedError" || /already exists/i.test(e.message);
}

class BlobStore implements TextStore {
  kind = "blob" as const;
  async read(path: string) {
    const r = await get(path, { access: "private", useCache: false });
    if (!r || r.statusCode !== 200) return null;
    return new Response(r.stream).text();
  }
  async write(path: string, text: string) {
    await put(path, text, {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/octet-stream",
    });
  }
  async listPaths(prefix: string) {
    const out: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await list({ prefix, limit: 1000, cursor });
      out.push(...r.blobs.map((b) => b.pathname));
      cursor = r.hasMore ? r.cursor : undefined;
    } while (cursor);
    return out.sort();
  }
  async createIfAbsent(path: string, text: string) {
    try {
      await put(path, text, {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: "application/octet-stream",
      });
      return true;
    } catch (e) {
      if (isAlreadyExists(e)) return false;
      throw e;
    }
  }
  async remove(path: string) {
    await del(path);
  }
  async listTop(prefix: string) {
    const folders: string[] = [];
    const files: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await list({ prefix, limit: 1000, cursor, mode: "folded" });
      folders.push(...r.folders.map((f) => (f.endsWith("/") ? f : `${f}/`)));
      files.push(...r.blobs.map((b) => b.pathname));
      cursor = r.hasMore ? r.cursor : undefined;
    } while (cursor);
    return { folders: folders.sort(), files: files.sort() };
  }
}

let storeSingleton: TextStore | undefined;

export function getStore(): TextStore {
  if (!storeSingleton) {
    const sb = supabaseConfig();
    storeSingleton = sb ? new SupabaseStore(sb) : process.env.BLOB_READ_WRITE_TOKEN ? new BlobStore() : new MemoryStore();
  }
  return storeSingleton;
}

/** Test seam. */
export function setStore(s: TextStore | undefined) {
  storeSingleton = s;
  accountsCache = undefined;
}

// ---- accounts ---------------------------------------------------------------

let accountsCache: { at: number; accounts: Account[] } | undefined;
/**
 * Per-instance cache of the account list for read paths (listing, status). Serverless instances do not share memory,
 * so a change made on /connect reaches other instances only when this expires; keep it short. Access gates (mode,
 * mail mode, disconnect) never use it: they read the record fresh (getAccount(label, { fresh: true })).
 */
export const ACCOUNTS_TTL_MS = 5_000;

export async function loadAccounts(force = false): Promise<Account[]> {
  if (!force && accountsCache && Date.now() - accountsCache.at < ACCOUNTS_TTL_MS) return accountsCache.accounts;
  const raw = await getStore().read(ACCOUNTS_PATH);
  // Records written before 0.4.0 carry no scopes: they were granted Drive only.
  const accounts = (raw ? decryptJson<Account[]>(raw, encKey()) : []).map((a) => ({ ...a, scopes: accountScopes(a) }));
  accountsCache = { at: Date.now(), accounts };
  return accounts;
}

export async function saveAccounts(accounts: Account[]): Promise<void> {
  await getStore().write(ACCOUNTS_PATH, encryptJson(accounts, encKey()));
  accountsCache = { at: Date.now(), accounts };
}

export async function upsertAccount(account: Account): Promise<Account[]> {
  if (!isValidLabel(account.label)) throw new Error(`Invalid label "${account.label}": must match ${LABEL_RE}`);
  const accounts = (await loadAccounts(true)).filter((a) => a.label !== account.label);
  accounts.push(account);
  accounts.sort((a, b) => a.label.localeCompare(b.label));
  await saveAccounts(accounts);
  return accounts;
}

export async function removeAccount(label: string): Promise<Account[]> {
  const accounts = (await loadAccounts(true)).filter((a) => a.label !== label);
  await saveAccounts(accounts);
  accessTokens.delete(label);
  return accounts;
}

/** The stored account for `label`. `fresh: true` bypasses the per-instance cache (one store read); access gates use it. */
export async function getAccount(label: string, opts: { fresh?: boolean } = {}): Promise<Account> {
  const accounts = await loadAccounts(opts.fresh === true);
  const a = accounts.find((x) => x.label === label);
  if (!a) {
    const have = accounts.map((x) => x.label).join(", ") || "none";
    throw new Error(`No connected account labelled "${label}" (connected: ${have}). Visit /connect to add it.`);
  }
  return a;
}

/** Same as getAccount; the name reads better at tool boundaries. Throws naming the connected labels. */
export async function assertKnownLabel(label: string): Promise<Account> {
  if (!isValidLabel(label)) throw new Error(`Invalid label "${label}": use lower-case letters, digits or hyphens, starting with a letter (max 24).`);
  return getAccount(label);
}

/**
 * Replace a label's refresh token after the provider rotated it, compare-and-set style: the fresh record must still
 * hold `expected` (the token that was just used). If it holds something else, another instance or a reconnect stored a
 * newer token, which is kept. Resolves true when `next` was written. Only the token changes, never mode or mail.
 */
export async function replaceRefreshToken(label: string, expected: string, next: string): Promise<boolean> {
  const accounts = await loadAccounts(true);
  const i = accounts.findIndex((a) => a.label === label);
  const cur = accounts[i];
  if (!cur) throw new Error(`No connected account labelled "${label}"`);
  if (cur.refresh_token === next) return true;
  if (cur.refresh_token !== expected) return false;
  accounts[i] = { ...cur, refresh_token: next };
  await saveAccounts(accounts);
  return true;
}

/**
 * Replace a no-refresh-token OAuth service's stored access token and its timing config after the service renewed it,
 * compare-and-set: only when the stored token is still `expected`. Mode, mail and group are untouched.
 */
export async function replaceServiceAccessToken(label: string, expected: string, next: { accessToken: string; config: Record<string, string> }): Promise<boolean> {
  const accounts = await loadAccounts(true);
  const i = accounts.findIndex((a) => a.label === label);
  const cur = accounts[i];
  if (!cur) throw new Error(`No connected account labelled "${label}"`);
  if ((cur.secrets?.accessToken ?? "") !== expected) return false;
  accounts[i] = { ...cur, secrets: { ...cur.secrets, accessToken: next.accessToken }, service: { ...cur.service, config: { ...cur.service?.config, ...next.config } } } as Account;
  await saveAccounts(accounts);
  return true;
}

/** Change mode / mail of a stored account. Throws for an unknown label. */
export async function updateAccount(label: string, patch: Partial<Pick<Account, "mode" | "mail" | "group" | "mailFromName" | "mailSignature" | "options">>): Promise<Account> {
  const accounts = await loadAccounts(true);
  const i = accounts.findIndex((a) => a.label === label);
  const cur = accounts[i];
  if (!cur) throw new Error(`No connected account labelled "${label}"`);
  const next: Account = { ...cur, ...patch };
  for (const k of ["group", "mailFromName", "mailSignature", "options"] as const) if (k in patch && patch[k] === undefined) delete next[k];
  accounts[i] = next;
  await saveAccounts(accounts);
  return next;
}

// ---- Google access tokens (memory only) ------------------------------------

const accessTokens = new Map<string, { token: string; exp: number }>();
let tokenFetch: typeof fetch | undefined;

/** Test seam: the fetch used to refresh Google access tokens. */
export function setTokenFetch(f: typeof fetch | undefined) {
  tokenFetch = f;
  accessTokens.clear();
}

/** Always asks Google for a fresh access token (proves the refresh token still works) and caches it. */
export async function refreshAccessTokenFor(account: Account): Promise<{ token: string; expiresInSec: number }> {
  assertGoogleToken(account);
  const t = await refreshAccessToken(account.refresh_token, tokenFetch ?? fetch);
  accessTokens.set(account.label, { token: t.access_token, exp: Date.now() + t.expires_in * 1000 });
  return { token: t.access_token, expiresInSec: t.expires_in };
}

/** Google access tokens only; OneDrive / Dropbox tokens come from providers/tokens.ts, Supabase ones from providers/supabase-auth.ts. */
function assertGoogleToken(account: Account): void {
  const p = accountProvider(account);
  if (p === "supabase") throw new Error(`"${account.label}" is a Supabase account; Google-only tools cannot use it. Use the supabase_* tools for it.`);
  if (p === "hostinger") throw new Error(`"${account.label}" is a Hostinger mailbox; Google-only tools cannot use it. Use the mail_* tools for it.`);
  if (p === "microsoft" || p === "dropbox") {
    throw new Error(`"${account.label}" is a ${p === "microsoft" ? "OneDrive" : "Dropbox"} account; Google-only tools cannot use it. Use the cloud_* tools or transfer for it.`);
  }
  if (p !== "google") throw new Error(`"${account.label}" is a ${p} account; Google-only tools cannot use it. Use the ${p}_* tools for it.`);
}

export async function accessTokenFor(account: Account): Promise<string> {
  assertGoogleToken(account);
  const cached = accessTokens.get(account.label);
  if (cached && cached.exp - 60_000 > Date.now()) return cached.token;
  return (await refreshAccessTokenFor(account)).token;
}
