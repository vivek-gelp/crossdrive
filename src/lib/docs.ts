/**
 * Google Docs v1 client and the pure helpers behind the doc_* tools: a small markdown subset (`#`/`##`/`###`
 * headings, `- ` bullets, `**bold**`) turned into one documents.batchUpdate that appends at the end of the body, and
 * occurrence counting for dry runs of replaceAllText. Indices are UTF-16 code units, like JavaScript strings.
 */
import type { FetchLike } from "./drive";
import { OfficeClient } from "./office-api";

export const DOC_MIME = "application/vnd.google-apps.document";
export const DOCX_MIMES = ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/msword", "application/rtf", "application/vnd.oasis.opendocument.text"];

interface TextRun {
  content?: string;
}
interface Paragraph {
  elements?: { textRun?: TextRun }[];
  bullet?: unknown;
}
export interface StructuralElement {
  startIndex?: number;
  endIndex?: number;
  paragraph?: Paragraph;
  table?: { tableRows?: { tableCells?: { content?: StructuralElement[] }[] }[] };
  tableOfContents?: { content?: StructuralElement[] };
  sectionBreak?: unknown;
}
export interface GoogleDocument {
  documentId: string;
  title?: string;
  body?: { content?: StructuralElement[] };
  headers?: Record<string, { content?: StructuralElement[] }>;
  footers?: Record<string, { content?: StructuralElement[] }>;
  footnotes?: Record<string, { content?: StructuralElement[] }>;
}

export type DocRequest = Record<string, unknown>;

export class DocsClient {
  private readonly c: OfficeClient;

  constructor(accessToken: string, fetchImpl: FetchLike = fetch, base?: string) {
    this.c = new OfficeClient("docs", accessToken, fetchImpl, base);
  }

  get(id: string): Promise<GoogleDocument> {
    return this.c.request<GoogleDocument>("GET", `/v1/documents/${encodeURIComponent(id)}`);
  }

  /** documents.create in the account's My Drive root; the caller moves it into its folder through Drive. */
  create(title: string): Promise<GoogleDocument> {
    return this.c.request<GoogleDocument>("POST", "/v1/documents", { title });
  }

  batchUpdate(id: string, requests: DocRequest[]): Promise<{ replies?: Record<string, unknown>[] }> {
    return this.c.request("POST", `/v1/documents/${encodeURIComponent(id)}:batchUpdate`, { requests });
  }
}

function paragraphText(p: Paragraph): string {
  return (p.elements ?? []).map((e) => e.textRun?.content ?? "").join("");
}

function collect(content: StructuralElement[] | undefined, out: string[]) {
  for (const el of content ?? []) {
    if (el.paragraph) out.push(paragraphText(el.paragraph));
    for (const row of el.table?.tableRows ?? []) for (const cell of row.tableCells ?? []) collect(cell.content, out);
    if (el.tableOfContents) collect(el.tableOfContents.content, out);
  }
}

/** Every paragraph's text (body, tables, headers, footers, footnotes): what replaceAllText searches. */
export function documentParagraphs(doc: GoogleDocument): string[] {
  const out: string[] = [];
  collect(doc.body?.content, out);
  for (const part of [doc.headers, doc.footers, doc.footnotes]) for (const seg of Object.values(part ?? {})) collect(seg.content, out);
  return out;
}

/** Non-overlapping occurrences of `find` in `texts` (each searched separately; a match never spans paragraphs). */
export function countOccurrences(texts: string[], find: string, matchCase: boolean): number {
  if (!find) return 0;
  const needle = matchCase ? find : find.toLowerCase();
  let n = 0;
  for (const t of texts) {
    const hay = matchCase ? t : t.toLowerCase();
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  }
  return n;
}

export type ParaStyle = "NORMAL_TEXT" | "HEADING_1" | "HEADING_2" | "HEADING_3";

export interface MdParagraph {
  text: string;
  style: ParaStyle;
  bullet: boolean;
  /** Bold spans as [start, end) offsets into `text`. */
  bold: [number, number][];
}

/** Parses the supported markdown subset, one paragraph per line; trailing blank lines are dropped. */
export function parseMarkdown(input: string): MdParagraph[] {
  const lines = input.replace(/\r\n?/g, "\n").replace(/\s+$/, "").split("\n");
  if (lines.length === 1 && lines[0] === "") return [];
  return lines.map((line) => {
    let style: ParaStyle = "NORMAL_TEXT";
    let bullet = false;
    let rest = line;
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    const b = /^\s*[-*]\s+(.*)$/.exec(line);
    if (h) {
      style = (["HEADING_1", "HEADING_2", "HEADING_3"] as const)[h[1]!.length - 1]!;
      rest = h[2]!;
    } else if (b) {
      bullet = true;
      rest = b[1]!;
    }
    const bold: [number, number][] = [];
    let text = "";
    let last = 0;
    for (const m of rest.matchAll(/\*\*(.+?)\*\*/g)) {
      text += rest.slice(last, m.index);
      bold.push([text.length, text.length + m[1]!.length]);
      text += m[1]!;
      last = m.index! + m[0].length;
    }
    text += rest.slice(last);
    return { text, style, bullet, bold };
  });
}

/** The body's last structural element: its endIndex is the body end, and whether it is an empty paragraph. */
function bodyTail(doc: GoogleDocument): { end: number; emptyLast: boolean; bulletLast: boolean } {
  const content = doc.body?.content ?? [];
  const last = content[content.length - 1];
  if (!last) return { end: 2, emptyLast: true, bulletLast: false };
  const end = last.endIndex ?? 2;
  const text = last.paragraph ? paragraphText(last.paragraph) : "x";
  return { end, emptyLast: text === "\n" || text === "", bulletLast: !!last.paragraph?.bullet };
}

/**
 * The batchUpdate requests that append `paras` at the end of the body: one insertText before the final newline
 * (starting a new paragraph unless the last one is empty), then paragraph styles, bullets and bold spans. Ranges never
 * include the body's final newline.
 */
export function appendRequests(doc: GoogleDocument, paras: MdParagraph[]): { requests: DocRequest[]; chars: number } {
  const { end, emptyLast, bulletLast } = bodyTail(doc);
  const insertAt = Math.max(end - 1, 1);
  const prefix = emptyLast ? "" : "\n";
  const full = prefix + paras.map((p) => p.text).join("\n");
  const docEnd = end + full.length;
  const limit = docEnd - 1;
  const range = (s: number, e: number) => ({ startIndex: s, endIndex: Math.min(e, limit) });
  const ok = (s: number, e: number) => Math.min(e, limit) > s;

  const requests: DocRequest[] = [{ insertText: { location: { index: insertAt }, text: full } }];
  const first = insertAt + prefix.length;
  const spans: { start: number; end: number; p: MdParagraph }[] = [];
  let pos = first;
  for (const p of paras) {
    spans.push({ start: pos, end: pos + p.text.length + 1, p });
    pos += p.text.length + 1;
  }
  if (ok(first, pos)) {
    requests.push({ updateTextStyle: { range: range(first, pos), textStyle: { bold: false }, fields: "bold" } });
    if (bulletLast) requests.push({ deleteParagraphBullets: { range: range(first, pos) } });
  }
  for (const s of spans) {
    const e = s.p.text.length ? s.start + s.p.text.length : s.end;
    if (ok(s.start, e)) requests.push({ updateParagraphStyle: { range: range(s.start, e), paragraphStyle: { namedStyleType: s.p.style }, fields: "namedStyleType" } });
  }
  for (let i = 0; i < spans.length; ) {
    if (!spans[i]!.p.bullet) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < spans.length && spans[j + 1]!.p.bullet) j++;
    const s = spans[i]!.start;
    const e = spans[j]!.start + Math.max(spans[j]!.p.text.length, 1);
    if (ok(s, e)) requests.push({ createParagraphBullets: { range: range(s, e), bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } });
    i = j + 1;
  }
  for (const s of spans) {
    for (const [a, b] of s.p.bold) if (ok(s.start + a, s.start + b)) requests.push({ updateTextStyle: { range: range(s.start + a, s.start + b), textStyle: { bold: true }, fields: "bold" } });
  }
  return { requests, chars: full.length };
}
