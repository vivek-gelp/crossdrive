/**
 * Media for kit write tools: an https URL (passed through to the service, never fetched by Crossdrive) or a file on
 * a connected Google Drive, `{ account: "<google label>", fileId }`.
 *
 * A Drive file is touched in two places only:
 * - plan() (dry runs, queueing, approval, before every run): `ctx.media.describe()` checks it with read-only Drive
 *   calls (exists, not trashed, a binary file of an allowed type, within the size cap, downloadable) and words it for
 *   the approval card. Nothing is copied.
 * - run() (a direct write, an approved item, a dispatcher tick): `ctx.media.publicUrl()` streams the file from Drive
 *   into a public bucket of the Supabase project the store uses, under a random 128-bit name keeping the extension,
 *   and hands the service that link; or `ctx.media.open()` streams it for a service that takes the bytes itself
 *   (LinkedIn uploads them straight to its own upload host). A run that fails removes what it staged.
 *
 * Staged objects are Crossdrive's own bookkeeping copies, removed after a TTL (default 24 hours: Instagram and others
 * fetch asynchronously) by the dispatcher tick and when /outbox is opened. The audit entry records the file id and
 * size only. Only Supabase Storage (CROSSDRIVE_SUPABASE_URL + service key, the store's project) is ever written, and
 * only Google Drive (the existing Drive client) is ever read: never an arbitrary URL.
 */
import { randomBytes } from "node:crypto";
import { env } from "../config";
import { ctxFor } from "../ctx";
import { currentProviderFetch } from "../providers/env";
import { getStore } from "../store";
import { SUPABASE_STORE_GUIDE } from "../storage-info";
import { supabaseConfig, type SupabaseConfig } from "../store-supabase";
import { MEDIA_TYPES, type DriveRef, type MediaKind, type MediaKit } from "./args";

export { mediaArg, isDriveRef, MEDIA_TYPES, type DriveRef, type MediaFile, type MediaInfo, type MediaKind, type MediaKit, type MediaRef } from "./args";

export const MEDIA_BUCKET = "crossdrive-media";
export const DEFAULT_MEDIA_MAX_MB = 50;
export const DEFAULT_MEDIA_TTL_HOURS = 24;

export function mediaMaxBytes(src: Record<string, string | undefined> = process.env): number {
  const n = Number(env("MEDIA_MAX_MB", src));
  return Math.round((Number.isFinite(n) && n > 0 ? Math.min(n, 500) : DEFAULT_MEDIA_MAX_MB) * 1_000_000);
}

export function mediaTtlMs(src: Record<string, string | undefined> = process.env): number {
  const n = Number(env("MEDIA_TTL_HOURS", src));
  return Math.round((Number.isFinite(n) && n >= 1 ? Math.min(n, 168) : DEFAULT_MEDIA_TTL_HOURS) * 3_600_000);
}

/** Plain words for a size. */
export function sizeWords(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 100) / 10} KB`;
  return `${Math.round(bytes / 100_000) / 10} MB`;
}

/** Why Drive media cannot be used here, or null. Staging needs the Supabase project of the store. */
export function driveMediaProblem(): string | null {
  if (getStore().kind === "blob" || !supabaseConfig()) {
    return `Files from Google Drive can be used as media only when the store is Supabase (Crossdrive stages them in that project's Storage for the platform to fetch). Give an https URL instead, or move the store to Supabase (${SUPABASE_STORE_GUIDE}).`;
  }
  return null;
}

interface Checked {
  account: string;
  fileId: string;
  name: string;
  mimeType: string;
  kind: MediaKind;
  ext: string;
  size: number;
}

async function checkDriveFile(ref: DriveRef, kinds: readonly MediaKind[]): Promise<Checked & { drive: Awaited<ReturnType<typeof ctxFor>>["drive"] }> {
  const ctx = await ctxFor(ref.account).catch((e: unknown) => {
    throw new Error(`Media: ${e instanceof Error ? e.message : String(e)} (the "account" of a Drive file must be a connected Google label).`);
  });
  const f = await ctx.drive.getFile(ref.fileId).catch((e: unknown) => {
    throw new Error(`Media: Drive file ${ref.fileId} on ${ref.account} could not be read (${e instanceof Error ? e.message : String(e)}). Nothing was done.`);
  });
  const where = `${ref.account} Drive file "${f.name}"`;
  if (f.trashed) throw new Error(`Media: ${where} is in the trash. Nothing was done.`);
  if (f.mimeType === "application/vnd.google-apps.folder") throw new Error(`Media: ${where} is a folder, not a file. Nothing was done.`);
  if (f.mimeType.startsWith("application/vnd.google-apps.")) throw new Error(`Media: ${where} is a Google ${f.mimeType.split(".").pop()} file; export it to PDF or an image in Drive first. Nothing was done.`);
  const kind = kinds.find((k) => MEDIA_TYPES[k][f.mimeType] !== undefined);
  if (!kind) throw new Error(`Media: ${where} is ${f.mimeType}; this needs ${kinds.map((k) => Object.keys(MEDIA_TYPES[k]).join(", ")).join(", ")}. Nothing was done.`);
  if (f.capabilities?.canDownload === false) throw new Error(`Media: ${where} cannot be downloaded by ${ref.account} (the owner blocked downloads). Nothing was done.`);
  const size = Number(f.size ?? NaN);
  if (!Number.isFinite(size) || size <= 0) throw new Error(`Media: ${where} reports no size. Nothing was done.`);
  const max = mediaMaxBytes();
  if (size > max) throw new Error(`Media: ${where} is ${sizeWords(size)}; the limit is ${sizeWords(max)} (CROSSDRIVE_MEDIA_MAX_MB). Nothing was done.`);
  return { drive: ctx.drive, account: ref.account, fileId: ref.fileId, name: f.name, mimeType: f.mimeType, kind, ext: MEDIA_TYPES[kind][f.mimeType]!, size };
}

/** A stream that errors once more than `max` bytes went through (a file that grew after the check). */
function capped(body: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        seen += chunk.byteLength;
        if (seen > max) ctl.error(new Error(`Media: the file is larger than the ${sizeWords(max)} limit; the copy was stopped.`));
        else ctl.enqueue(chunk);
      },
    }),
  );
}

// ---- Supabase Storage (the store's project) -------------------------------------------

function storageHeaders(cfg: SupabaseConfig, extra: Record<string, string> = {}): Record<string, string> {
  return { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, ...extra };
}

const redactKey = (cfg: SupabaseConfig, s: string) => (cfg.key ? s.split(cfg.key).join("[redacted]") : s);

async function storageCall(cfg: SupabaseConfig, path: string, init: RequestInit & { duplex?: "half" }, what: string): Promise<Response> {
  let res: Response;
  try {
    res = await currentProviderFetch()(`${cfg.url}/storage/v1${path}`, { ...init, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(120_000) } as RequestInit);
  } catch (e) {
    throw new Error(redactKey(cfg, `Supabase Storage: ${what} failed (${e instanceof Error ? e.message : String(e)})`));
  }
  return res;
}

async function storageError(cfg: SupabaseConfig, res: Response, what: string): Promise<Error> {
  const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
  return new Error(redactKey(cfg, `Supabase Storage: ${what} failed (${res.status}${text ? `: ${text}` : ""})`));
}

let bucketReady: string | undefined;

/** Test seam. */
export function resetMediaState(): void {
  bucketReady = undefined;
}

async function ensureBucket(cfg: SupabaseConfig): Promise<void> {
  if (bucketReady === cfg.url) return;
  const allowed = Object.values(MEDIA_TYPES).flatMap((m) => Object.keys(m));
  const res = await storageCall(
    cfg,
    "/bucket",
    { method: "POST", headers: storageHeaders(cfg, { "Content-Type": "application/json" }), body: JSON.stringify({ id: MEDIA_BUCKET, name: MEDIA_BUCKET, public: true, file_size_limit: mediaMaxBytes(), allowed_mime_types: allowed }) },
    "creating the media bucket",
  );
  const text = await res.text().catch(() => "");
  // Already there (409, or 400 with "already exists" from older Storage versions) is fine.
  if (!res.ok && !(res.status === 409 || /already exists|Duplicate/i.test(text))) throw new Error(redactKey(cfg, `Supabase Storage: creating the media bucket failed (${res.status}: ${text.slice(0, 200)})`));
  bucketReady = cfg.url;
}

/** `20261130T101500-<32 hex>.jpg`: the time prefix lets the cleanup skip a listing call per object. */
export function stagedName(ext: string, now = new Date()): string {
  return `${now.toISOString().slice(0, 19).replace(/[-:]/g, "")}-${randomBytes(16).toString("hex")}.${ext}`;
}

const STAGED_RE = /^(\d{8}T\d{6})-[0-9a-f]{32}\.[a-z0-9]{2,5}$/;

function stagedAt(name: string): number | undefined {
  const m = STAGED_RE.exec(name)?.[1];
  if (!m) return undefined;
  return Date.parse(`${m.slice(0, 4)}-${m.slice(4, 6)}-${m.slice(6, 8)}T${m.slice(9, 11)}:${m.slice(11, 13)}:${m.slice(13, 15)}Z`);
}

export function publicMediaUrl(cfg: SupabaseConfig, name: string): string {
  return `${cfg.url}/storage/v1/object/public/${MEDIA_BUCKET}/${name}`;
}

async function stageFile(file: Checked, body: ReadableStream<Uint8Array>): Promise<{ name: string; url: string }> {
  const cfg = supabaseConfig();
  if (!cfg) throw new Error(driveMediaProblem() ?? "Supabase is not configured.");
  await ensureBucket(cfg);
  const name = stagedName(file.ext);
  const res = await storageCall(
    cfg,
    `/object/${MEDIA_BUCKET}/${name}`,
    { method: "POST", headers: storageHeaders(cfg, { "Content-Type": file.mimeType, "Content-Length": String(file.size), "x-upsert": "false", "cache-control": "300" }), body: capped(body, mediaMaxBytes()), duplex: "half" },
    "uploading the media copy",
  );
  if (!res.ok) throw await storageError(cfg, res, "uploading the media copy");
  return { name, url: publicMediaUrl(cfg, name) };
}

async function removeStaged(cfg: SupabaseConfig, names: string[]): Promise<void> {
  for (let i = 0; i < names.length; i += 1000) {
    const res = await storageCall(cfg, `/object/${MEDIA_BUCKET}`, { method: "DELETE", headers: storageHeaders(cfg, { "Content-Type": "application/json" }), body: JSON.stringify({ prefixes: names.slice(i, i + 1000) }) }, "removing staged media");
    if (!res.ok) throw await storageError(cfg, res, "removing staged media");
  }
}

/**
 * Remove staged copies older than the TTL. Best effort, bounded (one listing of up to 1000, oldest first). Does
 * nothing without a Supabase configuration. Never touches names that are not Crossdrive's staging names.
 */
export async function cleanupStagedMedia(now = new Date()): Promise<{ removed: number }> {
  const cfg = supabaseConfig();
  if (!cfg || getStore().kind === "blob") return { removed: 0 };
  const res = await storageCall(cfg, `/object/list/${MEDIA_BUCKET}`, { method: "POST", headers: storageHeaders(cfg, { "Content-Type": "application/json" }), body: JSON.stringify({ prefix: "", limit: 1000, offset: 0, sortBy: { column: "name", order: "asc" } }) }, "listing staged media");
  if (res.status === 400 || res.status === 404) return { removed: 0 }; // no bucket yet
  if (!res.ok) throw await storageError(cfg, res, "listing staged media");
  const rows = (await res.json().catch(() => [])) as { name?: string }[];
  const cutoff = now.getTime() - mediaTtlMs();
  const old = rows.map((r) => r.name ?? "").filter((n) => {
    const t = stagedAt(n);
    return t !== undefined && t <= cutoff;
  });
  if (old.length) await removeStaged(cfg, old);
  return { removed: old.length };
}

// ---- the per-call kit ---------------------------------------------------------------------

export interface MediaUse {
  account: string;
  fileId: string;
  size: number;
  staged?: boolean;
}

export interface CallMedia extends MediaKit {
  /** Drive files used by this call, for the audit entry. */
  readonly used: MediaUse[];
  /** Remove what this call staged (a run that failed). */
  discard(): Promise<void>;
}

/** The media kit of one write call. In "plan" only describe() works. */
export function mediaForCall(phase: "plan" | "run", serviceName: string): CallMedia {
  const used: MediaUse[] = [];
  const staged: string[] = [];
  const onlyRun = (what: string) => {
    if (phase !== "run") throw new Error(`Media: ${what} happens only when the item is actually sent, never while checking it.`);
  };
  const check = async (ref: DriveRef, kinds: readonly MediaKind[]) => {
    const problem = driveMediaProblem();
    if (problem) throw new Error(problem);
    return checkDriveFile(ref, kinds);
  };
  return {
    used,
    async describe(ref, kinds, opts = {}) {
      if (typeof ref === "string") return { source: "url", url: ref, text: `${kinds.length === 1 ? kinds[0] : "media"} at ${new URL(ref).hostname}` };
      const f = await (opts.delivery === "direct" ? checkDriveFile(ref, kinds) : check(ref, kinds));
      const how = opts.delivery === "direct" ? `uploaded straight to ${opts.service ?? serviceName} when sent` : `will be public at a random link for ${Math.round(mediaTtlMs() / 3_600_000)} hours from when it is sent`;
      return { source: "drive", account: f.account, fileId: f.fileId, name: f.name, mimeType: f.mimeType, kind: f.kind, size: f.size, text: `${f.kind === "pdf" ? "PDF" : f.kind} from ${f.account} Drive: ${f.name}, ${sizeWords(f.size)}; ${how}` };
    },
    async publicUrl(ref, kinds) {
      if (typeof ref === "string") return ref;
      onlyRun("Making a Drive file public");
      const f = await check(ref, kinds);
      const { body } = await f.drive.downloadStream(f.fileId);
      const s = await stageFile(f, body);
      staged.push(s.name);
      used.push({ account: f.account, fileId: f.fileId, size: f.size, staged: true });
      return s.url;
    },
    async open(ref, kinds) {
      onlyRun("Reading a Drive file for upload");
      const f = await checkDriveFile(ref, kinds);
      const { body } = await f.drive.downloadStream(f.fileId);
      used.push({ account: f.account, fileId: f.fileId, size: f.size });
      return { body: capped(body, mediaMaxBytes()), size: f.size, mimeType: f.mimeType, name: f.name, account: f.account, fileId: f.fileId };
    },
    async discard() {
      const cfg = supabaseConfig();
      if (!cfg || !staged.length) return;
      await removeStaged(cfg, staged.splice(0)).catch(() => undefined);
    },
  };
}
