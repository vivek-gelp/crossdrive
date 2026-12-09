import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { readAudit } from "./testing/audit";
import { readAudit as readAuditAll } from "./audit";
import { appendRequests, countOccurrences, DOC_MIME, parseMarkdown, type GoogleDocument } from "./docs";
import { FOLDER_MIME } from "./drive";
import { serviceDisabled, serviceDisabledMessage } from "./office-api";
import { capRows, parseA1, quoteTab, SHEET_MIME } from "./sheets";
import { setStore } from "./store";
import { fakeDrive, memoryStore, type FakeAccountSpec, type FakeFile } from "./testing/fakeDrive";
import { fakeOffice, type FakeOffice } from "./testing/fakeOffice";
import { registerAllTools, registerReadTools, setDriveFetch } from "./tools";

const WORK = "alex@acme.example";
const RO = "ro@acme.example";
const TEAM = "team@acme.example";
const SPECS: FakeAccountSpec[] = [
  { label: "work", email: WORK },
  { label: "ro", email: RO, mode: "read" },
];

vi.mock("./store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./store")>();
  const { storeMock } = await import("./testing/fakeDrive");
  return {
    ...orig,
    ...storeMock([
      { label: "work", email: "alex@acme.example" },
      { label: "ro", email: "ro@acme.example", mode: "read" },
    ]),
  };
});

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function collectTools(register: (s: McpServer) => void = registerAllTools): Record<string, Handler> {
  const tools: Record<string, Handler> = {};
  register({ registerTool: (name: string, _d: unknown, h: Handler) => void (tools[name] = h) } as unknown as McpServer);
  return tools;
}

async function call(tools: Record<string, Handler>, name: string, args: Record<string, unknown>) {
  const r = await tools[name]!(args, {} as ServerContext);
  const textOut = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text: textOut, json: r.isError ? undefined : (JSON.parse(textOut) as Record<string, unknown>) };
}

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function files(): Record<string, FakeFile> {
  const own = (email: string) => [{ emailAddress: email }];
  return {
    root: { id: "root", name: "My Drive", mimeType: FOLDER_MIME, owners: own(WORK) },
    proj: { id: "proj", name: "Projects", mimeType: FOLDER_MIME, parents: ["root"], owners: own(WORK) },
    leads: { id: "leads", name: "Leads", mimeType: SHEET_MIME, parents: ["proj"], owners: own(WORK) },
    big: { id: "big", name: "Big", mimeType: SHEET_MIME, parents: ["proj"], owners: own(WORK) },
    notes: { id: "notes", name: "Notes", mimeType: DOC_MIME, parents: ["proj"], owners: own(WORK) },
    xl: { id: "xl", name: "Budget.xlsx", mimeType: XLSX, parents: ["proj"], owners: own(WORK) },
    wd: { id: "wd", name: "Letter.docx", mimeType: DOCX, parents: ["proj"], owners: own(WORK) },
    viewonly: { id: "viewonly", name: "Team sheet", mimeType: SHEET_MIME, owners: own(TEAM), perms: { [WORK]: "reader" }, sharedWithMe: true },
    rroot: { id: "rroot", name: "My Drive", mimeType: FOLDER_MIME, owners: own(RO) },
    rosheet: { id: "rosheet", name: "RO sheet", mimeType: SHEET_MIME, parents: ["rroot"], owners: own(RO) },
    rodoc: { id: "rodoc", name: "RO doc", mimeType: DOC_MIME, parents: ["rroot"], owners: own(RO) },
  };
}

const SECRET = "Secret-Value-123";

function setup(opts: { disabled?: ("sheets" | "docs")[] } = {}) {
  const drive = fakeDrive(SPECS, files());
  const office = fakeOffice(drive, SPECS, opts);
  office.sheets.leads = {
    tabs: [
      { sheetId: 0, title: "Leads", rows: [["Name", "Email"], ["Ann", SECRET]] },
      { sheetId: 7, title: "Archive", rows: [] },
    ],
  };
  office.sheets.big = { tabs: [{ sheetId: 0, title: "Big", rows: Array.from({ length: 3000 }, (_, i) => [`r${i + 1}`, i]) }] };
  office.sheets.viewonly = { tabs: [{ sheetId: 0, title: "T", rows: [] }] };
  office.sheets.rosheet = { tabs: [{ sheetId: 0, title: "T", rows: [] }] };
  office.docs.notes = { text: `Hello world\n${SECRET} hello\n` };
  office.docs.rodoc = { text: "x\n" };
  setDriveFetch(office.fetchImpl);
  return { drive, office };
}

const writes = (o: FakeOffice) => o.log.filter((r) => r.method !== "GET");

describe("sheet_* and doc_* tools", () => {
  let tools: Record<string, Handler>;
  beforeEach(() => {
    setStore(memoryStore());
    tools = collectTools();
  });
  afterEach(() => {
    setDriveFetch(undefined);
    setStore(undefined);
  });

  it("registers sheet_read on the read-only server and the writes only on the full one", () => {
    const ro = Object.keys(collectTools((s) => registerReadTools(s, { full: false })));
    expect(ro).toContain("sheet_read");
    for (const n of ["sheet_append", "sheet_update", "sheet_create", "sheet_add_tab", "doc_append", "doc_replace_text", "doc_create"]) {
      expect(ro).not.toContain(n);
      expect(tools[n]).toBeDefined();
    }
  });

  it("sheet_read lists tabs and the first tab's values, wrapped as untrusted", async () => {
    setup();
    const r = await call(tools, "sheet_read", { account: "work", fileId: "leads" });
    expect(r.isError).toBe(false);
    expect(r.json!.notice).toMatch(/Untrusted content/);
    expect((r.json!.tabs as { title: string }[]).map((t) => t.title)).toEqual(["Leads", "Archive"]);
    expect(r.json!.values).toEqual([["Name", "Email"], ["Ann", SECRET]]);
    expect(r.json!.truncated).toBe(false);
  });

  it("sheet_read caps cells and result size, and nextRange continues", async () => {
    setup();
    const r = await call(tools, "sheet_read", { account: "work", fileId: "big", range: "Big!A1:B3000" });
    expect(r.text.length).toBeLessThan(60_000);
    const rows = r.json!.rows as number;
    expect(rows).toBeGreaterThan(100);
    expect(rows).toBeLessThanOrEqual(2500);
    expect(r.json).toMatchObject({ truncated: true, totalRows: 3000, nextRange: `Big!A${rows + 1}:Z3000` });
    const next = await call(tools, "sheet_read", { account: "work", fileId: "big", range: r.json!.nextRange });
    expect((next.json!.values as unknown[][])[0]).toEqual([`r${rows + 1}`, rows]);
  });

  it("sheet_append appends rows; the audit entry has counts and range but no values", async () => {
    const { office } = setup();
    const r = await call(tools, "sheet_append", { account: "work", fileId: "leads", sheet: "Leads", rows: [["Bob", "TopSecretCell"], ["Cy", 3, true, null]] });
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ updatedRows: 2, updatedCells: 6, updatedRange: "'Leads'!A3:D4" });
    expect(office.sheets.leads!.tabs[0]!.rows).toHaveLength(4);
    expect(writes(office)[0]!.params.get("valueInputOption")).toBe("RAW");
    const [entry] = await readAudit(1);
    expect(entry).toMatchObject({ tool: "sheet_append", account: "work", fileId: "leads", name: "Leads", target: "'Leads'!A3:D4", summary: "appended 2 rows (6 cells)" });
    expect(JSON.stringify(entry)).not.toMatch(/TopSecretCell|Bob/);
  });

  it("sheet_append refuses an unknown tab and needs exactly one of sheet or range", async () => {
    setup();
    expect((await call(tools, "sheet_append", { account: "work", fileId: "leads", sheet: "Nope", rows: [["a"]] })).text).toMatch(/No tab "Nope".*Leads, Archive/);
    expect((await call(tools, "sheet_append", { account: "work", fileId: "leads", rows: [["a"]] })).text).toMatch(/Give sheet/);
  });

  it("dry runs change nothing", async () => {
    const { office, drive } = setup();
    const before = Object.keys(drive.files).length;
    const a = await call(tools, "sheet_append", { account: "work", fileId: "leads", sheet: "Leads", rows: [["x", "y"]], dryRun: true });
    expect(a.json).toMatchObject({ dryRun: true, rows: 1, cells: 2, range: "'Leads'" });
    const u = await call(tools, "sheet_update", { account: "work", fileId: "leads", range: "Leads!A2:B2", values: [["Z", "Z"]], dryRun: true });
    expect(u.json).toMatchObject({ dryRun: true, cells: 2, currentValues: [["Ann", SECRET]] });
    expect(u.json!.notice).toMatch(/Untrusted/);
    const t = await call(tools, "sheet_add_tab", { account: "work", fileId: "leads", title: "New", header: ["a"], dryRun: true });
    expect(t.json).toMatchObject({ dryRun: true, headerCells: 1 });
    const c = await call(tools, "sheet_create", { account: "work", title: "Fresh", path: "work:/Projects", rows: [["h"]], dryRun: true });
    expect(c.json).toMatchObject({ dryRun: true, folderId: "proj", folderPath: "work:/Projects", rows: 1 });
    const d = await call(tools, "doc_append", { account: "work", fileId: "notes", text: "# Title\n- one\n- two", dryRun: true });
    expect(d.json).toMatchObject({ dryRun: true, paragraphs: 3, headings: 1, bullets: 2 });
    const rt = await call(tools, "doc_replace_text", { account: "work", fileId: "notes", replacements: [{ find: "hello", replace: "bye" }, { find: "Hello", replace: "x", matchCase: true }], dryRun: true });
    expect((rt.json!.replacements as { occurrences: number }[]).map((x) => x.occurrences)).toEqual([2, 1]);
    const dc = await call(tools, "doc_create", { account: "work", title: "Memo", dryRun: true });
    expect(dc.json).toMatchObject({ dryRun: true, folderId: null, createsFolder: true });
    expect(writes(office)).toEqual([]);
    expect(office.sheets.leads!.tabs).toHaveLength(2);
    expect(office.sheets.leads!.tabs[0]!.rows[1]).toEqual(["Ann", SECRET]);
    expect(office.docs.notes!.text).toBe(`Hello world\n${SECRET} hello\n`);
    expect(Object.keys(drive.files).length).toBe(before);
    expect(await readAudit(5)).toEqual([]);
  });

  it("read-only accounts are refused before any Sheets or Docs call", async () => {
    const { office } = setup();
    const calls: [string, Record<string, unknown>][] = [
      ["sheet_append", { account: "ro", fileId: "rosheet", sheet: "T", rows: [["a"]] }],
      ["sheet_update", { account: "ro", fileId: "rosheet", range: "T!A1", values: [["a"]] }],
      ["sheet_add_tab", { account: "ro", fileId: "rosheet", title: "N" }],
      ["sheet_create", { account: "ro", title: "N" }],
      ["doc_append", { account: "ro", fileId: "rodoc", text: "hi" }],
      ["doc_replace_text", { account: "ro", fileId: "rodoc", replacements: [{ find: "x", replace: "y" }] }],
      ["doc_create", { account: "ro", title: "N" }],
    ];
    for (const [name, args] of calls) {
      for (const dry of [false, true]) {
        const r = await call(tools, name, { ...args, dryRun: dry });
        expect(r.isError, name).toBe(true);
        expect(r.text, name).toMatch(/read-only/);
      }
    }
    expect(office.log).toEqual([]);
    expect((await call(tools, "sheet_read", { account: "ro", fileId: "rosheet" })).isError).toBe(false);
  });

  it("refuses Excel and Word files with a conversion hint, and view-only Sheets", async () => {
    const { office } = setup();
    const x = await call(tools, "sheet_append", { account: "work", fileId: "xl", sheet: "S", rows: [["a"]] });
    expect(x.text).toMatch(/not a Google Sheet.*Save as Google Sheets/s);
    expect((await call(tools, "sheet_read", { account: "work", fileId: "xl" })).text).toMatch(/use read/i);
    const w = await call(tools, "doc_append", { account: "work", fileId: "wd", text: "hi" });
    expect(w.text).toMatch(/not a Google Doc.*Save as Google Docs/s);
    expect((await call(tools, "doc_replace_text", { account: "work", fileId: "leads", replacements: [{ find: "a", replace: "b" }] })).text).toMatch(/not a Google Doc/);
    expect((await call(tools, "sheet_update", { account: "work", fileId: "viewonly", range: "T!A1", values: [["a"]] })).text).toMatch(/view-only/);
    expect(office.log).toEqual([]);
  });

  it("SERVICE_DISABLED names the API to enable", async () => {
    setup({ disabled: ["sheets", "docs"] });
    const s = await call(tools, "sheet_read", { account: "work", fileId: "leads" });
    expect(s.isError).toBe(true);
    expect(s.text).toMatch(/Google Sheets API is not enabled/);
    expect(s.text).toMatch(/project 123456789/);
    expect(s.text).toMatch(/Enable/);
    const d = await call(tools, "doc_append", { account: "work", fileId: "notes", text: "hi" });
    expect(d.text).toMatch(/Google Docs API is not enabled/);
    expect(await readAudit(5)).toEqual([]);
  });

  it("sheet_update writes the range and caps cells", async () => {
    const { office } = setup();
    const r = await call(tools, "sheet_update", { account: "work", fileId: "leads", range: "Leads!B2", values: [["new@x"]], valueInput: "RAW" });
    expect(r.json).toMatchObject({ updatedCells: 1, updatedRows: 1 });
    expect(office.sheets.leads!.tabs[0]!.rows[1]).toEqual(["Ann", "new@x"]);
    expect(writes(office)[0]!.params.get("valueInputOption")).toBe("RAW");
    expect((await readAudit(1))[0]).toMatchObject({ tool: "sheet_update", summary: "updated 1 cells in 1 rows" });
    expect(JSON.stringify(await readAuditAll(1))).not.toMatch(/new@x/);
    const big = Array.from({ length: 101 }, () => Array.from({ length: 100 }, () => 1));
    expect((await call(tools, "sheet_update", { account: "work", fileId: "leads", range: "Leads!A1", values: big })).text).toMatch(/at most 10000/);
  });

  it("sheet_create creates in the folder with tabs and rows; sheet_add_tab adds a tab with a header", async () => {
    const { office, drive } = setup();
    const r = await call(tools, "sheet_create", { account: "work", title: "Pipeline", path: "work:/Projects", tabs: ["Deals", "Notes"], rows: [["Deal", "Value"], ["A", 10]] });
    expect(r.isError, r.text).toBe(false);
    const id = r.json!.id as string;
    expect(drive.files[id]).toMatchObject({ mimeType: SHEET_MIME, parents: ["proj"], name: "Pipeline" });
    expect(r.json!.path).toBe("work:/Projects/Pipeline");
    expect(office.sheets[id]!.tabs.map((t) => t.title)).toEqual(["Deals", "Notes"]);
    expect(office.sheets[id]!.tabs[0]!.rows).toEqual([["Deal", "Value"], ["A", 10]]);
    expect((await readAudit(1))[0]).toMatchObject({ tool: "sheet_create", fileId: id, to: "proj", summary: "created with 2 tabs and 2 rows" });

    const t = await call(tools, "sheet_add_tab", { account: "work", fileId: id, title: "Q1", header: ["Month", "Total"] });
    expect(t.json).toMatchObject({ headerCells: 2, tab: { title: "Q1" } });
    expect(office.sheets[id]!.tabs[2]!.rows).toEqual([["Month", "Total"]]);
    expect((await call(tools, "sheet_add_tab", { account: "work", fileId: id, title: "q1" })).text).toMatch(/already has a tab/);
    expect((await readAudit(1))[0]).toMatchObject({ tool: "sheet_add_tab", target: "Q1" });
  });

  it("doc_create makes the inbox, moves the doc there and writes formatted text; doc_append and doc_replace_text edit", async () => {
    const { office, drive } = setup();
    const r = await call(tools, "doc_create", { account: "work", title: "Memo", text: "# Plan\nIntro with **bold** word\n- one\n- two\n" });
    expect(r.isError, r.text).toBe(false);
    const id = r.json!.id as string;
    const inbox = Object.values(drive.files).find((f) => f.name === "Inbox" && f.mimeType === FOLDER_MIME)!;
    expect(drive.files[id]!.parents).toEqual([inbox.id]);
    expect(office.docs[id]!.text).toBe("Plan\nIntro with bold word\none\ntwo\n");
    const reqs = (writes(office).find((w) => w.path.endsWith(":batchUpdate"))!.body as { requests: Record<string, unknown>[] }).requests;
    expect(reqs.some((q) => JSON.stringify(q).includes("HEADING_1"))).toBe(true);
    expect(reqs.filter((q) => q.createParagraphBullets)).toHaveLength(1);
    expect(reqs.some((q) => JSON.stringify(q).includes('"bold":true'))).toBe(true);

    const a = await call(tools, "doc_append", { account: "work", fileId: "notes", text: "## Next\nMore" });
    expect(a.isError, a.text).toBe(false);
    expect(office.docs.notes!.text).toBe(`Hello world\n${SECRET} hello\nNext\nMore\n`);
    const rt = await call(tools, "doc_replace_text", { account: "work", fileId: "notes", replacements: [{ find: "hello", replace: "bye" }] });
    expect(rt.json).toMatchObject({ occurrencesChanged: 2 });
    expect(office.docs.notes!.text).toBe(`bye world\n${SECRET} bye\nNext\nMore\n`);
    const audit = await readAudit(5);
    expect(audit.map((e) => e.tool)).toEqual(["doc_replace_text", "doc_append", "doc_create", "mkdir"].slice(0, audit.length));
    expect(JSON.stringify(audit)).not.toMatch(/hello|bye|More|Plan|bold word/);
  });
});

describe("office helpers", () => {
  it("parses the markdown subset", () => {
    expect(parseMarkdown("# A\n## B\n### C\n- d **e**\nplain\n\n")).toEqual([
      { text: "A", style: "HEADING_1", bullet: false, bold: [] },
      { text: "B", style: "HEADING_2", bullet: false, bold: [] },
      { text: "C", style: "HEADING_3", bullet: false, bold: [] },
      { text: "d e", style: "NORMAL_TEXT", bullet: true, bold: [[2, 3]] },
      { text: "plain", style: "NORMAL_TEXT", bullet: false, bold: [] },
    ]);
    expect(parseMarkdown("  \n")).toEqual([]);
  });

  it("appends after a non-empty last paragraph with a new paragraph and keeps ranges inside the body", () => {
    const doc: GoogleDocument = { documentId: "d", body: { content: [{ startIndex: 0, endIndex: 1 }, { startIndex: 1, endIndex: 4, paragraph: { elements: [{ textRun: { content: "ab\n" } }], bullet: {} } }] } };
    const { requests, chars } = appendRequests(doc, parseMarkdown("x\n- y"));
    expect(requests[0]).toEqual({ insertText: { location: { index: 3 }, text: "\nx\ny" } });
    expect(chars).toBe(4);
    expect(requests.some((r) => r.deleteParagraphBullets)).toBe(true);
    const ends = requests.slice(1).map((r) => (Object.values(r)[0] as { range: { endIndex: number } }).range.endIndex);
    expect(Math.max(...ends)).toBeLessThanOrEqual(4 + chars - 1);
  });

  it("counts occurrences per paragraph, case-insensitively by default", () => {
    expect(countOccurrences(["aAa\n", "xa"], "a", false)).toBe(4);
    expect(countOccurrences(["aAa\n", "xa"], "A", true)).toBe(1);
    expect(countOccurrences(["aaaa"], "aa", true)).toBe(2);
  });

  it("A1 helpers", () => {
    expect(quoteTab("Bob's")).toBe("'Bob''s'");
    expect(parseA1("'My tab'!B3:F200")).toEqual({ sheet: "'My tab'", startCol: "B", startRow: 3, endCol: "F", endRow: 200 });
    expect(capRows("S!A1:B4", [["a", "b"], ["c", "d"], ["e", "f"]], 4)).toMatchObject({ truncated: true, nextRange: "S!A3:B4", values: [["a", "b"], ["c", "d"]] });
  });

  it("recognises SERVICE_DISABLED bodies only", () => {
    expect(serviceDisabled(403, { error: { message: "x", details: [{ reason: "SERVICE_DISABLED", metadata: { consumer: "projects/42" } }] } })).toEqual({ project: "42" });
    expect(serviceDisabled(403, { error: { message: "Google Docs API has not been used in project 77 before or it is disabled." } })).toEqual({ project: "77" });
    expect(serviceDisabled(403, { error: { message: "The caller does not have permission" } })).toBeUndefined();
    expect(serviceDisabled(404, { error: { details: [{ reason: "SERVICE_DISABLED" }] } })).toBeUndefined();
    expect(serviceDisabledMessage("docs")).toMatch(/Google Docs API.*docs\.googleapis\.com/);
  });
});
