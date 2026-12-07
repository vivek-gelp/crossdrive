/**
 * Google Sheets v4 client (values and tab metadata) and the A1 helpers the sheet_* tools use. Only Google Sheets
 * (SHEET_MIME) are edited; there is deliberately no tab or spreadsheet deletion.
 */
import type { FetchLike } from "./drive";
import { OfficeClient } from "./office-api";

export const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
export const XLSX_MIMES = ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.ms-excel", "text/csv"];

export type Cell = string | number | boolean | null;
export type ValueInput = "RAW" | "USER_ENTERED";

export interface TabInfo {
  title: string;
  sheetId: number;
  index: number;
  rowCount: number;
  colCount: number;
}

interface SheetProps {
  sheetId?: number;
  title?: string;
  index?: number;
  gridProperties?: { rowCount?: number; columnCount?: number };
}

const TAB_FIELDS = "spreadsheetId,properties.title,sheets.properties(sheetId,title,index,gridProperties(rowCount,columnCount))";

function tabOf(p: SheetProps | undefined): TabInfo {
  return {
    title: p?.title ?? "",
    sheetId: p?.sheetId ?? 0,
    index: p?.index ?? 0,
    rowCount: p?.gridProperties?.rowCount ?? 0,
    colCount: p?.gridProperties?.columnCount ?? 0,
  };
}

export class SheetsClient {
  private readonly c: OfficeClient;

  constructor(accessToken: string, fetchImpl: FetchLike = fetch, base?: string) {
    this.c = new OfficeClient("sheets", accessToken, fetchImpl, base);
  }

  private path(id: string) {
    return `/v4/spreadsheets/${encodeURIComponent(id)}`;
  }

  async tabs(id: string): Promise<{ spreadsheetId: string; title: string; tabs: TabInfo[] }> {
    const r = await this.c.request<{ spreadsheetId?: string; properties?: { title?: string }; sheets?: { properties?: SheetProps }[] }>(
      "GET",
      `${this.path(id)}?fields=${encodeURIComponent(TAB_FIELDS)}`,
    );
    return { spreadsheetId: r.spreadsheetId ?? id, title: r.properties?.title ?? "", tabs: (r.sheets ?? []).map((s) => tabOf(s.properties)) };
  }

  async getValues(id: string, range: string): Promise<{ range: string; values: Cell[][] }> {
    const q = new URLSearchParams({ majorDimension: "ROWS", valueRenderOption: "FORMATTED_VALUE" });
    const r = await this.c.request<{ range?: string; values?: Cell[][] }>("GET", `${this.path(id)}/values/${encodeURIComponent(range)}?${q}`);
    return { range: r.range ?? range, values: r.values ?? [] };
  }

  async append(id: string, range: string, rows: Cell[][], input: ValueInput): Promise<{ updatedRange?: string; updatedRows: number; updatedCells: number }> {
    const q = new URLSearchParams({ valueInputOption: input, insertDataOption: "INSERT_ROWS" });
    const r = await this.c.request<{ updates?: { updatedRange?: string; updatedRows?: number; updatedCells?: number } }>(
      "POST",
      `${this.path(id)}/values/${encodeURIComponent(range)}:append?${q}`,
      { majorDimension: "ROWS", values: rows },
    );
    return { updatedRange: r.updates?.updatedRange, updatedRows: r.updates?.updatedRows ?? 0, updatedCells: r.updates?.updatedCells ?? 0 };
  }

  async update(id: string, range: string, values: Cell[][], input: ValueInput): Promise<{ updatedRange?: string; updatedRows: number; updatedCells: number }> {
    const q = new URLSearchParams({ valueInputOption: input });
    const r = await this.c.request<{ updatedRange?: string; updatedRows?: number; updatedCells?: number }>(
      "PUT",
      `${this.path(id)}/values/${encodeURIComponent(range)}?${q}`,
      { range, majorDimension: "ROWS", values },
    );
    return { updatedRange: r.updatedRange, updatedRows: r.updatedRows ?? 0, updatedCells: r.updatedCells ?? 0 };
  }

  /** spreadsheets.create in the account's My Drive root; the caller moves it into its folder through Drive. */
  async create(title: string, tabs: string[]): Promise<{ spreadsheetId: string; tabs: TabInfo[] }> {
    const r = await this.c.request<{ spreadsheetId: string; sheets?: { properties?: SheetProps }[] }>("POST", "/v4/spreadsheets", {
      properties: { title },
      ...(tabs.length ? { sheets: tabs.map((t) => ({ properties: { title: t } })) } : {}),
    });
    return { spreadsheetId: r.spreadsheetId, tabs: (r.sheets ?? []).map((s) => tabOf(s.properties)) };
  }

  async addTab(id: string, title: string): Promise<TabInfo> {
    const r = await this.c.request<{ replies?: { addSheet?: { properties?: SheetProps } }[] }>("POST", `${this.path(id)}:batchUpdate`, {
      requests: [{ addSheet: { properties: { title } } }],
    });
    return tabOf(r.replies?.[0]?.addSheet?.properties);
  }
}

/** A tab title as an A1 sheet reference: always quoted, inner quotes doubled. */
export function quoteTab(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

/** Splits an A1 range such as `'My tab'!B3:F200` into its sheet part and cell bounds (missing parts undefined). */
export function parseA1(range: string): { sheet?: string; startCol?: string; startRow?: number; endCol?: string; endRow?: number } {
  const bang = range.lastIndexOf("!");
  const sheet = bang >= 0 ? range.slice(0, bang) : undefined;
  const cells = bang >= 0 ? range.slice(bang + 1) : range;
  const m = /^([A-Za-z]*)(\d*)(?::([A-Za-z]*)(\d*))?$/.exec(cells);
  if (!m) return { sheet: sheet ?? range };
  return {
    sheet,
    startCol: m[1] ? m[1].toUpperCase() : undefined,
    startRow: m[2] ? Number(m[2]) : undefined,
    endCol: m[3] ? m[3].toUpperCase() : undefined,
    endRow: m[4] ? Number(m[4]) : undefined,
  };
}

export function cellCount(rows: Cell[][]): number {
  return rows.reduce((n, r) => n + r.length, 0);
}

/**
 * Keeps whole rows while the cell total stays within `cap` and the rows' pretty-printed JSON size (estimated) within
 * `charBudget`. When rows are dropped, `nextRange` reads the rest of the
 * same range (from the API's normalised `range`, e.g. `Leads!A1:F200`).
 */
export function capRows(range: string, values: Cell[][], cap: number, charBudget = Infinity): { values: Cell[][]; truncated: boolean; totalRows: number; nextRange?: string } {
  let cells = 0;
  let chars = 0;
  let kept = 0;
  for (const row of values) {
    const size = JSON.stringify(row).length + 8 * row.length + 12;
    if (cells + row.length > cap || chars + size > charBudget) break;
    cells += row.length;
    chars += size;
    kept++;
  }
  if (kept === values.length) return { values, truncated: false, totalRows: values.length };
  const a = parseA1(range);
  const startRow = (a.startRow ?? 1) + kept;
  const sheet = a.sheet ? `${a.sheet}!` : "";
  const nextRange = `${sheet}${a.startCol ?? "A"}${startRow}${a.endCol ? `:${a.endCol}${a.endRow ?? ""}` : ""}`;
  return { values: values.slice(0, kept), truncated: true, totalRows: values.length, nextRange };
}
