/**
 * Failure log: every tool call that fails (the arguments were rejected, or the call ran and returned an error) appends
 * a `failed` audit entry, so the owner can see why a call did not happen. Applied once where every tool is registered
 * (guard.ts withResultGuard), for read and write tools alike.
 *
 * What an entry holds: tool, account, actor, the error (secrets, tokens and URL query strings redacted, cut to
 * FAILED_ERROR_MAX characters) and argument metadata from an allow-list per tool family: ids, paths, labels, counts
 * and sizes, and the mail subject (already logged for successful mail). Never bodies, html, cell values, text,
 * descriptions or base64 content: a key that is not on the list is left out, whatever it holds.
 *
 * Storage guard: at most FAILED_PER_TOOL_PER_MINUTE entries per tool and FAILED_PER_MINUTE in all per minute on one
 * server instance; beyond that entries are dropped and counted, and the next entry written carries droppedFailures.
 * Writing the entry never throws and never replaces the original error.
 */
import type { ServerContext } from "@modelcontextprotocol/server";
import { appendAudit } from "./audit";
import { actorOf } from "./oauth";

export const FAILED_ERROR_MAX = 500;
export const FAILED_PER_TOOL_PER_MINUTE = 10;
export const FAILED_PER_MINUTE = 60;
/** The failure log waits at most this long for the store, so a slow store never delays the error reply much. */
const WRITE_TIMEOUT_MS = 3_000;
const STRING_MAX = 200;
const LIST_MAX = 20;

// ---- redaction ---------------------------------------------------------------

const SECRET_KEYS = "access_token|refresh_token|id_token|client_secret|client_id|api[_-]?key|apikey|token|secret|password|passwd|code|sig|signature|key|auth|authorization|session";

/** Best-effort removal of credentials from an error text: URL query strings, bearer/basic values, key=value secrets, JWTs and known token shapes. */
export function redactText(input: string): string {
  return (
    input
      // Query strings and fragments of URLs (signed links, tokens in parameters).
      .replace(/\b(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>)]*/gi, "$1?[redacted]")
      .replace(/\b(Bearer|Basic|Token|Bot)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]")
      .replace(new RegExp(`("(?:${SECRET_KEYS})"\\s*:\\s*")[^"]*"`, "gi"), '$1[redacted]"')
      .replace(new RegExp(`\\b(${SECRET_KEYS})(\\s*[=:]\\s*)[^\\s&"',;]{4,}`, "gi"), "$1$2[redacted]")
      .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[redacted]")
      .replace(/\b(ya29\.|1\/\/)[A-Za-z0-9._-]{10,}/g, "[redacted]")
      .replace(/\b(gh[pousr]_|github_pat_|xox[abposr]-|sk_(?:live|test)_|rk_(?:live|test)_|sbp_|sb_secret_|AKIA)[A-Za-z0-9_-]{8,}/g, "[redacted]")
      // Long opaque runs (keys, base64 content); Drive and mail ids are shorter.
      .replace(/[A-Za-z0-9+/_=-]{48,}/g, (m) => (m.split("/").some((seg) => seg.length >= 24) ? "[redacted]" : m))
  );
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The error as stored: redacted, single-spaced, at most FAILED_ERROR_MAX characters. */
export function safeError(message: string): string {
  return clip(redactText(message).replace(/\s+/g, " ").trim(), FAILED_ERROR_MAX);
}

// ---- argument metadata --------------------------------------------------------

/**
 * id: a short string (or number) kept as is (redacted, clipped); ids: a list of those; size: only the length of a
 * string or list (stored under counts); bool / num: the value; subject: kept like an id; attachments: drive refs
 * as {driveFileId, account}, generated content counted only; ops: batch operation kinds and ids.
 */
type Kind = "id" | "ids" | "size" | "bool" | "num" | "subject" | "attachments" | "ops";

const COMMON: Record<string, Kind> = {
  account: "id",
  accounts: "ids",
  fromAccount: "id",
  toAccount: "id",
  via: "id",
  dryRun: "bool",
  fileId: "id",
  folderId: "id",
  parentId: "id",
  toFolderId: "id",
  targetId: "id",
  driveId: "id",
  path: "id",
  paths: "ids",
  toPath: "id",
  parentPath: "id",
  id: "id",
  batchId: "id",
  limit: "num",
};

export type ToolFamily = "drive" | "mail" | "calendar" | "office" | "supabase" | "cloud" | "kit";

const FAMILY_KEYS: Record<Exclude<ToolFamily, "kit">, Record<string, Kind>> = {
  drive: {
    name: "id",
    newName: "id",
    mimeType: "id",
    email: "id",
    role: "id",
    content: "size",
    contentBase64: "size",
    sourceUrl: "id",
    operations: "ops",
    size: "num",
    trashOriginal: "bool",
  },
  mail: {
    messageId: "id",
    threadId: "id",
    draftId: "id",
    scheduleId: "id",
    replyToMessageId: "id",
    attachmentId: "id",
    from: "id",
    subject: "subject",
    sendAt: "id",
    to: "size",
    cc: "size",
    bcc: "size",
    body: "size",
    html: "size",
    attachments: "attachments",
    add: "ids",
    remove: "ids",
    asDraft: "bool",
    replyAll: "bool",
    signature: "bool",
    range: "id",
    tab: "id",
    startRow: "num",
    emailColumn: "id",
    name: "id",
    filterId: "id",
    addLabels: "ids",
    archive: "bool",
    markRead: "bool",
    star: "bool",
    trash: "bool",
    hasAttachment: "bool",
    enabled: "bool",
    externalBody: "size",
    externalHtml: "size",
    start: "id",
    end: "id",
    color: "id",
  },
  calendar: {
    calendarId: "id",
    eventId: "id",
    response: "id",
    sendUpdates: "id",
    timeMin: "id",
    timeMax: "id",
    timeZone: "id",
    summary: "subject",
    description: "size",
    attendees: "size",
    emails: "size",
    addMeet: "bool",
  },
  office: {
    range: "id",
    sheet: "id",
    title: "id",
    values: "size",
    rows: "size",
    tabs: "size",
    text: "size",
  },
  supabase: {
    project: "id",
    ref: "id",
    name: "id",
    region: "id",
    type: "id",
    service: "id",
    minutes: "num",
    query: "size",
    sql: "size",
    confirmCost: "bool",
  },
  cloud: {
    from: "id",
    to: "id",
    name: "id",
    newName: "id",
    move: "bool",
  },
};

/** Kit services (src/lib/services): only the kit's own arguments and keys that name an id. */
const KIT_KEYS: Record<string, Kind> = { account: "id", dryRun: "bool", sendAt: "id" };
const KIT_ID_KEY = /^(?:id|[a-z][A-Za-z0-9]*Id)$/;
const ID_LIKE = /^[A-Za-z0-9._:@#/+-]{1,120}$/;

const CORE_UNDERSCORED = new Set(["upload_begin", "upload_finish", "transfer_ownership"]);

export function toolFamily(tool: string): ToolFamily {
  if (tool.startsWith("mail_")) return "mail";
  if (tool.startsWith("calendar_")) return "calendar";
  if (tool.startsWith("sheet_") || tool.startsWith("doc_")) return "office";
  if (tool.startsWith("supabase_")) return "supabase";
  if (tool.startsWith("cloud_") || tool === "transfer") return "cloud";
  if (tool.includes("_") && !CORE_UNDERSCORED.has(tool)) return "kit";
  return "drive";
}

function idValue(v: unknown): string | number | boolean | undefined {
  if (typeof v === "string") return clip(redactText(v), STRING_MAX);
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "boolean") return v;
  return undefined;
}

function sizeOf(v: unknown): number | undefined {
  if (typeof v === "string" || Array.isArray(v)) return v.length;
  if (v && typeof v === "object") return Object.keys(v).length;
  return undefined;
}

function attachmentsMeta(v: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(v)) return undefined;
  const drive: { driveFileId: string; account?: string }[] = [];
  let content = 0;
  for (const a of v) {
    const o = a && typeof a === "object" ? (a as Record<string, unknown>) : {};
    if (typeof o.driveFileId === "string") {
      if (drive.length < LIST_MAX) drive.push({ driveFileId: clip(o.driveFileId, STRING_MAX), ...(typeof o.account === "string" ? { account: clip(o.account, 40) } : {}) });
    } else content++;
  }
  return { count: v.length, ...(drive.length ? { drive } : {}), ...(content ? { content } : {}) };
}

function opsMeta(v: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(v)) return undefined;
  const items = v.slice(0, LIST_MAX).map((op) => {
    const o = op && typeof op === "object" ? (op as Record<string, unknown>) : {};
    const out: Record<string, unknown> = {};
    for (const k of ["op", "account", "fromAccount", "toAccount", "fileId", "toFolderId", "toPath", "parentId", "parentPath"]) {
      const x = idValue(o[k]);
      if (x !== undefined) out[k] = x;
    }
    return out;
  });
  return { count: v.length, items };
}

/** Allow-listed metadata of a tool's arguments; anything not on the list is left out. */
export function safeArgs(tool: string, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const args = raw as Record<string, unknown>;
  const family = toolFamily(tool);
  const out: Record<string, unknown> = {};
  const counts: Record<string, number> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    const kind: Kind | undefined =
      family === "kit" ? (KIT_KEYS[k] ?? (KIT_ID_KEY.test(k) && typeof v === "string" && ID_LIKE.test(v) ? "id" : undefined)) : (FAMILY_KEYS[family][k] ?? COMMON[k]);
    if (!kind) continue;
    switch (kind) {
      case "id":
      case "subject": {
        const x = idValue(v);
        if (x !== undefined) out[k] = x;
        break;
      }
      case "ids":
        if (Array.isArray(v)) out[k] = v.slice(0, LIST_MAX).map(idValue).filter((x) => x !== undefined);
        else if (idValue(v) !== undefined) out[k] = idValue(v);
        break;
      case "size": {
        const n = sizeOf(v);
        if (n !== undefined) counts[k] = n;
        break;
      }
      case "bool":
        if (typeof v === "boolean") out[k] = v;
        break;
      case "num":
        if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
        break;
      case "attachments": {
        const m = attachmentsMeta(v);
        if (m) out[k] = m;
        break;
      }
      case "ops": {
        const m = opsMeta(v);
        if (m) out[k] = m;
        break;
      }
    }
  }
  if (Object.keys(counts).length) out.counts = counts;
  // Names of the arguments given (helps with rejected arguments); only identifier-shaped names.
  const keys = Object.keys(args)
    .filter((k) => /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(k))
    .slice(0, 30);
  if (keys.length) out.argKeys = keys;
  return out;
}

// ---- rate cap -----------------------------------------------------------------

let windowMinute = -1;
const perTool = new Map<string, number>();
let inWindow = 0;
let dropped = 0;

function admit(tool: string, now: number): boolean {
  const minute = Math.floor(now / 60_000);
  if (minute !== windowMinute) {
    windowMinute = minute;
    perTool.clear();
    inWindow = 0;
  }
  const n = perTool.get(tool) ?? 0;
  if (n >= FAILED_PER_TOOL_PER_MINUTE || inWindow >= FAILED_PER_MINUTE) {
    dropped++;
    return false;
  }
  perTool.set(tool, n + 1);
  inWindow++;
  return true;
}

/** Tests: forget the rate-cap state. */
export function resetFailureLog(): void {
  windowMinute = -1;
  perTool.clear();
  inWindow = 0;
  dropped = 0;
}

// ---- writing ------------------------------------------------------------------

export interface FailedCall {
  tool: string;
  kind: "validation" | "error";
  error: string;
  args: unknown;
  readOnly: boolean;
  ctx?: ServerContext;
}

/** Append the failed entry. Never throws; gives up after WRITE_TIMEOUT_MS. */
export async function logFailedCall(f: FailedCall, now = Date.now()): Promise<void> {
  try {
    if (!admit(f.tool, now)) return;
    const args = safeArgs(f.tool, f.args);
    const account = typeof args.account === "string" ? args.account : typeof args.fromAccount === "string" ? args.fromAccount : "";
    const droppedFailures = dropped;
    dropped = 0;
    const write = appendAudit({
      tool: f.tool,
      account,
      actor: actorOf(f.ctx?.http?.authInfo),
      failed: true,
      errorKind: f.kind,
      error: safeError(f.error),
      ...(f.readOnly ? { readOnly: true } : {}),
      args,
      ...(droppedFailures ? { droppedFailures } : {}),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, WRITE_TIMEOUT_MS);
    });
    await Promise.race([write.then(() => undefined), timeout]).finally(() => clearTimeout(timer));
    // A write that fails after the timeout must not become an unhandled rejection.
    write.catch(() => undefined);
  } catch {
    /* the failure log never masks the original error */
  }
}
