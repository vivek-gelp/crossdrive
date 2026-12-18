/**
 * RFC 2822 / MIME message builder for the Gmail tools, plus the two text
 * converters: a small markdown-ish renderer for the text/html alternative and
 * html -> plain text for reading messages, plus a sanitiser for caller-supplied
 * e-mail HTML. Pure functions, no I/O.
 */

export interface MimeAttachment {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  /** Inline part of the HTML (multipart/related, referenced as `cid:<contentId>`); needs an html part. */
  inline?: boolean;
  /** Content-ID without angle brackets; required for inline parts. */
  contentId?: string;
}

export interface MimeInput {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  /** Plain-text body (LF or CRLF line endings; normalised to CRLF). */
  text: string;
  /** Optional HTML alternative of `text`. */
  html?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: MimeAttachment[];
  date?: Date;
}

const CRLF = "\r\n";

// ---- encoding helpers --------------------------------------------------------

export function base64Url(data: string | Uint8Array): string {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  return new Uint8Array(Buffer.from(b64 + "=".repeat((4 - (b64.length % 4)) % 4), "base64"));
}

const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

/** RFC 2047 encoded-word when the value is not printable ASCII. */
export function encodeHeaderWord(value: string): string {
  if (isAscii(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

export interface Mailbox {
  name?: string;
  address: string;
}

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ADDR_ATOM = "[^<>\\s@,;:\"()[\\]\\\\]+";
const ADDR_RE = new RegExp(`^${ADDR_ATOM}@${ADDR_ATOM}\\.${ADDR_ATOM}$`);
const QUOTED_NAME_RE = /^"((?:[^"\\]|\\.)*)"$/;
const UNQUOTED_NAME_BAD = /[<>",;\\]/;

/** True for a bare `local@domain` address (no name, no list, no control characters). */
export function isBareAddress(v: string): boolean {
  return ADDR_RE.test(v);
}

/**
 * Exactly one mailbox: a bare `local@domain` or `Display Name <local@domain>`, where the name is either plain (no
 * `< > " , ; \`) or a quoted string. Lists, groups and any control character (CR/LF included) give null, so a
 * recipient can never smuggle a second address or a header into the message.
 */
export function parseMailbox(value: string): Mailbox | null {
  if (typeof value !== "string" || CONTROL_RE.test(value)) return null;
  const v = value.trim();
  if (ADDR_RE.test(v)) return { address: v };
  const m = /^([^<>]*?)\s*<([^<>]+)>$/.exec(v);
  if (!m || !ADDR_RE.test(m[2]!)) return null;
  const rawName = m[1]!.trim();
  if (!rawName) return { address: m[2]! };
  const q = QUOTED_NAME_RE.exec(rawName);
  if (q) {
    const name = q[1]!.replace(/\\(.)/g, "$1").trim();
    return name ? { name, address: m[2]! } : { address: m[2]! };
  }
  if (rawName.includes('"') || UNQUOTED_NAME_BAD.test(rawName)) return null;
  return { name: rawName, address: m[2]! };
}

/** `Name <addr>` with the display name quoted or RFC 2047-encoded as needed. Throws unless `addr` is one mailbox. */
export function formatAddress(addr: string): string {
  const mb = parseMailbox(addr);
  if (!mb) throw new Error(`Not a single e-mail address: ${JSON.stringify(addr.slice(0, 200))}`);
  if (!mb.name) return mb.address;
  if (!isAscii(mb.name)) return `${encodeHeaderWord(mb.name)} <${mb.address}>`;
  if (/[()<>[\]:;@\\,."]/.test(mb.name)) return `"${mb.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" <${mb.address}>`;
  return `${mb.name} <${mb.address}>`;
}

/** Base64 body folded at 76 characters, as RFC 2045 requires. */
function base64Lines(data: string | Uint8Array): string {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return buf.toString("base64").replace(/.{1,76}/g, (line) => line + CRLF);
}

function contentDisposition(filename: string, kind: "attachment" | "inline" = "attachment"): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  if (isAscii(filename) && !/"/.test(filename)) return `Content-Disposition: ${kind}; filename="${filename}"`;
  return `Content-Disposition: ${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** A Content-ID made from a filename: letters, digits, dots, underscores and hyphens only. */
export function cidFor(filename: string): string {
  return filename.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[._-]+/, "").slice(0, 100) || "image";
}

const CID_RE = /^[A-Za-z0-9._@-]{1,200}$/;
const MIME_TYPE_RE = /^[A-Za-z0-9][\w.+-]*\/[A-Za-z0-9][\w.+-]*$/;

function filePart(a: MimeAttachment, inline: boolean): string {
  const mimeType = MIME_TYPE_RE.test(a.mimeType) ? a.mimeType : "application/octet-stream";
  const filename = a.filename.replace(/[\u0000-\u001f\u007f]/g, "_");
  const lines = [`Content-Type: ${mimeType}; name="${encodeHeaderWord(filename).replace(/"/g, "'")}"`, contentDisposition(filename, inline ? "inline" : "attachment")];
  if (inline) {
    if (!a.contentId || !CID_RE.test(a.contentId)) throw new Error(`Inline part ${filename} needs a cid of letters, digits, dots, underscores, @ and hyphens`);
    lines.push(`Content-ID: <${a.contentId}>`);
  }
  lines.push("Content-Transfer-Encoding: base64", "", base64Lines(a.bytes));
  return lines.join(CRLF);
}

/** A multipart body from already-built parts (each with its own headers). */
function multipart(kind: "mixed" | "alternative" | "related", parts: string[], extra = ""): string {
  const b = boundary(kind.slice(0, 3));
  return [`Content-Type: multipart/${kind}; boundary="${b}"${extra}`, "", ...parts.flatMap((p) => [`--${b}`, p])].join(CRLF) + `--${b}--${CRLF}`;
}

function boundary(tag: string): string {
  return `=_crossdrive_${tag}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function textPart(mime: "text/plain" | "text/html", body: string): string {
  return [`Content-Type: ${mime}; charset="UTF-8"`, "Content-Transfer-Encoding: base64", "", base64Lines(body)].join(CRLF);
}

/** Build the raw RFC 2822 message (CRLF line endings). Feed the result to `base64Url` for Gmail's `raw` field. */
export function buildMime(input: MimeInput): string {
  const to = input.to.filter(Boolean);
  if (to.length === 0 && !(input.cc ?? []).length && !(input.bcc ?? []).length) throw new Error("At least one recipient (to, cc or bcc) is required");
  const text = input.text.replace(/\r?\n/g, CRLF);

  const headers: string[] = [
    `From: ${formatAddress(input.from)}`,
    `To: ${to.map(formatAddress).join(", ")}`,
  ];
  if (input.cc?.length) headers.push(`Cc: ${input.cc.map(formatAddress).join(", ")}`);
  if (input.bcc?.length) headers.push(`Bcc: ${input.bcc.map(formatAddress).join(", ")}`);
  headers.push(`Subject: ${encodeHeaderWord(input.subject)}`);
  headers.push(`Date: ${(input.date ?? new Date()).toUTCString().replace(/GMT$/, "+0000")}`);
  if (input.inReplyTo) headers.push(`In-Reply-To: ${input.inReplyTo}`);
  if (input.references) headers.push(`References: ${input.references}`);
  headers.push("MIME-Version: 1.0");

  // Body: plain, or alternative(plain, html | related(html, inline parts)); wrapped in mixed when there are attachments.
  const inline = (input.attachments ?? []).filter((a) => a.inline);
  const regular = (input.attachments ?? []).filter((a) => !a.inline);
  if (inline.length && input.html === undefined) throw new Error("Inline images need an HTML part that references them as cid:<cid>");
  let body: string;
  if (input.html !== undefined) {
    const htmlPart = textPart("text/html", input.html.replace(/\r?\n/g, CRLF));
    const rich = inline.length ? multipart("related", [htmlPart, ...inline.map((a) => filePart(a, true))], '; type="text/html"') : htmlPart;
    body = multipart("alternative", [textPart("text/plain", text), rich]);
  } else {
    body = textPart("text/plain", text);
  }
  if (regular.length) body = multipart("mixed", [body, ...regular.map((a) => filePart(a, false))]);

  return headers.join(CRLF) + CRLF + body;
}

// ---- markdown-ish -> html ----------------------------------------------------

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Plain text as HTML lines: escaped, line breaks kept (for signatures, where markdown rendering would surprise). */
export function plainToHtml(text: string): string {
  return escapeHtml(text.replace(/\r\n/g, "\n").trim()).replace(/\n/g, "<br>");
}

/** Inline: `[text](url)`, bare http(s) links and `**bold**`, on already-escaped text. */
function inline(escaped: string): string {
  const links: string[] = [];
  const hold = (html: string) => `\u0000${links.push(html) - 1}\u0000`;
  let s = escaped.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, t: string, u: string) => hold(`<a href="${u}">${t}</a>`));
  s = s.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (u) => hold(`<a href="${u}">${u}</a>`));
  s = s.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => links[Number(i)]!);
}

const TABLE_OPEN = '<table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse;border:1px solid #ccc">';
type Align = "left" | "center" | "right" | undefined;

/** Cells of a pipe-table row: optional outer pipes, `\|` is a literal pipe. */
function tableCells(line: string): string[] {
  let s = line.trim().replace(/\\\|/g, "\u0001");
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.replace(/\u0001/g, "|").trim());
}

const hasPipe = (line: string) => /(^|[^\\])\|/.test(line);

/** Alignments of a separator row (`|---|:---:|---:|`), or null when `line` is not one. */
function separatorRow(line: string): Align[] | null {
  if (!line.includes("|") || !/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line)) return null;
  return tableCells(line).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : undefined));
}

function renderTable(header: string[], aligns: Align[], rows: string[][]): string {
  const cell = (tag: "th" | "td", text: string, i: number) => {
    const align = aligns[i];
    const style = tag === "th" ? `background:#f2f2f2;text-align:${align ?? "left"}` : align ? `text-align:${align}` : "";
    return `<${tag}${style ? ` style="${style}"` : ""}>${inline(escapeHtml(text))}</${tag}>`;
  };
  const fit = (r: string[]) => header.map((_h, i) => r[i] ?? "");
  const head = `<thead><tr>${header.map((h, i) => cell("th", h, i)).join("")}</tr></thead>`;
  const body = rows.length ? `<tbody>${rows.map((r) => `<tr>${fit(r).map((c, i) => cell("td", c, i)).join("")}</tr>`).join("")}</tbody>` : "";
  return TABLE_OPEN + head + body + "</table>";
}

/**
 * Render plain text to simple HTML: blank-line separated paragraphs, `<br>`
 * within a paragraph, `- ` / `* ` bullet lines as a list, `#`..`###` headings,
 * GitHub-style pipe tables (header, separator row, body rows), links and bold.
 */
export function renderHtml(text: string): string {
  const blocks = text.replace(/\r\n/g, "\n").split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const out: string[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    let para: string[] = [];
    let items: string[] = [];
    const flushPara = () => {
      if (para.length) out.push(`<p>${para.map((l) => inline(escapeHtml(l))).join("<br>")}</p>`);
      para = [];
    };
    const flushList = () => {
      if (items.length) out.push(`<ul>${items.map((l) => `<li>${inline(escapeHtml(l))}</li>`).join("")}</ul>`);
      items = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const next = lines[i + 1];
      const header = hasPipe(line) ? tableCells(line) : null;
      const aligns = header && next !== undefined ? separatorRow(next) : null;
      if (header && aligns && aligns.length === header.length) {
        flushPara();
        flushList();
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && hasPipe(lines[i]!)) rows.push(tableCells(lines[i++]!));
        i--;
        out.push(renderTable(header, aligns, rows));
        continue;
      }
      const heading = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) {
        flushPara();
        flushList();
        const n = heading[1]!.length;
        out.push(`<h${n}>${inline(escapeHtml(heading[2]!))}</h${n}>`);
        continue;
      }
      const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
      if (bullet) {
        flushPara();
        items.push(bullet[1]!);
      } else {
        flushList();
        para.push(line);
      }
    }
    flushPara();
    flushList();
  }
  return out.join("");
}

// ---- e-mail html sanitising --------------------------------------------------

/** Elements removed with everything inside them. */
const DROP_WITH_CONTENT = new Set(["script", "iframe", "object", "embed", "applet", "frameset", "frame", "noembed", "noframes", "noscript", "textarea", "select", "button", "svg", "math", "xmp", "plaintext"]);
/** Elements whose tags are removed but whose content stays. */
const DROP_TAG = new Set(["form", "input", "link", "meta", "base", "option", "optgroup", "isindex", "template"]);
const DROP_RE = new RegExp(`<\\/?(${[...DROP_WITH_CONTENT, ...DROP_TAG].join("|")})\\b`, "gi");
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "background", "poster", "lowsrc", "dynsrc", "xlink:href", "srcset", "cite", "longdesc", "data", "codebase"]);
const ATTR_ENTITIES: Record<string, string> = { colon: ":", tab: "\t", newline: "\n", lpar: "(", rpar: ")", sol: "/", bsol: "\\" };
const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

/** Index just past the tag starting at `start`, with quotes after `=` honoured as a browser does; `s.length` when unterminated. */
function endOfTag(s: string, start: number): number {
  let i = start + 1;
  while (i < s.length) {
    const c = s[i]!;
    if (c === ">") return i + 1;
    i++;
    if (c === "=") {
      while (isSpace(s[i])) i++;
      const q = s[i];
      if (q === '"' || q === "'") {
        const j = s.indexOf(q, i + 1);
        if (j === -1) return s.length;
        i = j + 1;
      }
    }
  }
  return s.length;
}

/** One pass removing the DROP_* elements; content too for DROP_WITH_CONTENT. */
function dropElements(s: string): string {
  let out = "";
  let i = 0;
  const noCloseFrom = new Map<string, number>();
  DROP_RE.lastIndex = 0;
  for (let m = DROP_RE.exec(s); m; m = DROP_RE.exec(s)) {
    const start = m.index;
    const name = m[1]!.toLowerCase();
    let next = endOfTag(s, start);
    if (m[0][1] !== "/" && DROP_WITH_CONTENT.has(name) && next < s.length && (noCloseFrom.get(name) ?? Infinity) > next) {
      const close = new RegExp(`</${name}\\b`, "gi");
      close.lastIndex = next;
      const c = close.exec(s);
      if (c) next = endOfTag(s, c.index);
      else noCloseFrom.set(name, next);
    }
    out += s.slice(i, start);
    i = next;
    DROP_RE.lastIndex = next;
  }
  return out + s.slice(i);
}

/** Attribute value as a browser would read it, for the safety checks only. */
function attrText(v: string): string {
  return decodeEntities(v.replace(/&(colon|tab|newline|lpar|rpar|sol|bsol);/gi, (_m, e: string) => ATTR_ENTITIES[e.toLowerCase()]!));
}

function unsafeUrl(value: string): boolean {
  const v = value.replace(/[\u0000- \u007f]/g, "").toLowerCase();
  if (/^data:image\/(png|jpe?g|gif)[;,]/.test(v)) return false;
  return /(^|,)(javascript|vbscript|livescript|data):/.test(v);
}

const unsafeCss = (css: string) => /expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding|behavior\s*:|@import/i.test(css.replace(/\\|\/\*[\s\S]*?\*\//g, ""));

/** A `<style>` element's CSS without `@import`, `expression(`, `-moz-binding`, `behavior:`, script URLs or markup. */
function cleanCss(css: string): string {
  return css
    .replace(/</g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@import[^;]*;?/gi, "")
    .replace(/url\(\s*["']?\s*(?:javascript|vbscript)\s*:[^;}]*/gi, "none")
    .replace(/expression\s*\(/gi, "invalid(")
    .replace(/-moz-binding\s*:[^;}]*/gi, "")
    .replace(/behavior\s*:[^;}]*/gi, "");
}

/** Parse the start tag at `start` like a browser and rebuild it with only safe attributes; null when unterminated. */
function cleanStartTag(s: string, start: number): { html: string; name: string; end: number } | null {
  let i = start + 1;
  while (i < s.length && !isSpace(s[i]) && s[i] !== "/" && s[i] !== ">") i++;
  const name = s.slice(start + 1, i);
  const kept: string[] = [];
  let selfClosing = false;
  for (;;) {
    while (isSpace(s[i]) || s[i] === "/") selfClosing = s[i++] === "/";
    if (i >= s.length) return null;
    if (s[i] === ">") break;
    selfClosing = false;
    const n0 = i++;
    while (i < s.length && !isSpace(s[i]) && s[i] !== "/" && s[i] !== ">" && s[i] !== "=") i++;
    const attr = s.slice(n0, i);
    let value: string | undefined;
    let j = i;
    while (isSpace(s[j])) j++;
    if (s[j] === "=") {
      j++;
      while (isSpace(s[j])) j++;
      const q = s[j];
      if (q === '"' || q === "'") {
        const e = s.indexOf(q, j + 1);
        if (e === -1) return null;
        value = s.slice(j + 1, e);
        i = e + 1;
      } else {
        const v0 = j;
        while (j < s.length && !isSpace(s[j]) && s[j] !== ">") j++;
        value = s.slice(v0, j);
        i = j;
      }
    }
    const lower = attr.toLowerCase();
    if (!/^[a-z_][a-z0-9_:.-]*$/.test(lower) || lower.startsWith("on") || lower === "srcdoc" || lower === "formaction") continue;
    if (value !== undefined && URL_ATTRS.has(lower) && unsafeUrl(attrText(value))) continue;
    if (value !== undefined && lower === "style" && unsafeCss(attrText(value))) continue;
    kept.push(value === undefined ? attr : `${attr}="${value.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}"`);
  }
  return { html: `<${name}${kept.map((k) => " " + k).join("")}${selfClosing ? " /" : ""}>`, name: name.toLowerCase(), end: i + 1 };
}

/** Rebuild every start tag; comments, doctypes and end tags are copied, `<style>`/`<title>` content handled as raw text. */
function cleanTags(s: string): string {
  let out = "";
  let i = 0;
  for (let lt = s.indexOf("<"); lt !== -1; lt = s.indexOf("<", i)) {
    out += s.slice(i, lt);
    const next = s[lt + 1] ?? "";
    if (s.startsWith("<!--", lt)) {
      const abrupt = /^<!---?>/.exec(s.slice(lt, lt + 6));
      let end = s.length;
      if (abrupt) end = lt + abrupt[0].length;
      else {
        const close = /--!?>/g;
        close.lastIndex = lt + 4;
        const c = close.exec(s);
        if (c) end = c.index + c[0].length;
      }
      out += s.slice(lt, end);
      i = end;
    } else if (next === "!" || next === "?" || (next === "/" && !/[a-zA-Z]/.test(s[lt + 2] ?? ""))) {
      const gt = s.indexOf(">", lt + 1);
      i = gt === -1 ? s.length : gt + 1;
      out += s.slice(lt, i);
    } else if (next === "/") {
      i = endOfTag(s, lt);
      out += s.slice(lt, i);
    } else if (/[a-zA-Z]/.test(next)) {
      const tag = cleanStartTag(s, lt);
      if (!tag) return out;
      out += tag.html;
      i = tag.end;
      if (tag.name === "style" || tag.name === "title") {
        const close = new RegExp(`</${tag.name}[\\s/>]`, "gi");
        close.lastIndex = i;
        const c = close.exec(s);
        const raw = s.slice(i, c ? c.index : s.length);
        out += tag.name === "style" ? cleanCss(raw) : raw.replace(/</g, "&lt;");
        i = c ? c.index : s.length;
      }
    } else {
      out += "<";
      i = lt + 1;
    }
  }
  return out + s.slice(i);
}

/**
 * Make caller-supplied e-mail HTML safe to send: drops scripts, frames, plug-ins,
 * SVG/MathML and form controls, every `on*` handler, `javascript:`/`vbscript:`/`data:`
 * URLs (inline png/jpeg/gif images excepted) and script-capable CSS. `<style>`,
 * tables and inline styles stay, since e-mail layouts depend on them. Tags are
 * tokenised the way a browser does; mail clients sanitise again on display.
 */
export function sanitizeEmailHtml(html: string): string {
  let s = html.replace(/\u0000/g, "");
  for (let pass = 0; ; pass++) {
    const next = dropElements(s);
    if (next === s) break;
    if (pass >= 20) throw new Error("html is too deeply nested to sanitise");
    s = next;
  }
  return cleanTags(s);
}

// ---- html -> text ------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    const key = e.toLowerCase();
    if (key.startsWith("#x")) return String.fromCodePoint(parseInt(key.slice(2), 16));
    if (key.startsWith("#")) return String.fromCodePoint(parseInt(key.slice(1), 10));
    return ENTITIES[key] ?? m;
  });
}

/** Plain text rendering of an HTML body: block tags become line breaks, list items bullets, links keep their URL. */
export function htmlToText(html: string): string {
  let s = html.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/\s+/g, " ");
  s = s.replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const t = inner.replace(/<[^>]+>/g, "").trim();
    const url = decodeEntities(href.trim());
    return !t ? url : t === url || !/^https?:/i.test(url) ? t : `${t} (${url})`;
  });
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(/<\/(p|div|tr|table|ul|ol|h[1-6]|blockquote|pre|section|article|header|footer)>/gi, "\n\n");
  s = s.replace(/<(p|div|tr|h[1-6]|blockquote|pre)\b[^>]*>/gi, "\n");
  s = s.replace(/<\/(td|th)>/gi, "\t");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/g, "").replace(/^[ \t]+/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
