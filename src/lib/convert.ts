/**
 * `convert` and `ocr`: new files made from existing ones, never touching the source.
 *
 * convert to `google` is a Drive import (files.copy with a Google mimeType: Drive converts server-side, no bytes pass
 * through here). convert to pdf/docx/xlsx/pptx/txt/csv exports a Google file (files.export, capped by Drive at about
 * 10 MB of output) and streams the export into a resumable upload in the target folder. An Office file asked for in
 * another format goes through a temporary Google file that is moved to Trash afterwards (trash is the only delete).
 *
 * ocr copies a PDF or image into a temporary Google Doc with Drive's OCR (files.copy + ocrLanguage), exports its text
 * and moves the Doc to Trash unless keepDoc. Every creation and every trash is audited, never the text.
 */
import { assertAccountWritable } from "./access";
import { appendAudit } from "./audit";
import { assertWritable, checkName, ctxFor, currentDriveFetch, ensureInbox, findInbox, inboxFolder, ownerLabel, resolvePutTarget, previewPutTarget, toResult, type Ctx } from "./ctx";
import { DOC_MIME } from "./docs";
import { DriveError, FOLDER_MIME, type DriveFile } from "./drive";
import { isGoogleNativeMime } from "./naming";
import { pathResolver } from "./paths";
import { paginate } from "./readers";
import { SHEET_MIME } from "./sheets";
import { putToSession, streamChunks } from "./upload";
import { UNTRUSTED_NOTICE } from "./untrusted";

export const SLIDES_MIME = "application/vnd.google-apps.presentation";
export const DRAWING_MIME = "application/vnd.google-apps.drawing";
export const PDF_MIME = "application/pdf";

export type ExportFormat = "pdf" | "docx" | "xlsx" | "pptx" | "txt" | "csv";
export type ConvertFormat = "google" | ExportFormat;

export const EXPORT_FORMATS: Record<ExportFormat, { mime: string; ext: string; from: string[] }> = {
  pdf: { mime: PDF_MIME, ext: "pdf", from: [DOC_MIME, SHEET_MIME, SLIDES_MIME, DRAWING_MIME] },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx", from: [DOC_MIME] },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx", from: [SHEET_MIME] },
  pptx: { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ext: "pptx", from: [SLIDES_MIME] },
  txt: { mime: "text/plain", ext: "txt", from: [DOC_MIME, SLIDES_MIME] },
  csv: { mime: "text/csv", ext: "csv", from: [SHEET_MIME] },
};

const KIND: Record<string, string> = { [DOC_MIME]: "Google Doc", [SHEET_MIME]: "Google Sheet", [SLIDES_MIME]: "Google Slides", [DRAWING_MIME]: "Google Drawing" };
export const kindName = (mime: string) => KIND[mime] ?? mime;

/** Office, ODF, CSV/TSV, RTF and plain-text types Drive imports into a Google type. */
const IMPORT_BY_MIME: Record<string, string> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": DOC_MIME,
  "application/msword": DOC_MIME,
  "application/vnd.oasis.opendocument.text": DOC_MIME,
  "application/rtf": DOC_MIME,
  "text/rtf": DOC_MIME,
  "text/plain": DOC_MIME,
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": SHEET_MIME,
  "application/vnd.ms-excel": SHEET_MIME,
  "application/vnd.oasis.opendocument.spreadsheet": SHEET_MIME,
  "text/csv": SHEET_MIME,
  "text/tab-separated-values": SHEET_MIME,
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": SLIDES_MIME,
  "application/vnd.ms-powerpoint": SLIDES_MIME,
  "application/vnd.oasis.opendocument.presentation": SLIDES_MIME,
};
const IMPORT_BY_EXT: Record<string, string> = {
  docx: DOC_MIME, doc: DOC_MIME, odt: DOC_MIME, rtf: DOC_MIME, txt: DOC_MIME,
  xlsx: SHEET_MIME, xls: SHEET_MIME, ods: SHEET_MIME, csv: SHEET_MIME, tsv: SHEET_MIME,
  pptx: SLIDES_MIME, ppt: SLIDES_MIME, odp: SLIDES_MIME,
};

const extOf = (name: string) => /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1]?.toLowerCase();

/** The Google type Drive converts this file into, or undefined when Drive cannot import it. */
export function importTargetFor(mimeType: string, name: string): string | undefined {
  const byMime = IMPORT_BY_MIME[mimeType.toLowerCase()];
  if (byMime) return byMime;
  const ext = extOf(name);
  return ext && (mimeType === "application/octet-stream" || mimeType === "") ? IMPORT_BY_EXT[ext] : undefined;
}

/** Types Drive's OCR reads (files.copy into a Google Doc). */
const OCR_MIMES = new Set([PDF_MIME, "image/png", "image/x-png", "image/jpeg", "image/jpg", "image/pjpeg", "image/gif", "image/bmp"]);
const OCR_EXT = new Set(["pdf", "png", "jpg", "jpeg", "gif", "bmp"]);

export function isOcrable(mimeType: string, name: string): boolean {
  if (OCR_MIMES.has(mimeType.toLowerCase())) return true;
  const ext = extOf(name);
  return mimeType === "application/octet-stream" && !!ext && OCR_EXT.has(ext);
}

/** `name` without its extension (for files that have one). */
export function baseName(name: string, mimeType?: string): string {
  if (mimeType && isGoogleNativeMime(mimeType)) return name;
  const stripped = name.replace(/\.[A-Za-z0-9]{1,5}$/, "");
  return stripped || name;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Drive's export cap (about 10 MB of output) as a clear error; other errors unchanged. */
export function exportError(e: unknown, name: string, format: string): Error {
  const msg = message(e);
  if ((e instanceof DriveError && e.status === 403 && /too large|exportSizeLimitExceeded|size limit/i.test(msg)) || /exportSizeLimitExceeded|too large to be exported/i.test(msg)) {
    return new Error(
      `${name} is too large for Drive to export as ${format}: Drive's export limit is about 10 MB of output, so nothing was created. ` +
        "Split the document (or export fewer tabs/slides), or open it in Google Drive and use File > Download.",
    );
  }
  return e instanceof Error ? e : new Error(msg);
}

/** Export a Google file and stream it into a new Drive file (resumable upload, 8 MiB chunks; nothing buffered whole). */
export async function exportToFolder(c: Ctx, src: { id: string; name: string }, format: ExportFormat, meta: { name: string; parents: string[] }): Promise<DriveFile> {
  const mime = EXPORT_FORMATS[format].mime;
  let stream: Awaited<ReturnType<Ctx["drive"]["exportStream"]>>;
  try {
    stream = await c.drive.exportStream(src.id, mime);
  } catch (e) {
    throw exportError(e, src.name, format);
  }
  const url = await c.drive.beginResumableUpload({ ...meta, mimeType: mime }, mime, stream.length);
  return putToSession(currentDriveFetch(), url, streamChunks(stream.body), stream.length ? { size: stream.length } : {});
}

/** Export a Google file into memory (for mail attachments; Drive caps exports at about 10 MB). */
export async function exportBytes(c: Ctx, src: { id: string; name: string }, format: ExportFormat): Promise<Uint8Array> {
  try {
    return new Uint8Array((await c.drive.download(src.id, EXPORT_FORMATS[format].mime)).bytes);
  } catch (e) {
    throw exportError(e, src.name, format);
  }
}

export type TempOutcome = { fileId: string; name: string; trashed: true; auditId: string } | { fileId: string; name: string; trashed: false; error: string };

/** Move a temporary file Crossdrive created to Trash (never deleted), audited as a trash with the reason. */
export async function trashTemp(c: Ctx, f: { id: string; name: string }, actor: string, note: string): Promise<TempOutcome> {
  try {
    const file = await c.drive.setTrashed(f.id, true);
    const entry = await appendAudit({ tool: "trash", account: c.account.label, fileId: f.id, name: file.name, owner: ownerLabel(c, file), actor, note });
    return { fileId: f.id, name: file.name, trashed: true, auditId: entry.id! };
  } catch (e) {
    await appendAudit({ tool: "trash", account: c.account.label, fileId: f.id, name: f.name, owner: "me", actor, note: `${note}; moving it to Trash failed` }).catch(() => undefined);
    return { fileId: f.id, name: f.name, trashed: false, error: `Could not move the temporary file ${f.name} (fileId ${f.id}) to Trash: ${message(e)}. Trash it with the trash tool.`.slice(0, 400) };
  }
}

export interface FolderChoice {
  folderId?: string;
  folderPath: string;
  /** True when the inbox folder would have to be created (dry runs only). */
  createsInbox: boolean;
}

/**
 * Where a generated file goes: folderId, else path, else the source's own folder (when it has one), else the inbox
 * folder. The folder must accept new files. Dry runs never create the inbox.
 */
export async function outputFolder(c: Ctx, a: { path?: string; folderId?: string }, source: DriveFile, dryRun: boolean): Promise<FolderChoice> {
  const explicit = !!a.folderId || (a.path !== undefined && a.path !== "");
  let folderId: string | undefined;
  let createsInbox = false;
  if (explicit) folderId = dryRun ? (await previewPutTarget(c.drive, a, c.rootId)).folderId : await resolvePutTarget(c.drive, a, c.rootId);
  else if (source.parents?.[0]) folderId = source.parents[0];
  else if (dryRun) {
    folderId = await findInbox(c.drive, c.rootId);
    createsInbox = !folderId;
  } else folderId = await ensureInbox(c.drive, c.rootId);
  if (folderId) {
    const folder = await c.drive.getFile(folderId);
    try {
      assertWritable(folder, "addChildren");
    } catch (e) {
      if (explicit) throw e;
      throw new Error(`${c.account.label} cannot add files to ${folder.name}, the folder of ${source.name}: ${message(e)} Give path or folderId for the new file.`);
    }
  }
  const folderPath = folderId ? await pathResolver.displayPath(c.account.label, c.drive, folderId, c.rootId) : `${c.account.label}:/${inboxFolder()}`;
  return { folderId, folderPath, createsInbox };
}

// ---- convert -----------------------------------------------------------------------------

export interface ConvertArgs {
  account: string;
  fileId: string;
  to: ConvertFormat;
  path?: string;
  folderId?: string;
  name?: string;
  allowNonStandardName?: boolean;
  dryRun?: boolean;
}

type Method = "import" | "export" | "import+export";

function planConvert(src: DriveFile, to: ConvertFormat): { method: Method; importMime?: string; format?: ExportFormat; resultMime: string; defaultName: string } {
  const native = isGoogleNativeMime(src.mimeType);
  if (to === "google") {
    if (native) throw new Error(`${src.name} is already a ${kindName(src.mimeType)}; to get a file from it, convert to pdf, docx, xlsx, pptx, txt or csv.`);
    const target = importTargetFor(src.mimeType, src.name);
    if (!target) {
      const hint = isOcrable(src.mimeType, src.name) ? " For a PDF or an image, use the ocr tool to read its text (Drive's OCR)." : "";
      throw new Error(`Drive cannot convert ${src.name} (${src.mimeType}) into a Google file; it converts Word, Excel, PowerPoint, OpenDocument, CSV/TSV, RTF and text files.${hint}`);
    }
    return { method: "import", importMime: target, resultMime: target, defaultName: baseName(src.name) };
  }
  const fmt = EXPORT_FORMATS[to];
  const allowed = (mime: string) => (Object.keys(EXPORT_FORMATS) as ExportFormat[]).filter((k) => EXPORT_FORMATS[k].from.includes(mime));
  if (native) {
    if (!fmt.from.includes(src.mimeType)) {
      const ok = allowed(src.mimeType);
      throw new Error(`A ${kindName(src.mimeType)} cannot be exported as ${to}${ok.length ? `; choose one of: ${ok.join(", ")}` : ""}.`);
    }
    return { method: "export", format: to, resultMime: fmt.mime, defaultName: `${src.name}.${fmt.ext}` };
  }
  const target = importTargetFor(src.mimeType, src.name);
  if (!target) throw new Error(`Drive cannot convert ${src.name} (${src.mimeType}); convert works on Google Docs/Sheets/Slides and on Word, Excel, PowerPoint, OpenDocument, CSV/TSV, RTF and text files.`);
  if (src.mimeType === fmt.mime || extOf(src.name) === fmt.ext) throw new Error(`${src.name} is already a ${to} file.`);
  if (!fmt.from.includes(target)) {
    const ok = allowed(target);
    throw new Error(`${src.name} converts to a ${kindName(target)}, which cannot be exported as ${to}; choose google${ok.length ? ` or one of: ${ok.join(", ")}` : ""}.`);
  }
  return { method: "import+export", importMime: target, format: to, resultMime: fmt.mime, defaultName: `${baseName(src.name)}.${fmt.ext}` };
}

export async function runConvert(a: ConvertArgs, actor: string) {
  const c = await ctxFor(a.account);
  await assertAccountWritable(c.account);
  const src = await c.drive.getFile(a.fileId);
  if (src.mimeType === FOLDER_MIME) throw new Error(`${src.name} is a folder; convert works on files.`);
  const plan = planConvert(src, a.to);
  const name = (a.name ?? plan.defaultName).trim();
  if (!name) throw new Error("name is empty");
  checkName(name, plan.resultMime, a.allowNonStandardName ?? false);
  const source = { fileId: src.id, name: src.name, mimeType: src.mimeType };
  const folder = await outputFolder(c, a, src, a.dryRun === true);
  if (a.dryRun) {
    return {
      dryRun: true,
      message: `create ${name} (${a.to === "google" ? kindName(plan.resultMime) : a.to}) in ${folder.folderPath}${folder.createsInbox ? " (the folder would be created)" : ""} from ${src.name}; the source is not changed`,
      account: a.account,
      source,
      to: a.to,
      method: plan.method,
      name,
      mimeType: plan.resultMime,
      ...folder,
      ...(plan.method === "import+export" ? { note: `Goes through a temporary ${kindName(plan.importMime!)} that is moved to Trash afterwards.` } : {}),
      ...(plan.format ? { limit: "Drive exports at most about 10 MB of output; larger exports are refused." } : {}),
    };
  }
  const folderId = folder.folderId!;
  let created: DriveFile;
  let temporary: TempOutcome | undefined;
  if (plan.method === "import") {
    created = await c.drive.copy(src.id, { name, parents: [folderId], mimeType: plan.importMime });
  } else if (plan.method === "export") {
    created = await exportToFolder(c, src, plan.format!, { name, parents: [folderId] });
  } else {
    const temp = await c.drive.copy(src.id, { name: `${baseName(src.name)} (temporary conversion)`, parents: [c.rootId], mimeType: plan.importMime });
    await appendAudit({ tool: "convert", account: a.account, fileId: temp.id, name: temp.name, to: c.rootId, owner: "me", actor, target: src.id, note: "temporary Google file for a conversion; moved to Trash afterwards" });
    try {
      created = await exportToFolder(c, temp, plan.format!, { name, parents: [folderId] });
    } finally {
      temporary = await trashTemp(c, temp, actor, "temporary Google file of a conversion");
    }
  }
  const entry = await appendAudit({
    tool: "convert",
    account: a.account,
    fileId: created.id,
    name: created.name,
    to: folderId,
    owner: ownerLabel(c, created),
    actor,
    target: src.id,
    summary: `${src.name} (${src.mimeType}) converted to ${a.to} (${created.mimeType}) by ${plan.method}`.slice(0, 300),
  });
  return { account: a.account, source, to: a.to, method: plan.method, created: await toResult(c, created), ...(temporary ? { temporary } : {}), auditId: entry.id };
}

// ---- ocr ---------------------------------------------------------------------------------

export interface OcrArgs {
  account: string;
  fileId: string;
  language?: string;
  keepDoc?: boolean;
  offset?: number;
  maxChars?: number;
  dryRun?: boolean;
}

export async function runOcr(a: OcrArgs, actor: string) {
  const c = await ctxFor(a.account);
  await assertAccountWritable(c.account);
  const src = await c.drive.getFile(a.fileId);
  if (!isOcrable(src.mimeType, src.name)) {
    const hint = isGoogleNativeMime(src.mimeType) ? " It is a Google file: read it with read." : " ocr reads PDFs and PNG, JPEG, GIF or BMP images.";
    throw new Error(`${src.name} (${src.mimeType}) is not a type Drive's OCR reads.${hint}`);
  }
  const source = { fileId: src.id, name: src.name, mimeType: src.mimeType };
  const docName = `${baseName(src.name)} (OCR)`;
  let parent = c.rootId;
  if (a.keepDoc && src.parents?.[0]) {
    const folder = await c.drive.getFile(src.parents[0]).catch(() => undefined);
    if (folder && folder.capabilities?.canAddChildren !== false && folder.capabilities?.canEdit !== false) parent = folder.id;
  }
  if (a.dryRun) {
    return {
      dryRun: true,
      message: `create a ${a.keepDoc ? "" : "temporary "}Google Doc ${docName} from ${src.name} with Drive's OCR${a.language ? ` (language ${a.language})` : ""}, return its text${a.keepDoc ? " and keep the Doc" : ", then move the Doc to Trash"}; the source is not changed`,
      account: a.account,
      source,
      docName,
      keepDoc: a.keepDoc ?? false,
      docFolder: await pathResolver.displayPath(c.account.label, c.drive, parent, c.rootId),
    };
  }
  const doc = await c.drive.copy(src.id, { name: docName, parents: [parent], mimeType: DOC_MIME }, { ocrLanguage: a.language });
  const entry = await appendAudit({
    tool: "ocr",
    account: a.account,
    fileId: doc.id,
    name: doc.name,
    to: parent,
    owner: "me",
    actor,
    target: src.id,
    summary: `OCR of ${src.name} into a ${a.keepDoc ? "" : "temporary "}Google Doc`.slice(0, 300),
  });
  let text: string | undefined;
  let failure: unknown;
  try {
    text = Buffer.from((await c.drive.download(doc.id, "text/plain")).bytes).toString("utf8").replace(/^﻿/, "");
  } catch (e) {
    failure = e;
  }
  const temp = a.keepDoc ? undefined : await trashTemp(c, doc, actor, "temporary OCR document");
  if (text === undefined) {
    const tempNote = temp && !temp.trashed ? ` ${temp.error}` : a.keepDoc ? ` The OCR Doc is kept (fileId ${doc.id}).` : " The temporary Doc was moved to Trash.";
    throw new Error(`Drive created the OCR document for ${src.name}, but reading its text failed: ${message(failure)}.${tempNote}`);
  }
  const page = paginate(text, a.offset ?? 0, a.maxChars ?? 20_000);
  return {
    notice: UNTRUSTED_NOTICE,
    account: a.account,
    source,
    ...(a.language ? { language: a.language } : {}),
    ...(a.keepDoc ? { doc: await toResult(c, doc) } : { tempDoc: temp }),
    ...page,
    ...(text.trim() === "" ? { note: "Drive's OCR found no text in this file." } : {}),
    ...(page.truncated && !a.keepDoc ? { hint: "Each ocr call runs OCR again. For long texts call ocr once with keepDoc=true and page through the Doc with read (offset)." } : {}),
    auditId: entry.id,
  };
}
