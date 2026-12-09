/** {{key}} / {{key|fallback}} placeholders shared by mail_merge templates and doc_from_template. */
const PH_RE = /\{\{\s*([^{}|]*?)\s*(?:\|([^{}]*))?\}\}/g;

export function placeholderNames(template: string): string[] {
  return [...template.matchAll(PH_RE)].map((m) => m[1]!.trim());
}

export interface PlaceholderToken {
  /** The placeholder exactly as written, e.g. `{{ Name | there }}`. */
  token: string;
  name: string;
  fallback?: string;
}

/** Every placeholder in `text`, as written (doc_from_template replaces these tokens one by one). */
export function placeholderTokens(text: string): PlaceholderToken[] {
  return [...text.matchAll(PH_RE)].map((m) => ({ token: m[0], name: m[1]!.trim(), ...(m[2] !== undefined ? { fallback: m[2] } : {}) }));
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export type Row = Record<string, string>;

/** Fill {{column}} / {{column|fallback}} from `row` (keys lower-case). html: values escaped; subject: no CR/LF. */
export function renderTemplate(template: string, row: Row, kind: "html" | "text" | "subject"): string {
  const out = template.replace(PH_RE, (_m, name: string, fallback: string | undefined) => {
    const v = row[name.trim().toLowerCase()] ?? "";
    const value = v.trim() === "" ? (fallback ?? "") : v;
    return kind === "html" ? escapeHtml(value) : value;
  });
  return kind === "subject" ? out.replace(/[\r\n]+/g, " ").trim() : out;
}
