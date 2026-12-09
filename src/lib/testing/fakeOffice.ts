/**
 * Test-only fake of the Google Sheets v4 and Docs v1 REST surface the sheet_* / doc_* tools use, layered over a
 * fakeDrive: requests to sheets.googleapis.com and docs.googleapis.com are served here, everything else goes to the
 * Drive fake. Spreadsheets and documents created here are also added to the Drive file table (in the account's My
 * Drive root), so a following Drive move works. `disabled` answers every call of that API with Google's 403
 * SERVICE_DISABLED body.
 *
 * No vitest imports here so the module can be loaded from `vi.mock` factories.
 */
import type { FakeDrive, FakeAccountSpec } from "./fakeDrive";

type Cell = string | number | boolean | null;
const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const DOC_MIME = "application/vnd.google-apps.document";

export interface FakeTab {
  sheetId: number;
  title: string;
  rows: Cell[][];
}
export interface FakeSpreadsheet {
  tabs: FakeTab[];
}
export interface FakeDoc {
  /** Body text after the section break; always ends with "\n" (the final paragraph's newline). */
  text: string;
}
export interface OfficeRecord {
  api: "sheets" | "docs";
  method: string;
  path: string;
  params: URLSearchParams;
  body: unknown;
  account: string;
}

export interface FakeOffice {
  fetchImpl: typeof fetch;
  sheets: Record<string, FakeSpreadsheet>;
  docs: Record<string, FakeDoc>;
  log: OfficeRecord[];
  disabled: Set<"sheets" | "docs">;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const err = (message: string, status = 400) => json({ error: { code: status, message, status: "INVALID_ARGUMENT" } }, status);

function disabledBody(host: string, name: string) {
  return {
    error: {
      code: 403,
      message: `${name} has not been used in project 123456789 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/${host}/overview?project=123456789 then retry.`,
      status: "PERMISSION_DENIED",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED", domain: "googleapis.com", metadata: { service: host, consumer: "projects/123456789" } }],
    },
  };
}

const colNum = (s: string) => [...s.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const colStr = (n: number) => {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
};

function parseRange(range: string): { sheetRaw: string; title: string; col: number; row: number } {
  const bang = range.lastIndexOf("!");
  const sheetRaw = bang >= 0 ? range.slice(0, bang) : range;
  const cells = bang >= 0 ? range.slice(bang + 1) : "";
  const title = /^'.*'$/.test(sheetRaw) ? sheetRaw.slice(1, -1).replace(/''/g, "'") : sheetRaw;
  const m = /^([A-Z]*)(\d*)/i.exec(cells);
  return { sheetRaw, title, col: m?.[1] ? colNum(m[1]) : 1, row: m?.[2] ? Number(m[2]) : 1 };
}

let seq = 0;

export function fakeOffice(drive: FakeDrive, specs: FakeAccountSpec[], opts: { disabled?: ("sheets" | "docs")[] } = {}): FakeOffice {
  const sheets: Record<string, FakeSpreadsheet> = {};
  const docs: Record<string, FakeDoc> = {};
  const log: OfficeRecord[] = [];
  const disabled = new Set(opts.disabled ?? []);
  // files.copy of a Doc copies its text; a Word file converted into a Doc gets its content as the text.
  drive.copyHooks.push((src, copy) => {
    if (copy.mimeType !== DOC_MIME) return;
    const text = src.mimeType === DOC_MIME ? docs[src.id]?.text : (src.ocrText ?? src.content) !== undefined ? `${(src.ocrText ?? src.content)!.replace(/\n?$/, "\n")}` : undefined;
    if (text !== undefined) docs[copy.id] = { text };
  });

  const rootOf = (email: string) =>
    Object.values(drive.files).find((f) => !f.parents && !f.driveId && f.name === "My Drive" && f.owners?.[0]?.emailAddress?.toLowerCase() === email)?.id ?? "root";
  const addFile = (id: string, name: string, mimeType: string, email: string) => {
    drive.files[id] = { id, name, mimeType, parents: [rootOf(email)], owners: [{ emailAddress: email }], modifiedTime: "2026-12-04T12:00:00.000Z" };
  };
  const tabProps = (t: FakeTab, i: number) => ({ sheetId: t.sheetId, title: t.title, index: i, gridProperties: { rowCount: Math.max(1000, t.rows.length), columnCount: 26 } });
  const docJson = (id: string, d: FakeDoc) => {
    const content: unknown[] = [{ startIndex: 0, endIndex: 1, sectionBreak: {} }];
    let pos = 1;
    for (const line of d.text.slice(0, -1).split("\n")) {
      const t = `${line}\n`;
      content.push({ startIndex: pos, endIndex: pos + t.length, paragraph: { elements: [{ startIndex: pos, endIndex: pos + t.length, textRun: { content: t } }] } });
      pos += t.length;
    }
    return { documentId: id, title: drive.files[id]?.name ?? id, body: { content } };
  };

  const sheetsApi = (method: string, p: string, url: URL, body: Record<string, unknown> | undefined, spec: FakeAccountSpec): Response => {
    if (p === "/v4/spreadsheets" && method === "POST") {
      const props = body as { properties: { title: string }; sheets?: { properties: { title: string } }[] };
      const id = `sheet-new${++seq}`;
      const titles = props.sheets?.map((s) => s.properties.title) ?? ["Sheet1"];
      sheets[id] = { tabs: titles.map((title, i) => ({ sheetId: i === 0 ? 0 : 1000 + i, title, rows: [] })) };
      addFile(id, props.properties.title, SHEET_MIME, spec.email);
      return json({ spreadsheetId: id, properties: props.properties, sheets: sheets[id]!.tabs.map((t, i) => ({ properties: tabProps(t, i) })) });
    }
    const m = /^\/v4\/spreadsheets\/([^/:]+)(?::batchUpdate|\/values\/([^:]+)(:append)?)?$/.exec(p);
    if (!m) return err(`unexpected ${method} ${p}`, 500);
    const id = decodeURIComponent(m[1]!);
    const ss = sheets[id];
    if (!ss || drive.files[id]?.mimeType !== SHEET_MIME) return err("Requested entity was not found.", 404);
    if (p.endsWith(":batchUpdate")) {
      const replies = ((body?.requests as Record<string, { properties: { title: string } }>[]) ?? []).map((r) => {
        if (!r.addSheet) throw new Error("fake: only addSheet is supported");
        const t: FakeTab = { sheetId: 2000 + ++seq, title: r.addSheet.properties.title, rows: [] };
        if (ss.tabs.some((x) => x.title === t.title)) throw new Error("fake: duplicate tab");
        ss.tabs.push(t);
        return { addSheet: { properties: tabProps(t, ss.tabs.length - 1) } };
      });
      return json({ spreadsheetId: id, replies });
    }
    if (!m[2]) return json({ spreadsheetId: id, properties: { title: drive.files[id]!.name }, sheets: ss.tabs.map((t, i) => ({ properties: tabProps(t, i) })) });
    const range = decodeURIComponent(m[2]);
    const r = parseRange(range);
    const tab = ss.tabs.find((t) => t.title === r.title);
    if (!tab) return err(`Unable to parse range: ${range}`);
    const input = url.searchParams.get("valueInputOption");
    if (method !== "GET" && input !== "RAW" && input !== "USER_ENTERED") return err("valueInputOption is required");
    const values = (body?.values as Cell[][] | undefined) ?? [];
    const width = (rows: Cell[][]) => Math.max(1, ...rows.map((x) => x.length));
    if (method === "GET") {
      const rows = tab.rows.slice(r.row - 1).map((row) => row.slice(r.col - 1));
      while (rows.length && rows[rows.length - 1]!.length === 0) rows.pop();
      const end = r.row + Math.max(rows.length, 1) - 1;
      return json({ range: `${r.sheetRaw}!${colStr(r.col)}${r.row}:Z${end}`, majorDimension: "ROWS", ...(rows.length ? { values: rows } : {}) });
    }
    if (m[3] && method === "POST") {
      const first = tab.rows.length + 1;
      tab.rows.push(...values.map((row) => row.map((v) => (v === null ? "" : v))));
      const cells = values.reduce((n, x) => n + x.length, 0);
      return json({ spreadsheetId: id, updates: { updatedRange: `${r.sheetRaw}!A${first}:${colStr(width(values))}${tab.rows.length}`, updatedRows: values.length, updatedCells: cells } });
    }
    if (method === "PUT") {
      values.forEach((row, i) => {
        const target = (tab.rows[r.row - 1 + i] ??= []);
        row.forEach((v, j) => {
          while (target.length < r.col - 1 + j) target.push("");
          if (v !== null) target[r.col - 1 + j] = v;
        });
      });
      for (let i = 0; i < tab.rows.length; i++) tab.rows[i] ??= [];
      const cells = values.reduce((n, x) => n + x.length, 0);
      return json({ spreadsheetId: id, updatedRange: `${r.sheetRaw}!${colStr(r.col)}${r.row}:${colStr(r.col + width(values) - 1)}${r.row + values.length - 1}`, updatedRows: values.length, updatedColumns: width(values), updatedCells: cells });
    }
    return err(`unexpected ${method} ${p}`, 500);
  };

  const docsApi = (method: string, p: string, body: Record<string, unknown> | undefined, spec: FakeAccountSpec): Response => {
    if (p === "/v1/documents" && method === "POST") {
      const id = `doc-new${++seq}`;
      docs[id] = { text: "\n" };
      addFile(id, String(body?.title ?? "Untitled document"), DOC_MIME, spec.email);
      return json(docJson(id, docs[id]!));
    }
    const m = /^\/v1\/documents\/([^/:]+)(:batchUpdate)?$/.exec(p);
    if (!m) return err(`unexpected ${method} ${p}`, 500);
    const id = decodeURIComponent(m[1]!);
    const d = docs[id];
    if (!d || drive.files[id]?.mimeType !== DOC_MIME) return err("Requested entity was not found.", 404);
    if (!m[2]) return json(docJson(id, d));
    const replies: Record<string, unknown>[] = [];
    for (const req of (body?.requests as Record<string, Record<string, unknown>>[]) ?? []) {
      const end = 1 + d.text.length;
      const [kind, arg] = Object.entries(req)[0]!;
      if (kind === "insertText") {
        const index = (arg.location as { index: number }).index;
        if (index < 1 || index > end - 1) return err(`Index ${index} must be less than the end index of the referenced segment, ${end}.`);
        d.text = d.text.slice(0, index - 1) + String(arg.text) + d.text.slice(index - 1);
        replies.push({});
      } else if (kind === "replaceAllText") {
        const ct = arg.containsText as { text: string; matchCase?: boolean };
        const re = new RegExp(ct.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), ct.matchCase ? "g" : "gi");
        let n = 0;
        d.text = d.text.replace(re, () => (n++, String(arg.replaceText)));
        replies.push({ replaceAllText: { occurrencesChanged: n } });
      } else {
        const range = arg.range as { startIndex: number; endIndex: number } | undefined;
        if (!range || range.startIndex < 1 || range.endIndex <= range.startIndex || range.endIndex > end - 1) {
          return err(`${kind}: invalid range ${JSON.stringify(range)} for a body ending at ${end}`);
        }
        replies.push({});
      }
    }
    return json({ documentId: id, replies });
  };

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const api = url.hostname === "sheets.googleapis.com" ? "sheets" : url.hostname === "docs.googleapis.com" ? "docs" : undefined;
    if (!api) {
      const exp = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(url.pathname);
      const doc = exp ? docs[decodeURIComponent(exp[1]!)] : undefined;
      if (doc && url.searchParams.get("mimeType") === "text/plain") {
        await drive.fetchImpl(input, init);
        return new Response(doc.text, { status: 200, headers: { "Content-Type": "text/plain" } });
      }
      return drive.fetchImpl(input, init);
    }
    const method = init?.method ?? "GET";
    const label = new Headers(init?.headers).get("Authorization")?.replace(/^Bearer tok-/, "") ?? "";
    const spec = specs.find((s) => s.label === label);
    if (!spec) return json({ error: { message: "unknown token" } }, 401);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    log.push({ api, method, path: url.pathname, params: url.searchParams, body, account: label });
    if (disabled.has(api)) return json(disabledBody(url.hostname, api === "sheets" ? "Google Sheets API" : "Google Docs API"), 403);
    return api === "sheets" ? sheetsApi(method, url.pathname, url, body, spec) : docsApi(method, url.pathname, body, spec);
  };

  return { fetchImpl: fetchImpl as typeof fetch, sheets, docs, log, disabled };
}
