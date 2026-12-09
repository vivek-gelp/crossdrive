/**
 * Browser uploads: the user's own browser sends a file from their computer to Drive, for AI clients whose code cannot
 * reach Google (the Claude chat apps). `upload_begin` creates a link `/upload/<token>`; the owner opens it (admin
 * session required: the link is posted in a chat, so holding it must not be enough to write into the owner's Drive),
 * picks one file, and the page uploads it. `upload_finish {account, uploadId}` then returns the fileId.
 *
 * Token: an HS256 JWT with `use: "upload"` (jwt.ts), valid 30 minutes, naming the label, destination folder, optional
 * name and size cap, and `uploadId`. It carries no credential.
 *
 * State: one encrypted row per link, `upload/<uploadId>` (AES-256-GCM with the accounts key): pending, then uploading
 * (with the Drive session URL, which is pre-authorised and therefore never logged, audited or shown to anyone but the
 * signed-in owner's page), then done (fileId, name, size, mimeType, auditId). Single use: the marker
 * `upload-used/<uploadId>` is created with createIfAbsent when the session is opened, so one link uploads one file.
 * Both are pruned after PRUNE_AFTER_SECONDS (`pruneUploads`: a few per new link, more per /api/cron/dispatch tick).
 *
 * Bytes: the session is opened with `Origin: <this deployment>`, so Google's upload server accepts CORS PUTs from the
 * page and the browser sends the file straight to Google in 8 MiB chunks (no Vercel body limit, no function time). If
 * the browser cannot reach Google that way, the page falls back to `relayChunk`: 4 MiB per request through the server,
 * forwarded to the same session. Completion is always confirmed server-side by asking the session itself, then
 * checking the file in the destination folder; that step writes the `upload_finish` audit entry (no contents).
 */
import { randomBytes } from "node:crypto";
import { assertAccountWritable } from "./access";
import { appendAudit } from "./audit";
import { baseUrl, encKey, isValidLabel, jwtEnv } from "./config";
import { decryptJson, encryptJson } from "./crypto";
import { assertWritable, checkName, ctxFor, currentDriveFetch, ownerLabel, resolvePutTarget, toResult, type Ctx, type FileResult } from "./ctx";
import { FOLDER_MIME, type DriveFile } from "./drive";
import { issueUploadToken, TTL, verifyUploadToken, type UploadLinkClaims } from "./jwt";
import { pathResolver } from "./paths";
import { assertGoogleAccount } from "./providers/guards";
import { getAccount, getStore } from "./store";
import { CHUNK_BYTES, MAX_SOURCE_BYTES, putChunk, querySession } from "./upload";

export const UPLOAD_STATE_PREFIX = "upload/";
export const UPLOAD_MARKER_PREFIX = "upload-used/";
/** Largest file a browser upload accepts (the same cap as `put sourceUrl`); `maxBytes` on upload_begin can only lower it. */
export const BROWSER_MAX_BYTES = MAX_SOURCE_BYTES;
/** Server relay (fallback) chunk: a multiple of 256 KiB that stays under Vercel's 4.5 MB request body limit. */
export const RELAY_CHUNK_BYTES = 4 * 1024 * 1024;
export const LINK_TTL_SECONDS = TTL.upload;
/** After a file was picked, the link keeps working this long past its expiry, so a slow upload can finish. */
export const STARTED_GRACE_SECONDS = 24 * 3600;

const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

export class UploadLinkError extends Error {
  constructor(
    message: string,
    readonly kind: "expired" | "invalid" | "used" | "refused",
  ) {
    super(message);
  }
}

export const NEW_LINK_HINT = "Ask Claude (or your AI client) for a new upload link.";

export interface UploadState {
  uploadId: string;
  label: string;
  folderId: string;
  folderPath?: string;
  name?: string;
  maxBytes: number;
  allowNonStandardName?: boolean;
  state: "pending" | "uploading" | "done";
  createdAt: string;
  expiresAt: string;
  requestedBy: string;
  /** Present once the owner picked a file. `url` is the pre-authorised Drive session: never log or audit it. */
  session?: { url: string; name: string; mimeType: string; size: number; by: string; startedAt: string };
  file?: { id: string; name: string; size: number; mimeType: string };
  auditId?: string;
  finishedAt?: string;
}

export function isUploadId(id: string): boolean {
  return ID_RE.test(id);
}

const statePath = (id: string) => `${UPLOAD_STATE_PREFIX}${id}`;

export async function readUploadState(uploadId: string): Promise<UploadState | undefined> {
  if (!isUploadId(uploadId)) return undefined;
  const text = await getStore().read(statePath(uploadId));
  return text ? decryptJson<UploadState>(text, encKey()) : undefined;
}

async function writeUploadState(s: UploadState): Promise<void> {
  await getStore().write(statePath(s.uploadId), encryptJson(s, encKey()));
}

async function claimLink(uploadId: string, by: string): Promise<boolean> {
  const store = getStore();
  const path = `${UPLOAD_MARKER_PREFIX}${uploadId}`;
  const text = JSON.stringify({ by, at: new Date().toISOString() });
  if (store.createIfAbsent) return store.createIfAbsent(path, text);
  if ((await store.read(path)) !== null) return false;
  await store.write(path, text);
  return true;
}

async function releaseLink(uploadId: string): Promise<void> {
  const store = getStore();
  if (store.remove) await store.remove(`${UPLOAD_MARKER_PREFIX}${uploadId}`);
}

/** Rows older than this are pruned: the link's life, the grace for an upload under way, and a day for upload_finish. */
export const PRUNE_AFTER_SECONDS = LINK_TTL_SECONDS + STARTED_GRACE_SECONDS + 24 * 3600;
/** Rows of each kind inspected per opportunistic prune (each new link). */
export const PRUNE_PER_LINK = 5;

function ageStamp(prefix: string, text: string): string | undefined {
  try {
    if (prefix === UPLOAD_MARKER_PREFIX) return (JSON.parse(text) as { at?: string }).at;
    return decryptJson<UploadState>(text, encKey()).createdAt;
  } catch {
    return undefined;
  }
}

/**
 * Remove upload state rows and single-use markers older than PRUNE_AFTER_SECONDS. Reads at most `limit` rows of each
 * kind, starting at a random place in each listing so repeated small calls reach every row. Unreadable rows are kept.
 */
export async function pruneUploads(now = new Date(), limit = 200): Promise<{ checked: number; removed: number }> {
  const store = getStore();
  if (!store.remove) return { checked: 0, removed: 0 };
  const cutoff = now.getTime() - PRUNE_AFTER_SECONDS * 1000;
  let checked = 0;
  let removed = 0;
  for (const prefix of [UPLOAD_STATE_PREFIX, UPLOAD_MARKER_PREFIX]) {
    const paths = await store.listPaths(prefix);
    const start = Math.floor(Math.random() * paths.length);
    for (let i = 0; i < Math.min(paths.length, limit); i++) {
      const path = paths[(start + i) % paths.length]!;
      checked++;
      const text = await store.read(path);
      const at = text === null ? undefined : Date.parse(ageStamp(prefix, text) ?? "");
      if (at === undefined || !(at < cutoff)) continue;
      await store.remove(path);
      removed++;
    }
  }
  return { checked, removed };
}

/** Google label, connected with write access: the same refusals as every Drive write tool. Reads the mode fresh. */
export async function assertUploadAccount(label: string): Promise<void> {
  if (!isValidLabel(label)) throw new UploadLinkError(`"${label}" is not a valid account label.`, "refused");
  const account = await getAccount(label);
  try {
    assertGoogleAccount(account);
    await assertAccountWritable(account);
  } catch (e) {
    throw new UploadLinkError(e instanceof Error ? e.message : String(e), "refused");
  }
}

export interface CreatedLink {
  uploadId: string;
  token: string;
  browserUploadUrl: string;
  expiresAt: string;
  maxBytes: number;
}

/** Store a pending upload and sign its link. The caller has checked the account and the destination folder. */
export async function createUploadLink(
  a: { label: string; folderId: string; folderPath?: string; name?: string; maxBytes?: number; allowNonStandardName?: boolean; requestedBy: string },
  now = new Date(),
): Promise<CreatedLink> {
  const uploadId = randomBytes(16).toString("base64url");
  const maxBytes = Math.min(a.maxBytes ?? BROWSER_MAX_BYTES, BROWSER_MAX_BYTES);
  const nowSec = Math.floor(now.getTime() / 1000);
  const claims: UploadLinkClaims = { label: a.label, folderId: a.folderId, uploadId, maxBytes };
  if (a.name) claims.name = a.name;
  if (a.allowNonStandardName) claims.allowNonStandardName = true;
  const token = await issueUploadToken(jwtEnv(), claims, { now: nowSec });
  const expiresAt = new Date((nowSec + LINK_TTL_SECONDS) * 1000).toISOString();
  await writeUploadState({
    uploadId,
    label: a.label,
    folderId: a.folderId,
    folderPath: a.folderPath,
    name: a.name,
    maxBytes,
    allowNonStandardName: a.allowNonStandardName,
    state: "pending",
    createdAt: now.toISOString(),
    expiresAt,
    requestedBy: a.requestedBy,
  });
  await pruneUploads(now, PRUNE_PER_LINK).catch(() => undefined);
  return { uploadId, token, browserUploadUrl: `${baseUrl()}/upload/${token}`, expiresAt, maxBytes };
}

/** Verify a link and load its state. Expired, forged and unknown links all become an UploadLinkError. */
export async function openLink(token: string, opts: { started?: boolean } = {}): Promise<{ claims: UploadLinkClaims; state: UploadState }> {
  let claims: UploadLinkClaims;
  let late = false;
  try {
    claims = await verifyUploadToken(jwtEnv(), token);
  } catch (e) {
    const expired = (e as { code?: string }).code === "ERR_JWT_EXPIRED";
    const fail = new UploadLinkError(expired ? `This upload link has expired (links last ${LINK_TTL_SECONDS / 60} minutes). ${NEW_LINK_HINT}` : `This upload link is not valid. ${NEW_LINK_HINT}`, expired ? "expired" : "invalid");
    // A large upload may outlast the link: once a file was picked, its progress and last step keep working for a while.
    if (!expired || !opts.started) throw fail;
    claims = await verifyUploadToken(jwtEnv(), token, { graceSeconds: STARTED_GRACE_SECONDS }).catch(() => {
      throw fail;
    });
    late = true;
  }
  const state = await readUploadState(claims.uploadId);
  if (!state || state.label !== claims.label || state.folderId !== claims.folderId) throw new UploadLinkError(`This upload link is not known to this Crossdrive. ${NEW_LINK_HINT}`, "invalid");
  if (late && state.state === "pending") throw new UploadLinkError(`This upload link has expired (links last ${LINK_TTL_SECONDS / 60} minutes). ${NEW_LINK_HINT}`, "expired");
  return { claims, state };
}

/** What the page shows before a file is picked (no session URL). */
export interface LinkView {
  uploadId: string;
  label: string;
  folderPath: string;
  name?: string;
  maxBytes: number;
  expiresAt: string;
  state: UploadState["state"];
  file?: UploadState["file"];
}

export async function describeLink(token: string): Promise<LinkView> {
  const { state } = await openLink(token);
  if (state.state === "done") throw new UploadLinkError(`This link was already used: ${state.file?.name ?? "a file"} was uploaded. ${NEW_LINK_HINT}`, "used");
  await assertUploadAccount(state.label);
  return {
    uploadId: state.uploadId,
    label: state.label,
    folderPath: state.folderPath ?? `${state.label}:`,
    name: state.name,
    maxBytes: state.maxBytes,
    expiresAt: state.expiresAt,
    state: state.state,
  };
}

/** The Origin the session is opened for: the page's own origin when the request names an allowed one, else the base URL's. */
export function sessionOrigin(requestOrigin: string | null, allowed: string[]): string {
  const origins = allowed.flatMap((a) => {
    try {
      return [new URL(a).origin];
    } catch {
      return [];
    }
  });
  if (requestOrigin && origins.includes(requestOrigin)) return requestOrigin;
  return new URL(baseUrl()).origin;
}

export interface Started {
  uploadId: string;
  /** The pre-authorised Drive session: returned only to the signed-in owner's page; never logged. */
  sessionUrl: string;
  name: string;
  size: number;
  mimeType: string;
  received: number;
  chunkBytes: number;
  relayChunkBytes: number;
}

/**
 * The owner picked a file: check everything (account, mode, naming rule, size, folder), claim the link, open the Drive
 * session with the page's Origin and remember it. Calling again with the same file resumes the same session.
 */
export async function startUpload(token: string, file: { name: string; mimeType?: string; size: number }, admin: string, origin: string): Promise<Started> {
  const { claims, state } = await openLink(token);
  if (state.state === "done") throw new UploadLinkError(`This link was already used: ${state.file?.name ?? "a file"} was uploaded. ${NEW_LINK_HINT}`, "used");
  await assertUploadAccount(state.label);
  const name = (claims.name ?? file.name).trim();
  if (!name) throw new UploadLinkError("The file has no name.", "refused");
  if (name.length > 255) throw new UploadLinkError("The file name is longer than 255 characters.", "refused");
  const mimeType = (file.mimeType ?? "").trim() || "application/octet-stream";
  if (!Number.isSafeInteger(file.size) || file.size < 0) throw new UploadLinkError("The file size is not valid.", "refused");
  const max = claims.maxBytes ?? state.maxBytes;
  if (file.size > max) throw new UploadLinkError(`${name} is ${file.size} bytes; this link accepts at most ${max} bytes (${Math.round(max / 1024 / 1024)} MB).`, "refused");
  try {
    checkName(name, mimeType, claims.allowNonStandardName === true);
  } catch (e) {
    throw new UploadLinkError(`The name "${name}" does not follow this Crossdrive's naming rule: ${e instanceof Error ? e.message : String(e)} Rename the file on your computer and pick it again, or ask Claude for a link with a fixed name.`, "refused");
  }
  const base = { uploadId: state.uploadId, name, size: file.size, mimeType, chunkBytes: CHUNK_BYTES, relayChunkBytes: RELAY_CHUNK_BYTES };
  if (state.state === "uploading" && state.session) {
    if (state.session.name !== name || state.session.size !== file.size) {
      throw new UploadLinkError(`This link is already in use for ${state.session.name}; one link uploads one file. Pick that file again to resume, or ask Claude for a new link.`, "used");
    }
    const { received } = await querySession(currentDriveFetch(), state.session.url, state.session.size);
    return { ...base, mimeType: state.session.mimeType, sessionUrl: state.session.url, received };
  }
  if (!(await claimLink(state.uploadId, admin))) throw new UploadLinkError(`This link was already used. ${NEW_LINK_HINT}`, "used");
  try {
    const c = await ctxFor(state.label);
    assertWritable(await c.drive.getFile(state.folderId), "addChildren");
    const url = await c.drive.beginResumableUpload({ name, parents: [state.folderId], mimeType }, mimeType, file.size, { origin });
    await writeUploadState({ ...state, state: "uploading", session: { url, name, mimeType, size: file.size, by: admin, startedAt: new Date().toISOString() } });
    return { ...base, sessionUrl: url, received: 0 };
  } catch (e) {
    await releaseLink(state.uploadId).catch(() => undefined);
    throw e;
  }
}

async function uploadingState(token: string): Promise<UploadState & { session: NonNullable<UploadState["session"]> }> {
  const { state } = await openLink(token, { started: true });
  if (state.state === "done") throw new UploadLinkError(`This link was already used: ${state.file?.name ?? "a file"} was uploaded.`, "used");
  if (!state.session) throw new UploadLinkError("No file was picked for this link yet.", "refused");
  return state as UploadState & { session: NonNullable<UploadState["session"]> };
}

/** How many bytes the session holds (for resuming after a network error). */
export async function uploadProgress(token: string): Promise<{ received: number; size: number; complete: boolean }> {
  const s = await uploadingState(token);
  const r = await querySession(currentDriveFetch(), s.session.url, s.session.size);
  return { received: r.received, size: s.session.size, complete: r.file !== undefined };
}

/** Fallback path: forward one chunk (≤ RELAY_CHUNK_BYTES) from the page to the session. Bytes are never stored or logged. */
export async function relayChunk(token: string, start: number, chunk: Uint8Array<ArrayBuffer>): Promise<{ received: number; complete: boolean }> {
  const s = await uploadingState(token);
  await assertUploadAccount(s.label);
  const size = s.session.size;
  if (!Number.isSafeInteger(start) || start < 0 || start % (256 * 1024) !== 0) throw new UploadLinkError("Chunk offset must be a multiple of 256 KiB.", "refused");
  if (chunk.length > RELAY_CHUNK_BYTES) throw new UploadLinkError(`Chunks are limited to ${RELAY_CHUNK_BYTES} bytes.`, "refused");
  const end = start + chunk.length;
  if (end > size || (end < size && chunk.length % (256 * 1024) !== 0) || (chunk.length === 0 && size !== 0)) throw new UploadLinkError("Chunk does not fit the file.", "refused");
  const file = await putChunk(currentDriveFetch(), s.session.url, chunk, start, size);
  return { received: file ? size : end, complete: file !== undefined };
}

export interface Finished {
  uploadId: string;
  account: string;
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  path: string;
  auditId: string;
  /** For the owner to paste into the chat. */
  hint: string;
}

function attachHint(label: string, fileId: string): string {
  return `attach driveFileId ${fileId} from account ${label}`;
}

/** Confirm with Google that the session finished, check the file sits in the destination folder, record and audit it. */
async function complete(state: UploadState & { session: NonNullable<UploadState["session"]> }, actor: string): Promise<{ state: UploadState; c: Ctx; file: DriveFile }> {
  const r = await querySession(currentDriveFetch(), state.session.url, state.session.size);
  if (!r.file) throw new UploadLinkError(`The upload is not complete yet (${r.received} of ${state.session.size} bytes arrived).`, "refused");
  const c = await ctxFor(state.label);
  const file = await c.drive.getFile(r.file.id);
  if (file.mimeType === FOLDER_MIME) throw new Error(`${file.id} is a folder, not an uploaded file`);
  if (!(file.parents ?? []).includes(state.folderId)) throw new Error(`The uploaded file ${file.id} is not in the destination folder; it was not recorded.`);
  const size = file.size !== undefined ? Number(file.size) : state.session.size;
  const entry = await appendAudit({
    tool: "upload_finish",
    account: state.label,
    fileId: file.id,
    name: file.name,
    to: state.folderId,
    owner: ownerLabel(c, file),
    actor,
    size,
    note: `browser upload ${state.uploadId}`,
  });
  const done: UploadState = { ...state, state: "done", file: { id: file.id, name: file.name, size, mimeType: file.mimeType }, auditId: entry.id, finishedAt: new Date().toISOString() };
  await writeUploadState(done);
  return { state: done, c, file };
}

/** The page's last step after the final chunk. Idempotent: a second call returns the recorded file. */
export async function finishUpload(token: string, admin: string): Promise<Finished> {
  const { state } = await openLink(token, { started: true });
  let done = state;
  let path: string | undefined;
  if (state.state !== "done") {
    if (!state.session) throw new UploadLinkError("No file was picked for this link yet.", "refused");
    await assertUploadAccount(state.label);
    const r = await complete(state as UploadState & { session: NonNullable<UploadState["session"]> }, admin);
    done = r.state;
    path = (await toResult(r.c, r.file)).path;
  }
  const f = done.file!;
  return {
    uploadId: done.uploadId,
    account: done.label,
    fileId: f.id,
    name: f.name,
    size: f.size,
    mimeType: f.mimeType,
    path: path ?? `${(done.folderPath ?? `${done.label}:`).replace(/\/$/, "")}/${f.name}`,
    auditId: done.auditId ?? "",
    hint: attachHint(done.label, f.id),
  };
}

/**
 * upload_finish {account, uploadId}: the file once the browser upload is done. When the bytes all arrived but the page
 * was closed before its last step, this confirms and records the upload itself (actor = the MCP caller).
 */
export async function finishByUploadId(label: string, uploadId: string, actor: string): Promise<FileResult & { uploadId: string; auditId?: string }> {
  const state = await readUploadState(uploadId);
  if (!state || state.label !== label) throw new Error(`No upload ${uploadId} for account ${label}. Call upload_begin for a new browserUploadUrl.`);
  if (state.state === "done" && state.file) {
    const c = await ctxFor(label);
    return { ...(await toResult(c, await c.drive.getFile(state.file.id))), uploadId, auditId: state.auditId };
  }
  const expired = Date.parse(state.expiresAt) < Date.now();
  if (state.state === "uploading" && state.session) {
    const r = await querySession(currentDriveFetch(), state.session.url, state.session.size).catch(() => undefined);
    if (r?.file) {
      await assertUploadAccount(label);
      const done = await complete(state as UploadState & { session: NonNullable<UploadState["session"]> }, actor);
      return { ...(await toResult(done.c, done.file)), uploadId, auditId: done.state.auditId };
    }
    throw new Error(`Not uploaded yet: ${state.session.name} is still uploading (${r?.received ?? 0} of ${state.session.size} bytes). Ask the user to keep the upload page open until it says "Uploaded", then call upload_finish again.`);
  }
  if (expired) throw new Error("Not uploaded: the upload link expired before a file was picked. Call upload_begin again for a new browserUploadUrl and give it to the user.");
  throw new Error("Not uploaded yet — ask the user to open the link (browserUploadUrl) and pick the file, then call upload_finish {account, uploadId} again.");
}

/** /upload (owner-only, from /connect): resolve the folder (default the inbox, as `put`), check it, create a link. */
export async function newOwnerUpload(a: { account: string; path?: string }, admin: string): Promise<CreatedLink & { folderPath: string }> {
  await assertUploadAccount(a.account);
  const c = await ctxFor(a.account);
  const path = (a.path ?? "").trim();
  if (path && !path.startsWith(`${a.account}:`)) throw new UploadLinkError(`The folder path must start with ${a.account}: (for example ${a.account}:/Documents).`, "refused");
  const folderId = await resolvePutTarget(c.drive, { path: path || undefined }, c.rootId);
  assertWritable(await c.drive.getFile(folderId), "addChildren");
  const folderPath = await pathResolver.displayPath(c.account.label, c.drive, folderId, c.rootId);
  const link = await createUploadLink({ label: a.account, folderId, folderPath, requestedBy: admin });
  return { ...link, folderPath };
}
