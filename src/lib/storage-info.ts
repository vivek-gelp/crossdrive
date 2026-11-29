import { docsUrl } from "./brand";
import type { StoreKind } from "./store";

/**
 * Plain-language description of where Crossdrive keeps its records, for /setup, /connect and /health. The Blob
 * allowances are Vercel's published Hobby numbers, quoted with their date; they are not checked at runtime.
 */

export const BLOB_HOBBY_LIMITS = {
  storage: "1 GB",
  simpleOperations: 10_000,
  advancedOperations: 2_000,
  dataTransfer: "10 GB",
  asOf: "2026-09-23",
  source: "https://vercel.com/docs/vercel-blob/usage-and-pricing",
} as const;

export const SUPABASE_STORE_GUIDE = docsUrl("setup-supabase.md");

export const BLOB_NOTICE =
  "Data is kept in Vercel Blob. On Vercel's free Hobby plan Blob has a monthly operation limit; when it runs out the store is paused " +
  "until 30 days have passed. For regular use move to a free Supabase project (docs/setup-supabase.md).";

export const MEMORY_NOTICE = "Data is kept in memory only: connected accounts and the audit log are lost on every restart.";

export interface StorageInfo {
  kind: StoreKind;
  name: string;
  /** ok: nothing to do; info: works, with a limit worth knowing; warn: data is not kept. */
  tone: "ok" | "info" | "warn";
  /** One line on what this means for the owner. */
  consequence: string;
  guide?: string;
}

export function storageInfo(kind: StoreKind): StorageInfo {
  if (kind === "supabase") return { kind, name: "Supabase", tone: "ok", consequence: "Recommended for regular use. A daily check keeps the free project awake." };
  if (kind === "blob") {
    return {
      kind,
      name: "Vercel Blob",
      tone: "info",
      consequence: "Fine to start with. The free tier has a monthly limit; see setup for how to move to free Supabase.",
      guide: SUPABASE_STORE_GUIDE,
    };
  }
  return { kind, name: "Memory (temporary)", tone: "warn", consequence: "Data is lost on restart. Configure Supabase or Vercel Blob.", guide: SUPABASE_STORE_GUIDE };
}

/** Informational notices that never make /health fail: the Blob free-tier limit. */
export function storageNotices(kind: StoreKind): string[] {
  return kind === "blob" ? [BLOB_NOTICE] : [];
}

/**
 * What a Crossdrive call costs in store operations, counted from the code paths (see docs/setup-supabase.md for the
 * file references). On Blob a read is a simple operation (reads bypass the cache), a write or a listing is an
 * advanced one, a delete is free.
 */
export const STORE_COSTS: { what: string; reads: string; writes: string }[] = [
  { what: "Read tool on files (list, find, read, tree, ...)", reads: "0–1", writes: "0" },
  { what: "Mail read tool (mail_search, mail_read, ...)", reads: "1–2", writes: "0" },
  { what: "Write tool (mkdir, move, rename, trash, share, mail_draft, ...)", reads: "1–2", writes: "1 (the audit entry)" },
  { what: "Copy of one file between accounts", reads: "2–3", writes: "4 (grant record and three audit entries)" },
  { what: "audit tool (default 50 entries)", reads: "up to 50", writes: "2+ listings" },
  { what: "status tool", reads: "1+", writes: "2 listings" },
  { what: "Signing in an AI client (OAuth)", reads: "0–1", writes: "3 (single-use markers)" },
  { what: "Opening /connect, connecting an account", reads: "1", writes: "1–2 (the outbox count listing; the new account)" },
  { what: "Service write on an Ask me first account (queued for approval)", reads: "1", writes: "2 (a listing of the account's outbox and the encrypted item)" },
  { what: "Opening /outbox", reads: "1 per waiting item", writes: "1 listing (+1 audit entry per expired item removed)" },
  { what: "Approving one outbox item", reads: "2 (the item, the account) + what the tool reads", writes: "3 (listing, single-use marker, audit entry) + a free removal" },
  { what: "Rejecting one outbox item", reads: "0", writes: "3 (listing, single-use marker, audit entry) + a free removal" },
  { what: "outbox tool", reads: "1 per waiting item + up to 30 audit entries", writes: "2+ listings" },
  { what: "Scheduling a post (sendAt; Supabase store only)", reads: "1", writes: "2 (a listing of the account's outbox and the encrypted item; +1 audit entry on a Can act directly account)" },
  { what: "Approving a scheduled item for its time", reads: "2 (the item, the account) + what plan() reads", writes: "4 (listing, marker, the scheduled row, audit entry) + a free removal" },
  { what: "Dispatcher tick with nothing due (every 5 minutes: about 8,600 a month)", reads: "0", writes: "2 (one listing of outbox/, the heartbeat row)" },
  { what: "Dispatcher tick, per item sent", reads: "3 (row check, item, account) + what the tool reads", writes: "2 (marker, audit entry) + a free removal" },
  { what: "Staged media (a Drive file a platform fetches; Supabase Storage)", reads: "0", writes: "0 store operations; Storage: 1 upload, and the cleanup's listing and removal" },
];

export const MOVE_TO_SUPABASE: string[] = [
  "Create a project at supabase.com in a FREE organisation. A project in an organisation on a paid plan is billed.",
  "Open the project's SQL editor, paste supabase/schema.sql from the repository and run it.",
  "Copy the project URL and the secret key (it starts with sb_secret_; not the publishable key).",
  "In Vercel set CROSSDRIVE_SUPABASE_URL and CROSSDRIVE_SUPABASE_SERVICE_KEY for all environments, then redeploy.",
  "Reconnect your accounts on /connect, or copy the old data with scripts/blob-to-supabase.mjs once Blob is readable.",
];
