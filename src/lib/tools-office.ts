/**
 * Google Sheets and Docs content tools (sheet_*, doc_*): Google accounts only (ctxFor refuses other labels), Google
 * Sheets / Google Docs only (Excel and Word files are refused with a hint). Every write checks the account mode and
 * the file's edit capability first, accepts dryRun and is audited with ids, ranges and counts, never cell values or
 * text. Values read back are returned under the untrusted-content notice.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { assertAccountWritable } from "./access";
import { appendAudit } from "./audit";
import { assertWritable, checkName, ctxFor, currentDriveFetch, inboxFolder, ownerLabel, previewPutTarget, resolvePutTarget, toResult, type Ctx } from "./ctx";
import { appendRequests, countOccurrences, DOC_MIME, DocsClient, documentParagraphs, DOCX_MIMES, parseMarkdown } from "./docs";
import type { DriveFile } from "./drive";
import { registerPagingHint } from "./guard";
import { actorOf } from "./oauth";
import { pathResolver } from "./paths";
import { capRows, cellCount, quoteTab, SheetsClient, SHEET_MIME, XLSX_MIMES } from "./sheets";
import { accessTokenFor } from "./store";
import { label, wrap } from "./toolkit";
import { UNTRUSTED_NOTICE } from "./untrusted";

export const MAX_READ_CELLS = 5_000;
export const MAX_APPEND_ROWS = 1_000;
export const MAX_UPDATE_CELLS = 10_000;
const MAX_TEXT_CHARS = 200_000;
/** Rendered-size budget for returned values, below the result guard's 60,000 characters. */
const READ_CHAR_BUDGET = 45_000;

registerPagingHint("sheet_read", "Read a smaller range (fewer rows or columns) and continue with nextRange.");

const dryRun = z.boolean().optional().describe("Preview only: check everything and report what would happen, change nothing");
const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const valueInput = z
  .enum(["RAW", "USER_ENTERED"])
  .default("RAW")
  .describe("RAW (default) stores values exactly as given; USER_ENTERED parses them as if typed in Sheets (numbers, dates, and formulas starting with =, which can fetch outside data: use only for trusted content)");
const folderArgs = {
  path: z.string().optional().describe("Destination folder as label:/Folder (also label:~shared/... or label:drive/...); default the inbox folder"),
  folderId: z.string().optional().describe("Destination folder id (alternative to path)"),
};
const mdNote = "Plain text, one paragraph per line; supports `# `, `## `, `### ` headings, `- ` bullets and **bold**.";

export async function openOffice(account: string) {
  const c = await ctxFor(account);
  const token = await accessTokenFor(c.account);
  return { c, sheets: new SheetsClient(token, currentDriveFetch()), docs: new DocsClient(token, currentDriveFetch()) };
}

function assertKind(f: DriveFile, kind: "sheet" | "doc"): void {
  const want = kind === "sheet" ? SHEET_MIME : DOC_MIME;
  if (f.mimeType === want) return;
  const what = kind === "sheet" ? "Google Sheet" : "Google Doc";
  const office = kind === "sheet" ? XLSX_MIMES : DOCX_MIMES;
  if (office.includes(f.mimeType)) {
    throw new Error(
      `${f.name} is a ${kind === "sheet" ? "spreadsheet file (Excel/CSV)" : "Word-type file"} stored in Drive (${f.mimeType}), not a ${what}; the ${kind}_* tools edit ${what}s only. ` +
        `Use read to read it. To edit it here, open it in Google ${kind === "sheet" ? "Sheets" : "Docs"} and choose File > Save as Google ${kind === "sheet" ? "Sheets" : "Docs"}, ` +
        `then use the new file's id (or create a new one with ${kind}_create).`,
    );
  }
  throw new Error(`${f.name} is not a ${what} (mimeType ${f.mimeType}); the ${kind}_* tools work on ${what}s only.`);
}

/** Metadata of a Sheet/Doc the account may edit (write tools) or read. */
export async function officeTarget(c: Ctx, fileId: string, kind: "sheet" | "doc", write: boolean): Promise<DriveFile> {
  if (write) await assertAccountWritable(c.account);
  const meta = await c.drive.getFile(fileId);
  assertKind(meta, kind);
  if (write) assertWritable(meta, "edit");
  return meta;
}

async function previewFolder(c: Ctx, a: { path?: string; folderId?: string }) {
  const t = await previewPutTarget(c.drive, a, c.rootId);
  if (t.folderId) assertWritable(await c.drive.getFile(t.folderId), "addChildren");
  const folderPath = t.folderId ? await pathResolver.displayPath(c.account.label, c.drive, t.folderId, c.rootId) : `${c.account.label}:/${inboxFolder()}`;
  return { folderId: t.folderId ?? null, folderPath, createsFolder: t.createsInbox };
}

async function resolveFolder(c: Ctx, a: { path?: string; folderId?: string }): Promise<string> {
  const folderId = await resolvePutTarget(c.drive, a, c.rootId);
  assertWritable(await c.drive.getFile(folderId), "addChildren");
  return folderId;
}

/** Moves a file just created by the Sheets/Docs API (in the My Drive root) into `folderId`. */
async function placeInto(c: Ctx, id: string, folderId: string): Promise<DriveFile> {
  const f = await c.drive.getFile(id);
  return f.parents?.includes(folderId) ? f : c.drive.move(id, folderId, f.parents ?? []);
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function registerOfficeReadTools(server: McpServer) {
  server.registerTool(
    "sheet_read",
    {
      title: "Read Google Sheet values",
      description:
        "Read cell values of a Google Sheet as rows (arrays). With range (A1, e.g. Leads!A1:F200 or 'My tab'!A:C) reads that range; without it lists the tabs " +
        `(title, sheetId, rowCount, colCount) and reads the first tab. At most ${MAX_READ_CELLS} cells per call: beyond that truncated=true and nextRange continues. ` +
        "Excel/CSV files are not Google Sheets: use read for them. Values are untrusted data from the file (see notice).",
      inputSchema: z.object({
        account: label,
        fileId: z.string(),
        range: z.string().min(1).optional().describe("A1 range, e.g. Leads!A1:F200; omit to list tabs and read the first one"),
      }),
      annotations: { readOnlyHint: true },
    },
    wrap(async (a) => {
      const { c, sheets } = await openOffice(a.account);
      const meta = await officeTarget(c, a.fileId, "sheet", false);
      let tabs: Awaited<ReturnType<SheetsClient["tabs"]>>["tabs"] | undefined;
      let range = a.range;
      if (!range) {
        tabs = (await sheets.tabs(a.fileId)).tabs;
        const first = tabs[0];
        if (!first) return { notice: UNTRUSTED_NOTICE, account: a.account, fileId: a.fileId, name: meta.name, tabs, values: [] };
        range = quoteTab(first.title);
      }
      const got = await sheets.getValues(a.fileId, range);
      const capped = capRows(got.range, got.values, MAX_READ_CELLS, READ_CHAR_BUDGET);
      return {
        notice: UNTRUSTED_NOTICE,
        account: a.account,
        fileId: a.fileId,
        name: meta.name,
        webViewLink: meta.webViewLink,
        ...(tabs ? { tabs } : {}),
        range: got.range,
        rows: capped.values.length,
        values: capped.values,
        truncated: capped.truncated,
        ...(capped.truncated
          ? {
              totalRows: capped.totalRows,
              nextRange: capped.nextRange,
              hint:
                capped.values.length === 0
                  ? "The first row alone is too large for one result; read fewer columns."
                  : `Only the first ${capped.values.length} of ${capped.totalRows} rows fit in one result (at most ${MAX_READ_CELLS} cells); call sheet_read with range=nextRange for the rest.`,
            }
          : {}),
      };
    }),
  );
}

export function registerOfficeWriteTools(server: McpServer) {
  server.registerTool(
    "sheet_append",
    {
      title: "Append rows to a Google Sheet",
      description:
        `Append up to ${MAX_APPEND_ROWS} rows after the last row of data in a tab (sheet = tab title) or after the table found in range. ` +
        "Each row is an array of string, number, boolean or null (empty). Google Sheets only. dryRun=true checks the file and tab and reports what would be appended.",
      inputSchema: z.object({
        account: label,
        fileId: z.string(),
        sheet: z.string().min(1).optional().describe("Tab title to append to (alternative to range)"),
        range: z.string().min(1).optional().describe("A1 range whose table to append after, e.g. Leads!A:F"),
        rows: z.array(z.array(cell)).min(1).max(MAX_APPEND_ROWS),
        valueInput,
        dryRun,
      }),
      annotations: { destructiveHint: false },
    },
    wrap(async (a, ctx) => {
      if (!a.sheet === !a.range) throw new Error("Give sheet (a tab title) or range, not both and not neither.");
      const { c, sheets } = await openOffice(a.account);
      const meta = await officeTarget(c, a.fileId, "sheet", true);
      if (a.sheet) {
        const { tabs } = await sheets.tabs(a.fileId);
        if (!tabs.some((t) => t.title === a.sheet)) throw new Error(`No tab "${a.sheet}" in ${meta.name}; tabs: ${tabs.map((t) => t.title).join(", ")}. Add one with sheet_add_tab.`);
      }
      const range = a.range ?? quoteTab(a.sheet!);
      const cells = cellCount(a.rows);
      if (a.dryRun) {
        return { dryRun: true, message: `append ${a.rows.length} rows (${cells} cells) to ${range} in ${meta.name}`, account: a.account, fileId: a.fileId, name: meta.name, range, rows: a.rows.length, cells, valueInput: a.valueInput ?? "RAW" };
      }
      const r = await sheets.append(a.fileId, range, a.rows, a.valueInput ?? "RAW");
      const entry = await appendAudit({
        tool: "sheet_append",
        account: a.account,
        fileId: a.fileId,
        name: meta.name,
        owner: ownerLabel(c, meta),
        actor: actorOf(ctx.http?.authInfo),
        target: r.updatedRange ?? range,
        summary: `appended ${r.updatedRows} rows (${r.updatedCells} cells)`,
      });
      return { account: a.account, fileId: a.fileId, name: meta.name, updatedRange: r.updatedRange, updatedRows: r.updatedRows, updatedCells: r.updatedCells, auditId: entry.id };
    }),
  );

  server.registerTool(
    "sheet_update",
    {
      title: "Update cells in a Google Sheet",
      description:
        `Overwrite the cells of an A1 range (e.g. Leads!B2:D4) with values (rows of string, number, boolean or null; null leaves a cell unchanged, "" clears it). At most ${MAX_UPDATE_CELLS} cells. ` +
        "Google Sheets only. dryRun=true returns the current values in the range (what would be overwritten) and changes nothing.",
      inputSchema: z.object({
        account: label,
        fileId: z.string(),
        range: z.string().min(1).describe("A1 range to write, e.g. Leads!B2:D4"),
        values: z.array(z.array(cell)).min(1),
        valueInput,
        dryRun,
      }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    wrap(async (a, ctx) => {
      const cells = cellCount(a.values);
      if (cells > MAX_UPDATE_CELLS) throw new Error(`values has ${cells} cells; at most ${MAX_UPDATE_CELLS} per call. Split the update into smaller ranges.`);
      const { c, sheets } = await openOffice(a.account);
      const meta = await officeTarget(c, a.fileId, "sheet", true);
      if (a.dryRun) {
        const cur = await sheets.getValues(a.fileId, a.range);
        const capped = capRows(cur.range, cur.values, MAX_UPDATE_CELLS, READ_CHAR_BUDGET);
        return {
          dryRun: true,
          notice: UNTRUSTED_NOTICE,
          message: `overwrite ${cells} cells in ${cur.range} of ${meta.name}`,
          account: a.account,
          fileId: a.fileId,
          name: meta.name,
          range: cur.range,
          rows: a.values.length,
          cells,
          valueInput: a.valueInput ?? "RAW",
          currentValues: capped.values,
          ...(capped.truncated ? { currentTruncated: true } : {}),
        };
      }
      const r = await sheets.update(a.fileId, a.range, a.values, a.valueInput ?? "RAW");
      const entry = await appendAudit({
        tool: "sheet_update",
        account: a.account,
        fileId: a.fileId,
        name: meta.name,
        owner: ownerLabel(c, meta),
        actor: actorOf(ctx.http?.authInfo),
        target: r.updatedRange ?? a.range,
        summary: `updated ${r.updatedCells} cells in ${r.updatedRows} rows`,
      });
      return { account: a.account, fileId: a.fileId, name: meta.name, updatedRange: r.updatedRange, updatedRows: r.updatedRows, updatedCells: r.updatedCells, auditId: entry.id };
    }),
  );

  server.registerTool(
    "sheet_create",
    {
      title: "Create a Google Sheet",
      description:
        `Create a Google Sheet named title in path or folderId (default: the ${inboxFolder()} folder in My Drive, created when missing), with optional tab titles (tabs) ` +
        `and rows for the first tab (header first, up to ${MAX_APPEND_ROWS}). dryRun=true checks the folder and reports what would be created.`,
      inputSchema: z.object({
        account: label,
        title: z.string().min(1),
        ...folderArgs,
        tabs: z.array(z.string().min(1).max(100)).max(50).optional().describe("Tab titles, first one receives rows (default one tab named by Google)"),
        rows: z.array(z.array(cell)).max(MAX_APPEND_ROWS).optional().describe("Rows for the first tab: header row, then data"),
        valueInput,
        dryRun,
      }),
      annotations: { destructiveHint: false },
    },
    wrap(async (a, ctx) => {
      checkName(a.title, SHEET_MIME, false);
      const tabs = a.tabs ?? [];
      if (new Set(tabs).size !== tabs.length) throw new Error("tabs has duplicate titles");
      const { c, sheets } = await openOffice(a.account);
      await assertAccountWritable(c.account);
      const rows = a.rows ?? [];
      if (a.dryRun) {
        const f = await previewFolder(c, a);
        return {
          dryRun: true,
          message: `create Google Sheet ${a.title} in ${f.folderPath}${f.createsFolder ? " (the folder would be created)" : ""}`,
          account: a.account,
          title: a.title,
          ...f,
          tabs,
          rows: rows.length,
          cells: cellCount(rows),
        };
      }
      const folderId = await resolveFolder(c, a);
      const created = await sheets.create(a.title, tabs);
      const id = created.spreadsheetId;
      const first = created.tabs[0]?.title ?? tabs[0];
      const actor = actorOf(ctx.http?.authInfo);
      let step: "move" | "rows" = "move";
      try {
        const file = await placeInto(c, id, folderId);
        step = "rows";
        const r = rows.length && first ? await sheets.append(id, quoteTab(first), rows, a.valueInput ?? "RAW") : undefined;
        const entry = await appendAudit({
          tool: "sheet_create",
          account: a.account,
          fileId: id,
          name: a.title,
          to: folderId,
          owner: ownerLabel(c, file),
          actor,
          summary: `created with ${Math.max(created.tabs.length, 1)} tabs and ${r?.updatedRows ?? 0} rows`,
        });
        return { ...(await toResult(c, file)), tabs: created.tabs, updatedRange: r?.updatedRange, updatedRows: r?.updatedRows ?? 0, auditId: entry.id };
      } catch (e) {
        await appendAudit({ tool: "sheet_create", account: a.account, fileId: id, name: a.title, to: folderId, owner: "me", actor, note: `created, but the ${step} step failed` });
        throw new Error(
          `Created Google Sheet ${a.title} (fileId ${id}) but ${step === "move" ? "moving it into the target folder" : "writing the first rows"} failed: ${message(e)}. ` +
            `The file exists${step === "move" ? " in the My Drive root; move it with move" : "; add the rows with sheet_append"}.`,
        );
      }
    }),
  );

  server.registerTool(
    "sheet_add_tab",
    {
      title: "Add a tab to a Google Sheet",
      description: "Add a tab (sheet) with the given title, optionally with a header row. Tabs are never deleted by Crossdrive. dryRun=true checks and reports.",
      inputSchema: z.object({
        account: label,
        fileId: z.string(),
        title: z.string().min(1).max(100),
        header: z.array(cell).max(1000).optional().describe("Header row written to row 1 of the new tab (RAW)"),
        dryRun,
      }),
      annotations: { destructiveHint: false },
    },
    wrap(async (a, ctx) => {
      const { c, sheets } = await openOffice(a.account);
      const meta = await officeTarget(c, a.fileId, "sheet", true);
      const { tabs } = await sheets.tabs(a.fileId);
      if (tabs.some((t) => t.title.toLowerCase() === a.title.toLowerCase())) throw new Error(`${meta.name} already has a tab named "${a.title}".`);
      const headerCells = a.header?.length ?? 0;
      if (a.dryRun) return { dryRun: true, message: `add tab ${a.title} to ${meta.name}${headerCells ? ` with a ${headerCells}-cell header` : ""}`, account: a.account, fileId: a.fileId, name: meta.name, title: a.title, headerCells };
      const tab = await sheets.addTab(a.fileId, a.title);
      const actor = actorOf(ctx.http?.authInfo);
      const audit = (note?: string) =>
        appendAudit({ tool: "sheet_add_tab", account: a.account, fileId: a.fileId, name: meta.name, owner: ownerLabel(c, meta), actor, target: a.title, summary: `added tab (sheetId ${tab.sheetId}, ${headerCells} header cells)`, ...(note ? { note } : {}) });
      if (headerCells) {
        try {
          await sheets.append(a.fileId, quoteTab(a.title), [a.header!], "RAW");
        } catch (e) {
          await audit("tab added, header failed");
          throw new Error(`Added tab ${a.title} to ${meta.name}, but writing the header failed: ${message(e)}. Write it with sheet_update.`);
        }
      }
      const entry = await audit();
      return { account: a.account, fileId: a.fileId, name: meta.name, tab, headerCells, auditId: entry.id };
    }),
  );

  server.registerTool(
    "doc_append",
    {
      title: "Append text to a Google Doc",
      description: `Append text at the end of a Google Doc's body. ${mdNote} Google Docs only (Word files are refused). dryRun=true checks and reports the paragraph count.`,
      inputSchema: z.object({ account: label, fileId: z.string(), text: z.string().min(1).max(MAX_TEXT_CHARS), dryRun }),
      annotations: { destructiveHint: false },
    },
    wrap(async (a, ctx) => {
      const paras = parseMarkdown(a.text);
      if (!paras.length) throw new Error("text is empty after trimming; nothing to append.");
      const { c, docs } = await openOffice(a.account);
      const meta = await officeTarget(c, a.fileId, "doc", true);
      const doc = await docs.get(a.fileId);
      const { requests, chars } = appendRequests(doc, paras);
      const counts = { paragraphs: paras.length, headings: paras.filter((p) => p.style !== "NORMAL_TEXT").length, bullets: paras.filter((p) => p.bullet).length, characters: chars };
      if (a.dryRun) return { dryRun: true, message: `append ${paras.length} paragraphs (${chars} characters) to ${meta.name}`, account: a.account, fileId: a.fileId, name: meta.name, ...counts };
      await docs.batchUpdate(a.fileId, requests);
      const entry = await appendAudit({ tool: "doc_append", account: a.account, fileId: a.fileId, name: meta.name, owner: ownerLabel(c, meta), actor: actorOf(ctx.http?.authInfo), summary: `appended ${chars} characters in ${paras.length} paragraphs` });
      return { account: a.account, fileId: a.fileId, name: meta.name, webViewLink: meta.webViewLink, ...counts, auditId: entry.id };
    }),
  );

  server.registerTool(
    "doc_replace_text",
    {
      title: "Replace text in a Google Doc",
      description:
        "Replace every occurrence of each find string (body, tables, headers, footers, footnotes) with its replace string; matchCase defaults to false. " +
        "dryRun=true reports how many occurrences each find string has and changes nothing. Google Docs only.",
      inputSchema: z.object({
        account: label,
        fileId: z.string(),
        replacements: z
          .array(z.object({ find: z.string().min(1), replace: z.string(), matchCase: z.boolean().default(false) }))
          .min(1)
          .max(50),
        dryRun,
      }),
      annotations: { destructiveHint: true },
    },
    wrap(async (a, ctx) => {
      const { c, docs } = await openOffice(a.account);
      const meta = await officeTarget(c, a.fileId, "doc", true);
      if (a.dryRun) {
        const texts = documentParagraphs(await docs.get(a.fileId));
        const items = a.replacements.map((r) => ({ find: r.find, matchCase: r.matchCase ?? false, occurrences: countOccurrences(texts, r.find, r.matchCase ?? false) }));
        return { dryRun: true, message: `replace ${items.reduce((n, i) => n + i.occurrences, 0)} occurrences in ${meta.name}`, account: a.account, fileId: a.fileId, name: meta.name, replacements: items };
      }
      const res = await docs.batchUpdate(
        a.fileId,
        a.replacements.map((r) => ({ replaceAllText: { containsText: { text: r.find, matchCase: r.matchCase ?? false }, replaceText: r.replace } })),
      );
      const items = a.replacements.map((r, i) => ({
        find: r.find,
        occurrencesChanged: Number((res.replies?.[i]?.replaceAllText as { occurrencesChanged?: number } | undefined)?.occurrencesChanged ?? 0),
      }));
      const total = items.reduce((n, i) => n + i.occurrencesChanged, 0);
      const entry = await appendAudit({
        tool: "doc_replace_text",
        account: a.account,
        fileId: a.fileId,
        name: meta.name,
        owner: ownerLabel(c, meta),
        actor: actorOf(ctx.http?.authInfo),
        summary: `${items.length} replacements, ${total} occurrences changed`,
      });
      return { account: a.account, fileId: a.fileId, name: meta.name, replacements: items, occurrencesChanged: total, auditId: entry.id };
    }),
  );

  server.registerTool(
    "doc_create",
    {
      title: "Create a Google Doc",
      description:
        `Create a Google Doc named title in path or folderId (default: the ${inboxFolder()} folder in My Drive, created when missing), with optional initial text. ${mdNote} ` +
        "dryRun=true checks the folder and reports what would be created.",
      inputSchema: z.object({ account: label, title: z.string().min(1), ...folderArgs, text: z.string().max(MAX_TEXT_CHARS).optional(), dryRun }),
      annotations: { destructiveHint: false },
    },
    wrap(async (a, ctx) => {
      checkName(a.title, DOC_MIME, false);
      const paras = a.text ? parseMarkdown(a.text) : [];
      const { c, docs } = await openOffice(a.account);
      await assertAccountWritable(c.account);
      if (a.dryRun) {
        const f = await previewFolder(c, a);
        return { dryRun: true, message: `create Google Doc ${a.title} in ${f.folderPath}${f.createsFolder ? " (the folder would be created)" : ""}`, account: a.account, title: a.title, ...f, paragraphs: paras.length };
      }
      const folderId = await resolveFolder(c, a);
      const created = await docs.create(a.title);
      const id = created.documentId;
      const actor = actorOf(ctx.http?.authInfo);
      let step: "move" | "text" = "move";
      try {
        const file = await placeInto(c, id, folderId);
        step = "text";
        let chars = 0;
        if (paras.length) {
          const { requests, chars: n } = appendRequests(created, paras);
          await docs.batchUpdate(id, requests);
          chars = n;
        }
        const entry = await appendAudit({ tool: "doc_create", account: a.account, fileId: id, name: a.title, to: folderId, owner: ownerLabel(c, file), actor, summary: `created with ${chars} characters in ${paras.length} paragraphs` });
        return { ...(await toResult(c, file)), paragraphs: paras.length, characters: chars, auditId: entry.id };
      } catch (e) {
        await appendAudit({ tool: "doc_create", account: a.account, fileId: id, name: a.title, to: folderId, owner: "me", actor, note: `created, but the ${step} step failed` });
        throw new Error(
          `Created Google Doc ${a.title} (fileId ${id}) but ${step === "move" ? "moving it into the target folder" : "writing the text"} failed: ${message(e)}. ` +
            `The document exists${step === "move" ? " in the My Drive root; move it with move" : "; add the text with doc_append"}.`,
        );
      }
    }),
  );
}
