/**
 * Guards with no adapter imports, so shared modules (ctx.ts, mail.ts,
 * tools.ts) can import them without an import cycle through the Google
 * adapter (which itself imports ctx.ts).
 */
import { serviceName } from "../services/index";
import { accountMode, accountProvider, getAccount, isCoreProvider, type Account, type CoreProvider } from "../store";

const CORE_NAMES: Record<CoreProvider, string> = { google: "Google Drive", microsoft: "OneDrive", dropbox: "Dropbox", supabase: "Supabase", hostinger: "Hostinger Mail" };

/** Display name per provider: the core four, then every service of the kit by its registry name. */
export const PROVIDER_NAMES: Record<string, string> = new Proxy(CORE_NAMES as Record<string, string>, {
  get: (t, p) => (typeof p === "string" ? (t[p] ?? serviceName(p)) : undefined),
});

/** Kit services (GitHub, Slack, ...): refused by the Drive, mail, cloud_* and supabase_* tools with a pointer to their own tools. */
function assertNotService(account: { label: string; provider?: Account["provider"] }, tools: string): void {
  const p = accountProvider(account);
  if (isCoreProvider(p)) return;
  throw new Error(`"${account.label}" is a ${serviceName(p)} account; ${tools}. Use the ${p}_* tools for ${serviceName(p)} accounts.`);
}

const SUPABASE_POINTER = "Use the supabase_* tools (supabase_projects, supabase_query, ...) for Supabase accounts.";
const HOSTINGER_POINTER = "A Hostinger label is a mailbox, not a file store: use the mail_* tools (mail_search, mail_read, mail_draft, ...) for it.";

/**
 * Guard for the Google-only tools (find, list, read, put, copy, share, mail_*,
 * ...): a OneDrive or Dropbox label gets a pointer to the generic tools
 * instead of a confusing Drive API error.
 */
export function assertGoogleAccount(account: { label: string; provider?: Account["provider"] }): void {
  const p = accountProvider(account);
  if (p === "google") return;
  assertNotService(account, "this tool works on Google accounts only");
  if (p === "supabase") throw new Error(`"${account.label}" is a Supabase account; this tool works on Google accounts only. ${SUPABASE_POINTER}`);
  if (p === "hostinger") throw new Error(`"${account.label}" is a Hostinger Mail account; this tool works on Google accounts only. ${HOSTINGER_POINTER}`);
  throw new Error(
    `"${account.label}" is a ${PROVIDER_NAMES[p]} account; this tool works on Google accounts only. ` +
      `Use cloud_list / cloud_find / cloud_read / cloud_mkdir / cloud_move / cloud_rename / cloud_trash, or transfer, for ${PROVIDER_NAMES[p]} accounts.`,
  );
}

/** Guard for the cloud_* tools and transfer: they work on file stores (Google Drive, OneDrive, Dropbox), never on a Supabase or Hostinger Mail label. */
export function assertStorageAccount(account: { label: string; provider?: Account["provider"] }): void {
  assertNotService(account, "the cloud_* tools and transfer work on Google Drive, OneDrive and Dropbox accounts");
  if (accountProvider(account) === "hostinger") {
    throw new Error(`"${account.label}" is a Hostinger Mail account; the cloud_* tools and transfer work on Google Drive, OneDrive and Dropbox accounts. ${HOSTINGER_POINTER}`);
  }
  if (accountProvider(account) !== "supabase") return;
  throw new Error(`"${account.label}" is a Supabase account, not a file store; the cloud_* tools and transfer work on Google Drive, OneDrive and Dropbox accounts. ${SUPABASE_POINTER}`);
}

/** Guard for the supabase_* tools: every other label is refused. */
export function assertSupabaseAccount(account: { label: string; provider?: Account["provider"] }): void {
  const p = accountProvider(account);
  if (p === "supabase") return;
  assertNotService(account, "the supabase_* tools work on Supabase accounts only");
  throw new Error(`"${account.label}" is a ${PROVIDER_NAMES[p]} account; the supabase_* tools work on Supabase accounts only.`);
}

/**
 * Server-side enforcement of Account.mode for the cloud_* tools and transfer: "read" accounts accept no writes from
 * any tool. Like access.ts assertAccountWritable it reads the record fresh from the store (never the per-instance
 * cache) and gives the same message. Always `await` it.
 */
export async function assertWriteMode(account: { label: string }): Promise<void> {
  const fresh: Pick<Account, "mode"> = await getAccount(account.label, { fresh: true });
  if (accountMode(fresh) === "read") throw new Error(`account ${account.label} is read-only; change it on /connect`);
}

