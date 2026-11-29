/**
 * Pure helpers for scripts/blob-to-supabase.mjs: arguments, Vercel Blob and Supabase request URLs and headers, and
 * the copy plan. No I/O here so they can be unit-tested (scripts/lib/migrate.test.mjs).
 */
import { envValue } from "./bulk.mjs";

export const USAGE = `Usage: node scripts/blob-to-supabase.mjs [--dry-run] [--prefix audit/]
Env: BLOB_READ_WRITE_TOKEN (the Vercel Blob store to copy from), CROSSDRIVE_SUPABASE_URL and
CROSSDRIVE_SUPABASE_SERVICE_KEY (the Supabase project to copy into; legacy VAULT_ names accepted).
Copies every blob into the crossdrive_store table. Paths that already exist in Supabase are skipped, never
overwritten. Nothing is deleted anywhere.`;

export const BLOB_API = "https://vercel.com/api/blob";
/** The API version @vercel/blob 2.8 sends. */
export const BLOB_API_VERSION = "13";
export const TABLE = "crossdrive_store";
export const PAGE = 1000;

/** Parse `process.argv.slice(2)`. Throws with the usage text on bad input. */
export function parseArgs(argv) {
  const out = { dryRun: false, prefix: "", help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--prefix") {
      const v = argv[++i];
      if (v === undefined) throw new Error(`--prefix needs a value\n${USAGE}`);
      out.prefix = v;
    } else throw new Error(`Unknown argument ${a}\n${USAGE}`);
  }
  return out;
}

/** Everything the script needs from the environment, or an error naming the missing variables (never values). */
export function readConfig(env = process.env) {
  const blobToken = env.BLOB_READ_WRITE_TOKEN || "";
  const url = (envValue("SUPABASE_URL", env) || "").trim().replace(/\/+$/, "");
  const key = (envValue("SUPABASE_SERVICE_KEY", env) || "").trim();
  const missing = [
    ...(blobToken ? [] : ["BLOB_READ_WRITE_TOKEN"]),
    ...(url ? [] : ["CROSSDRIVE_SUPABASE_URL"]),
    ...(key ? [] : ["CROSSDRIVE_SUPABASE_SERVICE_KEY"]),
  ];
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(", ")}\n${USAGE}`);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("CROSSDRIVE_SUPABASE_URL is not a valid URL; use https://<project-ref>.supabase.co");
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !local) throw new Error("CROSSDRIVE_SUPABASE_URL must use https");
  const storeId = blobStoreId(blobToken);
  if (!storeId) throw new Error("BLOB_READ_WRITE_TOKEN does not look like a Vercel Blob read-write token");
  return { blobToken, storeId, supabaseUrl: url, supabaseKey: key };
}

/** The store id inside a `vercel_blob_rw_<storeId>_<secret>` token (how @vercel/blob reads it). */
export function blobStoreId(token) {
  const [, , , storeId = ""] = String(token).split("_");
  return storeId;
}

export function blobHeaders(cfg) {
  return { authorization: `Bearer ${cfg.blobToken}`, "x-api-version": BLOB_API_VERSION, "x-vercel-blob-store-id": cfg.storeId };
}

export function blobListUrl({ prefix = "", cursor } = {}) {
  const q = new URLSearchParams({ limit: String(PAGE) });
  if (prefix) q.set("prefix", prefix);
  if (cursor) q.set("cursor", cursor);
  return `${BLOB_API}?${q}`;
}

/** Only Vercel Blob hosts get the token: the download URL comes from a listing, so check it before sending it. */
export function isBlobDownloadUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname.endsWith(".blob.vercel-storage.com");
  } catch {
    return false;
  }
}

export function supabaseHeaders(cfg, extra = {}) {
  return { apikey: cfg.supabaseKey, Authorization: `Bearer ${cfg.supabaseKey}`, Accept: "application/json", ...extra };
}

/** One page of existing paths, keyset-paged after `after` (exclusive). */
export function supabaseListUrl(cfg, after) {
  const filter = after === undefined ? "" : `&path=gt.${encodeURIComponent(after)}`;
  return `${cfg.supabaseUrl}/rest/v1/${TABLE}?select=path${filter}&order=path.asc&limit=${PAGE}`;
}

/** Insert one row; an existing path is left untouched (ON CONFLICT DO NOTHING). */
export function supabaseInsert(cfg, path, body) {
  return {
    url: `${cfg.supabaseUrl}/rest/v1/${TABLE}?select=path`,
    init: {
      method: "POST",
      headers: supabaseHeaders(cfg, { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=representation" }),
      body: JSON.stringify({ path, body }),
    },
  };
}

/** Which blob paths to copy: those not in Supabase yet, sorted. */
export function planCopy(blobPaths, existing) {
  const have = existing instanceof Set ? existing : new Set(existing);
  const copy = [];
  const skip = [];
  for (const p of [...new Set(blobPaths)].sort()) (have.has(p) ? skip : copy).push(p);
  return { copy, skip };
}

/** Error text for a failed response: service and status only, plus the API's own message without secrets. */
export function httpError(service, what, status, message, secrets = []) {
  let m = typeof message === "string" ? message.slice(0, 200) : "";
  for (const s of secrets) if (s) m = m.split(s).join("[redacted]");
  return `${service}: ${what} failed with HTTP ${status}${m ? `: ${m}` : ""}`;
}

export function summarize({ copied, skipped, failed, dryRun }) {
  const verb = dryRun ? "would copy" : "copied";
  return `${verb} ${copied}, skipped ${skipped} (already in Supabase), failed ${failed}`;
}
