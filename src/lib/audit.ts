import { createHash, randomBytes } from "node:crypto";
import { getStore, listTopOf } from "./store";

/**
 * Append-only audit log. Since 1.0 every entry is its own blob,
 * `audit/YYYY-MM-DD/<id>.json`, so concurrent writes never race on a shared
 * read-modify-write file. Entries written before 1.0 live in per-day
 * `audit/YYYY-MM-DD.jsonl` files; the reader merges both. Every entry has a
 * stable `id` (`<compact timestamp>-<random>`); legacy lines without one get a
 * deterministic `legacy-<date>-<hash>` id.
 *
 * Reading: one folded listing of `audit/` names the days that have entries (per-entry folders and legacy files), so
 * the reader visits only those, newest first, and stops as soon as it has `limit` entries. It never walks empty days.
 */

export interface AuditEntry {
  /** Stable id: `20261110T120000123Z-ab12cd34` (new) or `legacy-2026-11-09-<hash>` (old jsonl lines). Always set on entries returned by this module. */
  id?: string;
  ts: string;
  tool: string;
  account: string;
  fileId?: string;
  name?: string;
  from?: string;
  to?: string;
  /** Owner of the affected item: email, or "me" for the connected account. */
  owner?: string;
  actor: string;
  /** Set on every op executed by one `batch` call. */
  batchId?: string;
  /** `copy`: the account label that received the copy (`account` is the source). */
  toAccount?: string;
  /** share / unshare / transfer_ownership: the e-mail whose access changed. */
  email?: string;
  /** share / transfer_ownership: the role granted. */
  role?: string;
  /** temp_grant / temp_grant_removed / temp_grant_remove_failed: the Drive permission id and when it expires on its own. */
  permissionId?: string;
  expiresAt?: string;
  /** mail_draft / mail_send / mail_reply / mail_forward / mail_draft_update / mail_draft_discard: every To/Cc/Bcc address and the subject. */
  recipients?: string[];
  subject?: string;
  /** mail_*: the From address when it is a send-as alias rather than the account's own. */
  sender?: string;
  /** mail_*: attachment file names. */
  attachments?: string[];
  messageId?: string;
  threadId?: string;
  draftId?: string;
  /** mail_label: label ids added / removed. */
  add?: string[];
  remove?: string[];
  /** copy of a folder: items handled by this slice, and whether the copy finished. */
  counts?: { copiedFiles: number; createdFolders: number; shortcuts: number; skipped: number; failed: number };
  done?: boolean;
  /** Free-text context, e.g. "temporary, for a folder copy". */
  note?: string;
  /** upload_begin / put sourceUrl / mail_attachment: byte size of the uploaded or announced file. */
  size?: number;
  /** put with sourceUrl: where the bytes came from. */
  sourceUrl?: string;
  /** supabase_*: the project ref, and for project creation the region. */
  project?: string;
  region?: string;
  /** supabase_execute_sql / supabase_apply_migration: a fingerprint of the statement, never its text. */
  sql?: { sha256: string; length: number; statements: number; keywords: string[] };
  /** Service kit (src/lib/services): the service id, what was acted on (`owner/repo#12`, a branch, a page id) and a one-line summary. Never bodies, content or credentials. */
  service?: string;
  target?: string;
  summary?: string;
  /**
   * Service kit approval queue (src/lib/services/outbox.ts): the outbox item's id, on the executed write (actor = the
   * admin who approved) and on outbox_reject / outbox_expired entries; requestedBy is the MCP actor that queued it.
   */
  approvalId?: string;
  requestedBy?: string;
  /** Scheduled sending (services/schedule.ts): the time the item was planned for (UTC), on the executed write. */
  scheduledFor?: string;
  /** Media from Google Drive used by a kit write (services/media.ts): file ids and sizes only; `staged` when it was made public for the service to fetch. */
  media?: { account: string; fileId: string; size: number; staged?: boolean }[];
  /** calendar_*: event id, calendar id, start, attendee count, notification choice and (respond) the response; the summary is `subject`. Never descriptions. */
  event?: { id: string; calendarId: string; start?: string; attendees: number; sendUpdates?: string; response?: string };
  /** undo: the id of the entry that was reversed, and its tool. */
  undoOf?: string;
  undoneTool?: string;
  /** Scheduled mail (mail-schedule.ts): the schedule row's id, on mail_schedule, the dispatched mail_send and mail_schedule_* entries. */
  scheduleId?: string;
  /** mail_merge: the id of the merge call, on its summary entry and on each message entry it wrote. */
  mergeId?: string;
  /**
   * A tool call that failed (failure-log.ts). Nothing was changed by it, so undo refuses it. Stored as
   * `audit/<day>/<id>.failed.json`. Carries the redacted, truncated error and only allow-listed argument metadata
   * (ids, paths, counts, the mail subject); never bodies, html, cell values, text or file content.
   */
  failed?: true;
  /** failed: "validation" (the arguments were rejected) or "error" (the call ran and failed). */
  errorKind?: "validation" | "error";
  error?: string;
  /** failed: the tool only reads (a failed read is logged too). */
  readOnly?: boolean;
  /** failed: allow-listed argument metadata. */
  args?: Record<string, unknown>;
  /** failed: entries dropped by the per-minute cap (on this server instance) since the previous failed entry was written. */
  droppedFailures?: number;
}

/** Which entries a read returns: failed calls included (default), left out, or alone. */
export type FailedFilter = "include" | "exclude" | "only";

const ID_RE = /^(\d{4})(\d{2})(\d{2})T\d{9}Z-[0-9a-f]{8}$/;
const LEGACY_ID_RE = /^legacy-(\d{4}-\d{2}-\d{2})-[0-9a-f]{16}$/;
/** How many days back readAudit looks when no date is given. */
export const AUDIT_LOOKBACK_DAYS = 60;

/** Legacy per-day file (read only since 1.0). */
export function auditPath(date = new Date()): string {
  return `audit/${date.toISOString().slice(0, 10)}.jsonl`;
}

function dayDir(day: string): string {
  return `audit/${day}/`;
}

let seq = 0;

/** Compact timestamp, then a per-process sequence (keeps ids written in the same millisecond in order), then randomness. */
export function newAuditId(at = new Date()): string {
  const compact = at.toISOString().replace(/[-:.]/g, ""); // 20261110T120000123Z
  seq = (seq + 1) % 0x10000;
  return `${compact}-${seq.toString(16).padStart(4, "0")}${randomBytes(2).toString("hex")}`;
}

/** The YYYY-MM-DD day an id was written on, or undefined for ids that are not ours. */
export function auditIdDay(id: string): string | undefined {
  const m = ID_RE.exec(id);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return LEGACY_ID_RE.exec(id)?.[1];
}

/** File suffix of failed-call entries, so a filtered read picks them by name without opening every entry. */
const FAILED_SUFFIX = ".failed.json";

function pathMatches(p: string, failed: FailedFilter): boolean {
  if (!p.endsWith(".json")) return false;
  if (failed === "include") return true;
  return p.endsWith(FAILED_SUFFIX) === (failed === "only");
}

/** An entry as stored and returned: always with an id. */
export type StoredAuditEntry = AuditEntry & { id: string };

export async function appendAudit(entry: Omit<AuditEntry, "ts" | "id">): Promise<StoredAuditEntry> {
  const now = new Date();
  const full: StoredAuditEntry = { id: newAuditId(now), ts: now.toISOString(), ...entry };
  await getStore().write(`${dayDir(now.toISOString().slice(0, 10))}${full.id}${entry.failed ? FAILED_SUFFIX : ".json"}`, JSON.stringify(full));
  return full;
}

function legacyId(day: string, line: string): string {
  return `legacy-${day}-${createHash("sha256").update(line).digest("hex").slice(0, 16)}`;
}

function parseLegacy(day: string, text: string): StoredAuditEntry[] {
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const e = JSON.parse(line) as AuditEntry;
        return [{ ...e, id: e.id ?? legacyId(day, line) }];
      } catch {
        return [];
      }
    });
}

/** Parallel reads per wave when loading entries. */
const READ_CONCURRENCY = 32;

async function readMany(paths: string[]): Promise<StoredAuditEntry[]> {
  const store = getStore();
  const out: StoredAuditEntry[] = [];
  for (let i = 0; i < paths.length; i += READ_CONCURRENCY) {
    const texts = await Promise.all(paths.slice(i, i + READ_CONCURRENCY).map((p) => store.read(p)));
    for (const t of texts) {
      if (!t) continue;
      try {
        out.push(JSON.parse(t) as StoredAuditEntry);
      } catch {
        /* skip a damaged entry */
      }
    }
  }
  return out;
}

/** What exists for one day, when known from a listing: per-entry blobs (`dir`) and/or a legacy jsonl file. */
interface DayInfo {
  day: string;
  dir: boolean;
  legacy: boolean;
}

/**
 * Every entry of one day (new per-entry blobs plus the legacy jsonl), newest first. `known` (from auditDays) skips
 * the listing or the legacy read when that part does not exist.
 */
export async function readAuditDay(day: string, limit = Infinity, known?: Pick<DayInfo, "dir" | "legacy">, failed: FailedFilter = "include"): Promise<StoredAuditEntry[]> {
  const store = getStore();
  // Ids start with a compact timestamp, so the path order is chronological; read the newest first.
  const paths = known?.dir === false ? [] : (await store.listPaths(dayDir(day))).filter((p) => pathMatches(p, failed)).reverse();
  const fresh = await readMany(paths.slice(0, limit === Infinity ? undefined : limit));
  // Legacy lines predate the failure log: never failed.
  const legacyText = known?.legacy === false || failed === "only" ? null : await store.read(`audit/${day}.jsonl`);
  const legacy = parseLegacy(day, legacyText ?? "").reverse();
  // Both lists are newest first already; the stable sort only interleaves them by timestamp.
  return [...fresh, ...legacy].sort((a, b) => b.ts.localeCompare(a.ts));
}

function daysBack(from: Date, n: number): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  for (let i = 0; i < n; i++) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out;
}

const DAY_DIR_RE = /^audit\/(\d{4}-\d{2}-\d{2})\/$/;
const LEGACY_FILE_RE = /^audit\/(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** Days with audit data in the last AUDIT_LOOKBACK_DAYS days, newest first, from one folded listing of `audit/`. */
async function auditDays(now: Date): Promise<DayInfo[]> {
  const oldest = daysBack(now, AUDIT_LOOKBACK_DAYS).at(-1) ?? "";
  const { folders, files } = await listTopOf(getStore(), "audit/");
  const days = new Map<string, DayInfo>();
  const at = (day: string) => days.get(day) ?? days.set(day, { day, dir: false, legacy: false }).get(day)!;
  for (const f of folders) {
    const day = DAY_DIR_RE.exec(f)?.[1];
    if (day) at(day).dir = true;
  }
  for (const f of files) {
    const day = LEGACY_FILE_RE.exec(f)?.[1];
    if (day) at(day).legacy = true;
  }
  return [...days.values()].filter((d) => d.day >= oldest).sort((a, b) => b.day.localeCompare(a.day));
}

/**
 * Most recent entries, newest first. With `date` (YYYY-MM-DD) reads one day, else the last AUDIT_LOOKBACK_DAYS days.
 * `failed` keeps failed-call entries (default), leaves them out, or returns only them.
 */
export async function readAudit(limit = 50, date?: string, now = new Date(), failed: FailedFilter = "include"): Promise<StoredAuditEntry[]> {
  if (date) return (await readAuditDay(date, limit, undefined, failed)).slice(0, limit);
  const out: StoredAuditEntry[] = [];
  for (const d of await auditDays(now)) {
    if (out.length >= limit) break;
    out.push(...(await readAuditDay(d.day, limit - out.length, d, failed)));
  }
  return out.slice(0, limit);
}

/** One entry by id (new or legacy), or undefined. */
export async function getAuditEntry(id: string): Promise<StoredAuditEntry | undefined> {
  const day = auditIdDay(id);
  if (!day) return undefined;
  if (id.startsWith("legacy-")) return (await readAuditDay(day)).find((e) => e.id === id);
  const text = (await getStore().read(`${dayDir(day)}${id}.json`)) ?? (await getStore().read(`${dayDir(day)}${id}${FAILED_SUFFIX}`));
  return text ? (JSON.parse(text) as StoredAuditEntry) : undefined;
}

/** Entries of one batch call, newest first (searches the last AUDIT_LOOKBACK_DAYS days). Failed-call entries are left out. */
export async function findBatchEntries(batchId: string, now = new Date()): Promise<StoredAuditEntry[]> {
  for (const d of await auditDays(now)) {
    const hits = (await readAuditDay(d.day, Infinity, d, "exclude")).filter((e) => e.batchId === batchId && !e.failed);
    if (hits.length) return hits;
  }
  return [];
}
