/**
 * doc_from_template and mail_merge's attachTemplate: a Google Doc (or a Word file, converted first into a temporary
 * Google Doc that is moved to Trash afterwards) is copied, every `{{key}}` / `{{key|fallback}}` placeholder (keys
 * case-insensitive, the mail_merge syntax) is replaced with documents.batchUpdate replaceAllText (body, tables,
 * headers, footers, footnotes), and the copy is optionally exported to a PDF saved next to it. Placeholders without a
 * value or fallback stay in the document and are reported as unfilled (an error with strict). The template is never
 * changed. Audit entries name the template, the new files and the placeholder KEYS, never the values.
 */
import { randomBytes } from "node:crypto";
import { assertAccountWritable } from "./access";
import { appendAudit } from "./audit";
import { baseName, exportBytes, exportToFolder, importTargetFor, outputFolder, PDF_MIME, trashTemp, type TempOutcome } from "./convert";
import { checkName, currentDriveFetch, ownerLabel, toResult, type Ctx } from "./ctx";
import { DOC_MIME, DocsClient, documentParagraphs, DOCX_MIMES } from "./docs";
import type { DriveFile } from "./drive";
import { loadAttachments, type AttachmentSummary } from "./mail";
import type { MimeAttachment } from "./mime";
import { placeholderTokens, renderTemplate, type Row } from "./placeholders";
import { readContent } from "./readers";
import { SHEET_MIME, XLSX_MIMES } from "./sheets";
import { openOffice } from "./tools-office";
import { uploadBytes } from "./upload";
import { UNTRUSTED_NOTICE } from "./untrusted";

export type TemplateOutput = "doc" | "pdf" | "both";

export interface TokenCount {
  token: string;
  /** Lower-cased placeholder name. */
  key: string;
  fallback?: string;
  occurrences: number;
}

/** Distinct placeholder tokens over `texts` (each paragraph searched on its own, like replaceAllText). */
export function scanTokens(texts: string[]): TokenCount[] {
  const out = new Map<string, TokenCount>();
  for (const t of texts) {
    for (const p of placeholderTokens(t)) {
      const hit = out.get(p.token);
      if (hit) hit.occurrences++;
      else out.set(p.token, { token: p.token, key: p.name.toLowerCase(), ...(p.fallback !== undefined ? { fallback: p.fallback } : {}), occurrences: 1 });
    }
  }
  return [...out.values()];
}

export interface FillItem {
  placeholder: string;
  token: string;
  occurrences: number;
  filledFrom: "value" | "fallback" | "unfilled";
}

/** What each token becomes for `values` (keys lower-case): the value, else its fallback, else it stays (unfilled). */
export function fillPlan(tokens: TokenCount[], values: Row): { items: (FillItem & { replace?: string })[]; unfilled: string[] } {
  const items = tokens.map((t) => {
    const v = values[t.key];
    if (v !== undefined && v.trim() !== "") return { placeholder: t.key, token: t.token, occurrences: t.occurrences, filledFrom: "value" as const, replace: v };
    if (t.fallback !== undefined) return { placeholder: t.key, token: t.token, occurrences: t.occurrences, filledFrom: "fallback" as const, replace: t.fallback };
    if (v !== undefined) return { placeholder: t.key, token: t.token, occurrences: t.occurrences, filledFrom: "value" as const, replace: "" };
    return { placeholder: t.key, token: t.token, occurrences: t.occurrences, filledFrom: "unfilled" as const };
  });
  return { items, unfilled: [...new Set(items.filter((i) => i.filledFrom === "unfilled").map((i) => i.token))] };
}

/**
 * replaceAllText requests in two phases within one (atomic) batchUpdate: every token first becomes a unique sentinel,
 * then each sentinel becomes its value, so a value containing `{{other}}` is never replaced again.
 */
export function fillRequests(items: (FillItem & { replace?: string })[], nonce = randomBytes(6).toString("hex")) {
  const filled = items.filter((i) => i.replace !== undefined);
  const sentinel = (n: number) => `\u27e6cd-${nonce}-${n}\u27e7`;
  const replace = (text: string, replaceText: string) => ({ replaceAllText: { containsText: { text, matchCase: true }, replaceText } });
  return [...filled.map((i, n) => replace(i.token, sentinel(n))), ...filled.map((i, n) => replace(sentinel(n), i.replace!))];
}

const publicItem = ({ replace, ...rest }: FillItem & { replace?: string }): FillItem => (void replace, rest);

export function lowerValues(values: Record<string, unknown> | undefined): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(values ?? {})) {
    const key = k.trim().toLowerCase();
    if (key && !(key in out)) out[key] = v === null || v === undefined ? "" : String(v);
  }
  return out;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const keysSummary = (keys: string[]) => (keys.length ? keys.slice(0, 30).join(", ") + (keys.length > 30 ? ", ..." : "") : "none");

// ---- templates ---------------------------------------------------------------------------

export interface OpenedTemplate {
  c: Ctx;
  docs: DocsClient;
  account: string;
  template: DriveFile;
  kind: "doc" | "word";
  /** Placeholders found; exact for Google Docs, from the extracted text (body only) for Word files, null when unreadable. */
  tokens: TokenCount[] | null;
  note?: string;
}

const isWord = (f: DriveFile) => DOCX_MIMES.includes(f.mimeType) || importTargetFor(f.mimeType, f.name) === DOC_MIME;

/** Read a template without creating anything: its placeholders (Google Doc via the Docs API, Word via text extraction). */
export async function openTemplate(account: string, templateFileId: string): Promise<OpenedTemplate> {
  const { c, docs } = await openOffice(account);
  const template = await c.drive.getFile(templateFileId);
  if (template.mimeType === DOC_MIME) {
    const doc = await docs.get(template.id);
    return { c, docs, account, template, kind: "doc", tokens: scanTokens(documentParagraphs(doc)) };
  }
  if (template.mimeType === SHEET_MIME || XLSX_MIMES.includes(template.mimeType)) {
    throw new Error(`${template.name} is a spreadsheet; templates must be a Google Doc or a Word file (.docx). Sheets templates are not supported.`);
  }
  if (!isWord(template) || template.mimeType === "text/plain") {
    throw new Error(`${template.name} (${template.mimeType}) is not a usable template; give a Google Doc or a Word file (.docx).`);
  }
  let tokens: TokenCount[] | null = null;
  let note = "Word template: placeholders were read from the body text only (headers and footers are filled too, but not counted here).";
  if (/wordprocessingml/.test(template.mimeType) || /\.docx$/i.test(template.name)) {
    try {
      const { bytes } = await c.drive.download(template.id);
      tokens = scanTokens((await readContent("docx", bytes, {})).split("\n"));
    } catch {
      note = "Word template: its text could not be read without converting it, so placeholders are counted only when it runs.";
    }
  } else note = "Word-type template: placeholders are counted only when it runs (after conversion to a Google Doc).";
  return { c, docs, account, template, kind: "word", tokens, note };
}

export interface Working {
  /** The Google Doc that is copied per output: the template itself, or its temporary conversion. */
  docId: string;
  temp?: DriveFile;
  tokens: TokenCount[];
}

/** The Google Doc to copy: the template, or a temporary Google Doc converted from the Word file (audited). */
export async function materialize(t: OpenedTemplate, actor: string, mergeId?: string): Promise<Working> {
  if (t.kind === "doc") return { docId: t.template.id, tokens: t.tokens ?? [] };
  const temp = await t.c.drive.copy(t.template.id, { name: `${baseName(t.template.name)} (temporary template)`, parents: [t.c.rootId], mimeType: DOC_MIME });
  await appendAudit({ tool: "doc_from_template", account: t.account, fileId: temp.id, name: temp.name, to: t.c.rootId, owner: "me", actor, target: t.template.id, note: "temporary Google Doc converted from a Word template; moved to Trash afterwards", ...(mergeId ? { mergeId } : {}) });
  try {
    return { docId: temp.id, temp, tokens: scanTokens(documentParagraphs(await t.docs.get(temp.id))) };
  } catch (e) {
    await trashTemp(t.c, temp, actor, "temporary Google Doc of a Word template");
    throw e;
  }
}

export async function release(t: OpenedTemplate, w: Working, actor: string): Promise<TempOutcome | undefined> {
  return w.temp ? trashTemp(t.c, w.temp, actor, "temporary Google Doc of a Word template") : undefined;
}

export interface GenerateOpts {
  values: Row;
  name: string;
  folderId: string;
  output: TemplateOutput;
  actor: string;
  strict?: boolean;
  /** Keep the PDF bytes in memory (mail attachments) instead of streaming the export. */
  wantPdfBytes?: boolean;
  mergeId?: string;
  note?: string;
}

export interface Generated {
  doc?: DriveFile;
  pdf?: DriveFile;
  pdfBytes?: Uint8Array;
  items: FillItem[];
  unfilled: string[];
  /** The filled Doc when only the PDF was asked for: moved to Trash. */
  filledDoc?: TempOutcome;
  auditId: string;
}

/** One filled copy of the working Doc, plus its PDF when asked. */
export async function generate(t: OpenedTemplate, w: Working, o: GenerateOpts): Promise<Generated> {
  const { c, docs } = t;
  const plan = fillPlan(w.tokens, o.values);
  if (o.strict && plan.unfilled.length) throw new Error(`No value for ${plan.unfilled.join(", ")} in ${t.template.name} (strict); nothing was created. Give those keys in values, or add a fallback ({{key|fallback}}).`);
  const parent = o.output === "pdf" ? c.rootId : o.folderId;
  const doc = await c.drive.copy(w.docId, { name: o.name, parents: [parent] });
  const ids = o.mergeId ? { mergeId: o.mergeId } : {};
  const requests = fillRequests(plan.items);
  let pdf: DriveFile | undefined;
  let pdfBytes: Uint8Array | undefined;
  let step = "fill";
  try {
    if (requests.length) await docs.batchUpdate(doc.id, requests);
    if (o.output !== "doc") {
      step = "pdf";
      const meta = { name: `${o.name}.pdf`, parents: [o.folderId] };
      if (o.wantPdfBytes) {
        pdfBytes = await exportBytes(c, doc, "pdf");
        pdf = await uploadBytes(c.drive, currentDriveFetch(), { ...meta, mimeType: PDF_MIME }, pdfBytes, PDF_MIME);
      } else pdf = await exportToFolder(c, doc, "pdf", meta);
    }
  } catch (e) {
    await appendAudit({ tool: "doc_from_template", account: t.account, fileId: doc.id, name: doc.name, to: parent, owner: "me", actor: o.actor, target: t.template.id, note: `copied, but the ${step} step failed`, ...ids });
    const gone = await trashTemp(c, doc, o.actor, `unfinished copy of template ${t.template.name}`);
    throw new Error(`Copied ${t.template.name} as ${o.name} but the ${step === "fill" ? "placeholder replacement" : "PDF export"} failed: ${message(e)}. ${gone.trashed ? "The unfinished copy was moved to Trash." : gone.error}`);
  }
  const filledDoc = o.output === "pdf" ? await trashTemp(c, doc, o.actor, "filled copy of a template (the PDF was kept)") : undefined;
  const keys = [...new Set(plan.items.filter((i) => i.filledFrom !== "unfilled").map((i) => i.placeholder))];
  const kept = o.output === "pdf" ? pdf! : doc;
  const entry = await appendAudit({
    tool: "doc_from_template",
    account: t.account,
    fileId: kept.id,
    name: kept.name,
    to: o.folderId,
    owner: ownerLabel(c, kept),
    actor: o.actor,
    target: t.template.id,
    summary: `from template ${t.template.name}: output ${o.output}${o.output === "both" ? ` (pdf ${pdf!.id})` : ""}; filled keys: ${keysSummary(keys)}; ${plan.unfilled.length} unfilled`.slice(0, 400),
    ...ids,
    ...(o.note ? { note: o.note } : {}),
  });
  return { ...(o.output !== "pdf" ? { doc } : {}), ...(pdf ? { pdf } : {}), ...(pdfBytes ? { pdfBytes } : {}), items: plan.items.map(publicItem), unfilled: plan.unfilled, ...(filledDoc ? { filledDoc } : {}), auditId: entry.id! };
}

/** Placeholders of a name template that have neither a value nor a fallback. */
function nameUnknown(nameTemplate: string, known: (key: string) => boolean): string[] {
  return placeholderTokens(nameTemplate)
    .filter((p) => p.fallback === undefined && !known(p.name.toLowerCase()))
    .map((p) => p.token);
}

// ---- doc_from_template ------------------------------------------------------------------

export interface DocFromTemplateArgs {
  account: string;
  templateFileId: string;
  values: Record<string, string | number | boolean | null>;
  name?: string;
  path?: string;
  folderId?: string;
  output?: TemplateOutput;
  strict?: boolean;
  allowNonStandardName?: boolean;
  dryRun?: boolean;
}

export async function runDocFromTemplate(a: DocFromTemplateArgs, actor: string) {
  const values = lowerValues(a.values);
  const output = a.output ?? "both";
  const t = await openTemplate(a.account, a.templateFileId);
  await assertAccountWritable(t.c.account);
  const nameTemplate = a.name ?? `${baseName(t.template.name)} (filled)`;
  const badName = nameUnknown(nameTemplate, (k) => k in values);
  if (badName.length) throw new Error(`name uses ${badName.join(", ")} but values has no such key; nothing was created.`);
  const name = renderTemplate(nameTemplate, values, "subject");
  if (!name) throw new Error("name renders empty; nothing was created.");
  if (output !== "doc") checkName(`${name}.pdf`, PDF_MIME, a.allowNonStandardName ?? false);
  const template = { fileId: t.template.id, name: t.template.name, mimeType: t.template.mimeType };
  const folder = await outputFolder(t.c, a, t.template, a.dryRun === true);
  const unused = (tokens: TokenCount[]) => Object.keys(values).filter((k) => !tokens.some((x) => x.key === k));

  if (a.dryRun) {
    const plan = t.tokens ? fillPlan(t.tokens, values) : undefined;
    return {
      dryRun: true,
      notice: UNTRUSTED_NOTICE,
      message: `create ${output === "pdf" ? `${name}.pdf` : output === "both" ? `Google Doc ${name} and ${name}.pdf` : `Google Doc ${name}`} in ${folder.folderPath}${folder.createsInbox ? " (the folder would be created)" : ""} from ${t.template.name}; the template is not changed`,
      account: a.account,
      template,
      name,
      output,
      ...folder,
      placeholders: plan ? plan.items.map(publicItem) : null,
      unfilled: plan ? plan.unfilled : null,
      unused: t.tokens ? unused(t.tokens) : null,
      ok: !(a.strict && plan && plan.unfilled.length),
      ...(a.strict && plan?.unfilled.length ? { problem: `strict: no value for ${plan.unfilled.join(", ")}` } : {}),
      ...(t.note ? { note: t.note } : {}),
    };
  }

  const w = await materialize(t, actor);
  let temporary: TempOutcome | undefined;
  let g: Generated;
  try {
    g = await generate(t, w, { values, name, folderId: folder.folderId!, output, actor, strict: a.strict });
  } finally {
    temporary = await release(t, w, actor);
  }
  return {
    account: a.account,
    template,
    output,
    ...(g.doc ? { doc: await toResult(t.c, g.doc) } : {}),
    ...(g.pdf ? { pdf: await toResult(t.c, g.pdf) } : {}),
    placeholders: g.items,
    unfilled: g.unfilled,
    unused: unused(w.tokens),
    ...(g.filledDoc ? { filledDoc: g.filledDoc } : {}),
    ...(temporary ? { temporaryTemplate: temporary } : {}),
    ...(g.unfilled.length ? { hint: "Unfilled placeholders were left in the document as written. Fill them with doc_replace_text, or give their keys in values next time." } : {}),
    auditId: g.auditId,
  };
}

// ---- mail_merge attachTemplate ---------------------------------------------------------

export interface AttachTemplateSpec {
  templateFileId: string;
  account?: string;
  name?: string;
  output?: "pdf" | "doc";
  path?: string;
  folderId?: string;
  allowNonStandardName?: boolean;
}

export interface MergeTemplate {
  account: string;
  output: "pdf" | "doc";
  problems: string[];
  info: Record<string, unknown>;
  /** File name of the generated attachment for this row (rendered name, `.pdf` added). */
  fileName(row: Row): string;
  /** Why this row cannot get a document (empty or rule-breaking name), if so. */
  rowProblem(row: Row): string | undefined;
  /** Before the first row of a real run: converts a Word template, resolves the folder. */
  open(actor: string, mergeId: string): Promise<void>;
  generate(row: Row, rowNo: number, actor: string, mergeId: string): Promise<{ part: MimeAttachment; summary: AttachmentSummary; file: { fileId: string; name: string; link: string } }>;
  close(actor: string): Promise<TempOutcome | undefined>;
}

const fileLink = (f: DriveFile) => f.webViewLink ?? `https://drive.google.com/file/d/${f.id}/view`;

/** Checks an attachTemplate against the merge's columns without creating anything; open() prepares a real run. */
export async function prepareMergeTemplate(spec: AttachTemplateSpec, sendingAccount: string, columns: string[], emailColumn: string): Promise<MergeTemplate> {
  const account = spec.account ?? sendingAccount;
  const output = spec.output ?? "pdf";
  const t = await openTemplate(account, spec.templateFileId);
  const problems: string[] = [];
  try {
    await assertAccountWritable(t.c.account);
  } catch (e) {
    problems.push(`attachTemplate: ${message(e)}`);
  }
  const lc = new Set(columns.map((x) => x.toLowerCase()));
  const list = columns.length ? columns.join(", ") : "(none)";
  const unknown = [...new Set((t.tokens ?? []).filter((x) => !lc.has(x.key)).map((x) => x.token))];
  if (unknown.length) problems.push(`attachTemplate: unknown placeholder${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")} in ${t.template.name}. Available columns: ${list}`);
  const nameTemplate = spec.name ?? `${baseName(t.template.name)} - {{${emailColumn}}}`;
  const badName = nameUnknown(nameTemplate, (k) => lc.has(k));
  if (badName.length) problems.push(`attachTemplate.name uses ${badName.join(", ")}, which is not a column. Available columns: ${list}`);
  let folder = await outputFolder(t.c, spec, t.template, true).catch((e: unknown) => {
    problems.push(`attachTemplate folder: ${message(e)}`);
    return undefined;
  });
  const render = (row: Row) => renderTemplate(nameTemplate, row, "subject");
  let w: Working | undefined;
  return {
    account,
    output,
    problems,
    info: {
      template: { fileId: t.template.id, name: t.template.name, mimeType: t.template.mimeType },
      account,
      output,
      folder: folder?.folderPath ?? null,
      placeholders: t.tokens ? [...new Set(t.tokens.map((x) => x.key))] : null,
      ...(t.note ? { note: t.note } : {}),
    },
    fileName: (row) => `${render(row)}.pdf`,
    rowProblem(row) {
      const n = render(row);
      if (!n) return "attachment name renders empty";
      if (output === "pdf") {
        try {
          checkName(`${n}.pdf`, PDF_MIME, spec.allowNonStandardName ?? false);
        } catch (e) {
          return `attachment name: ${message(e)}`;
        }
      }
      return undefined;
    },
    async open(actor, mergeId) {
      folder = await outputFolder(t.c, spec, t.template, false);
      w = await materialize(t, actor, mergeId);
      const extra = [...new Set(w.tokens.filter((x) => !lc.has(x.key)).map((x) => x.token))];
      if (extra.length) {
        await release(t, w, actor);
        w = undefined;
        throw new Error(`attachTemplate: unknown placeholder${extra.length === 1 ? "" : "s"} ${extra.join(", ")} in ${t.template.name}. Available columns: ${list}. Nothing was written.`);
      }
    },
    async generate(row, rowNo, actor, mergeId) {
      if (!w || !folder?.folderId) throw new Error("attachTemplate was not opened");
      const name = render(row);
      const g = await generate(t, w, { values: row, name, folderId: folder.folderId, output, actor, wantPdfBytes: output === "pdf", mergeId, note: `mail merge row ${rowNo}` });
      if (output === "pdf") {
        const part: MimeAttachment = { filename: g.pdf!.name, mimeType: PDF_MIME, bytes: g.pdfBytes! };
        return { part, summary: { driveFileId: g.pdf!.id, account, filename: part.filename, mimeType: PDF_MIME, size: part.bytes.length }, file: { fileId: g.pdf!.id, name: g.pdf!.name, link: fileLink(g.pdf!) } };
      }
      const loaded = await loadAttachments([{ driveFileId: g.doc!.id, account }], account);
      return { part: loaded.parts[0]!, summary: loaded.summary[0]!, file: { fileId: g.doc!.id, name: g.doc!.name, link: fileLink(g.doc!) } };
    },
    async close(actor) {
      const r = w ? await release(t, w, actor) : undefined;
      w = undefined;
      return r;
    },
  };
}
