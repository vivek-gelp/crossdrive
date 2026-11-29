/**
 * Atlassian Cloud helpers for the atlassian_* tools: the site host, error mapping, argument schemas, ADF and
 * Confluence storage conversion, and result shaping. Docs: Jira REST v3
 * (https://developer.atlassian.com/cloud/jira/platform/rest/v3/), Confluence REST v2
 * (https://developer.atlassian.com/cloud/confluence/rest/v2/) and the v1 CQL search.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";

type Obj = Record<string, unknown>;

/** `acme.atlassian.net`: the only host a label's requests may reach. */
export const SITE_HOST_RE = /^[a-z0-9][a-z0-9-]*\.atlassian\.net$/;
/** What the connect form accepts: a bare host or an https URL on it (any path, no user, no port). */
export const SITE_FIELD_RE = /^(https:\/\/)?[a-z0-9][a-z0-9-]*\.atlassian\.net(\/\S*)?$/i;

/** Normalise a pasted site (bare host or URL) to its lower-case host; throws unless it is `<name>.atlassian.net`. */
export function siteHost(config: Record<string, string>): string {
  const raw = (config.site ?? "").trim().toLowerCase();
  const host = raw.replace(/^https:\/\//, "").split("/")[0] ?? "";
  if (!SITE_FIELD_RE.test(raw) || !SITE_HOST_RE.test(host)) throw new Error("Jira & Confluence: the site must be <name>.atlassian.net (Atlassian Cloud only).");
  return host;
}

// ---------------------------------------------------------------------------------------------------------------
// Requests and errors

export class AtlassianError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "AtlassianError";
  }
}

/** Jira (`errorMessages`, `errors` map) and Confluence (`errors[].title`, `message`) error bodies, in plain words. */
function errorText(text: string): string {
  try {
    const j = JSON.parse(text) as Obj;
    const parts: string[] = [];
    if (Array.isArray(j.errorMessages)) parts.push(...j.errorMessages.filter((x): x is string => typeof x === "string"));
    if (j.errors && typeof j.errors === "object" && !Array.isArray(j.errors)) for (const [k, v] of Object.entries(j.errors as Obj)) parts.push(`${k}: ${String(v)}`);
    if (Array.isArray(j.errors)) for (const e of j.errors as Obj[]) parts.push(String(e?.title ?? e?.detail ?? e?.message ?? ""));
    for (const k of ["message", "detail", "title"]) if (typeof j[k] === "string") parts.push(j[k] as string);
    return [...new Set(parts.filter(Boolean))].join("; ").slice(0, 300);
  } catch {
    return text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  }
}

function product(path: string): "Confluence" | "Jira" {
  return path.startsWith("/wiki/") ? "Confluence" : "Jira";
}

function mapError(status: number, method: string, path: string, detail: string, retryAfter: string | null): AtlassianError {
  const p = product(path);
  const what = `${p} ${method} ${path} failed (${status}${detail ? `: ${detail}` : ""})`;
  if (status === 401) {
    return new AtlassianError(
      `${what}. Atlassian rejected the e-mail and API token: the token was revoked or expired, or the e-mail is not the token's Atlassian account. A token "with scopes" does not work on the site address; use a classic API token. Replace it on /connect (Replace token…).`,
      status,
    );
  }
  if (status === 403) return new AtlassianError(`${what}. The Atlassian account behind the token lacks the ${p} permission for this (for example Browse projects, Create issues, Edit issues, Add comments, Transition issues; or View, Add page, Add comment in the Confluence space). Ask a site or project admin; nothing was changed.`, status);
  if (status === 404) {
    return new AtlassianError(
      p === "Confluence"
        ? `${what}. Not found, or the account cannot see it. If every Confluence call fails like this, the site has no Confluence or the account has no Confluence access.`
        : `${what}. Not found, or the account cannot see it (Jira answers 404 for items you lack Browse permission for).`,
      status,
    );
  }
  if (status === 429) return new AtlassianError(`${what}. Atlassian's rate limit was hit and retries ran out${retryAfter ? `; retry after ${retryAfter} seconds` : "; retry in a minute"}.`, status);
  if (status === 410) return new AtlassianError(`${what}. Atlassian has removed this endpoint.`, status);
  return new AtlassianError(`${what}.`, status);
}

export interface Req {
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
}

/** One request through the guarded client; Atlassian errors are mapped to plain words (401, 403, 404, 429). */
export async function call<T = Obj>(api: ServiceApi, method: string, path: string, opts: Req = {}): Promise<{ data: T; status: number }> {
  const u = api.url(path, opts.query);
  const headers: Record<string, string> = {};
  let body: string | undefined;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers["Content-Type"] = "application/json";
  }
  const res = await api.fetch(u.toString(), { method, headers, body });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw mapError(res.status, method, u.pathname, errorText(text), res.headers.get("retry-after"));
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { data: data as T, status: res.status };
}

export async function get<T = Obj>(api: ServiceApi, path: string, query?: Req["query"]): Promise<T> {
  return (await call<T>(api, "GET", path, { query })).data;
}

export const isStatus = (e: unknown, s: number) => e instanceof AtlassianError && e.status === s;

// ---------------------------------------------------------------------------------------------------------------
// Arguments

export const issueKeyArg = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,254}-\d{1,12}$/, "an issue key looks like ABC-123")
  .describe("Issue key, e.g. ABC-123");
export const projectKeyArg = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,254}$/, "a project key looks like ABC")
  .describe("Project key, e.g. ABC");
export const idArg = z.string().regex(/^\d{1,20}$/, "a Confluence id is a number, e.g. 123456");
export const accountIdArg = z.string().regex(/^[A-Za-z0-9:_-]{1,128}$/, "an Atlassian accountId, from atlassian_jira_users");
export const cursorArg = z.string().min(1).max(2000).regex(/^[A-Za-z0-9_\-=.%+/]+$/, "pass the cursor exactly as returned");
export const labelsArg = z.array(z.string().regex(/^\S{1,255}$/, "Jira labels have no spaces")).max(50);

export const issuePath = (key: string) => `/rest/api/3/issue/${encodeURIComponent(key.toUpperCase())}`;
export const pagePath = (id: string) => `/wiki/api/v2/pages/${id}`;

// ---------------------------------------------------------------------------------------------------------------
// Atlassian Document Format (Jira descriptions and comments) -> text

const MAX_DEPTH = 40;

function adfInline(n: Obj): string {
  const t = n.type;
  const attrs = (n.attrs ?? {}) as Obj;
  if (t === "text") {
    let s = String(n.text ?? "");
    const marks = Array.isArray(n.marks) ? (n.marks as Obj[]) : [];
    for (const m of marks) {
      if (m.type === "code") s = `\`${s}\``;
      else if (m.type === "strong") s = `**${s}**`;
      else if (m.type === "em") s = `*${s}*`;
      else if (m.type === "strike") s = `~~${s}~~`;
      else if (m.type === "link" && typeof (m.attrs as Obj | undefined)?.href === "string") s = `${s} (${String((m.attrs as Obj).href)})`;
    }
    return s;
  }
  if (t === "hardBreak") return "\n";
  if (t === "mention") return String(attrs.text ?? "@someone");
  if (t === "emoji") return String(attrs.text ?? attrs.shortName ?? "");
  if (t === "inlineCard" || t === "blockCard" || t === "embedCard") return String(attrs.url ?? "");
  if (t === "status") return `[${String(attrs.text ?? "")}]`;
  if (t === "date") return Number.isFinite(Number(attrs.timestamp)) ? new Date(Number(attrs.timestamp)).toISOString().slice(0, 10) : "";
  if (t === "media" || t === "mediaInline") return `[attachment${attrs.alt ? `: ${String(attrs.alt)}` : ""}]`;
  return "";
}

function adfBlock(n: Obj, depth: number, listPrefix = ""): string {
  if (depth > MAX_DEPTH) return "";
  const kids = Array.isArray(n.content) ? (n.content as Obj[]) : [];
  const inline = () => kids.map((k) => (isInlineNode(k) ? adfInline(k) : adfBlock(k, depth + 1))).join("");
  const blocks = (sep = "\n\n") => kids.map((k) => adfBlock(k, depth + 1)).filter((s) => s !== "").join(sep);
  switch (n.type) {
    case "doc":
      return blocks();
    case "paragraph":
      return inline();
    case "heading":
      return `${"#".repeat(Math.min(Math.max(Number((n.attrs as Obj | undefined)?.level ?? 1), 1), 6))} ${inline()}`;
    case "bulletList":
    case "orderedList":
      return kids
        .map((li, i) => {
          const mark = n.type === "orderedList" ? `${i + 1}. ` : "- ";
          const text = adfBlock(li, depth + 1, listPrefix + "  ");
          return `${listPrefix}${mark}${text.replace(/\n/g, `\n${listPrefix}  `)}`;
        })
        .join("\n");
    case "listItem":
    case "taskItem":
      return kids.map((k) => adfBlock(k, depth + 1)).filter(Boolean).join("\n");
    case "taskList":
      return kids.map((k) => `- [${(k.attrs as Obj | undefined)?.state === "DONE" ? "x" : " "}] ${adfBlock(k, depth + 1)}`).join("\n");
    case "codeBlock":
      return `\`\`\`\n${kids.map((k) => String(k.text ?? "")).join("")}\n\`\`\``;
    case "blockquote":
      return blocks()
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
    case "rule":
      return "---";
    case "panel":
    case "expand":
    case "nestedExpand":
    case "layoutSection":
    case "layoutColumn":
    case "mediaSingle":
    case "mediaGroup":
      return [(n.attrs as Obj | undefined)?.title ? String((n.attrs as Obj).title) : "", blocks()].filter(Boolean).join("\n");
    case "table":
      return kids.map((row) => adfBlock(row, depth + 1)).join("\n");
    case "tableRow":
      return `| ${kids.map((cell) => adfBlock(cell, depth + 1).replace(/\n+/g, " ")).join(" | ")} |`;
    case "tableHeader":
    case "tableCell":
      return blocks(" ");
    default:
      return isInlineNode(n) ? adfInline(n) : blocks();
  }
}

function isInlineNode(n: Obj): boolean {
  return ["text", "hardBreak", "mention", "emoji", "inlineCard", "status", "date", "mediaInline"].includes(String(n.type));
}

/** Plain, markdown-ish text of an ADF document (Jira v3 descriptions and comments); strings pass through. */
export function adfToText(doc: unknown): string {
  if (doc === null || doc === undefined) return "";
  if (typeof doc === "string") return doc;
  if (typeof doc !== "object") return "";
  return adfBlock(doc as Obj, 0).replace(/\n{3,}/g, "\n\n").trim();
}

// ---------------------------------------------------------------------------------------------------------------
// Markdown-ish text -> ADF (Jira) and -> Confluence storage format

type Inline = { text: string; mark?: "strong" | "code" };
type Block = { kind: "p"; lines: Inline[][] } | { kind: "h"; level: number; text: Inline[] } | { kind: "ul" | "ol"; items: Inline[][] } | { kind: "code"; text: string };

/** `**bold**` and `` `code` `` only; everything else is literal text. */
function inlines(s: string): Inline[] {
  const out: Inline[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let last = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > last) out.push({ text: s.slice(last, m.index) });
    out.push(m[1] !== undefined ? { text: m[1], mark: "strong" } : { text: m[2]!, mark: "code" });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ text: s.slice(last) });
  return out.filter((x) => x.text.length > 0);
}

/** Paragraphs (blank-line separated), `#` headings, `-`/`*` and `1.` lists, ``` fenced code. */
export function parseText(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: "p", lines: para.map(inlines) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line)) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]!); i++) code.push(lines[i]!);
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      blocks.push({ kind: "h", level: h[1]!.length, text: inlines(h[2]!) });
      continue;
    }
    const li = /^\s*(?:([-*])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (li) {
      flush();
      const kind = li[1] ? "ul" : "ol";
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === kind) prev.items.push(inlines(li[3]!));
      else blocks.push({ kind, items: [inlines(li[3]!)] });
      continue;
    }
    if (line.trim() === "") flush();
    else para.push(line);
  }
  flush();
  return blocks;
}

function adfInlines(xs: Inline[]): Obj[] {
  return xs.map((x) => ({ type: "text", text: x.text, ...(x.mark ? { marks: [{ type: x.mark }] } : {}) }));
}

/** A minimal, valid ADF document for Jira v3 fields (description, comment body). */
export function textToAdf(text: string): Obj {
  const content: Obj[] = [];
  for (const b of parseText(text)) {
    if (b.kind === "p") {
      const parts: Obj[] = [];
      b.lines.forEach((l, i) => {
        if (i > 0) parts.push({ type: "hardBreak" });
        parts.push(...adfInlines(l));
      });
      if (parts.some((p) => p.type === "text")) content.push({ type: "paragraph", content: parts });
    } else if (b.kind === "h") {
      if (b.text.length) content.push({ type: "heading", attrs: { level: b.level }, content: adfInlines(b.text) });
    } else if (b.kind === "code") {
      content.push({ type: "codeBlock", ...(b.text ? { content: [{ type: "text", text: b.text }] } : {}) });
    } else {
      content.push({ type: b.kind === "ul" ? "bulletList" : "orderedList", content: b.items.map((it) => ({ type: "listItem", content: [{ type: "paragraph", ...(it.length ? { content: adfInlines(it) } : {}) }] })) });
    }
  }
  return { type: "doc", version: 1, content };
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function storageInlines(xs: Inline[]): string {
  return xs.map((x) => (x.mark === "strong" ? `<strong>${escapeHtml(x.text)}</strong>` : x.mark === "code" ? `<code>${escapeHtml(x.text)}</code>` : escapeHtml(x.text))).join("");
}

/** Confluence storage format (XHTML) from markdown-ish text. Every character of the input is escaped; no links, macros or attributes. */
export function textToStorage(text: string): string {
  return parseText(text)
    .map((b) => {
      if (b.kind === "p") return `<p>${b.lines.map(storageInlines).join("<br />")}</p>`;
      if (b.kind === "h") return `<h${b.level}>${storageInlines(b.text)}</h${b.level}>`;
      if (b.kind === "code") return `<pre>${escapeHtml(b.text)}</pre>`;
      return `<${b.kind}>${b.items.map((it) => `<li>${storageInlines(it)}</li>`).join("")}</${b.kind}>`;
    })
    .join("");
}

// ---------------------------------------------------------------------------------------------------------------
// Confluence storage / view HTML -> text

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Readable text from Confluence storage (or view) HTML: blocks become lines, lists `-`, headings `#`, code kept. */
export function storageToText(html: string): string {
  let s = html;
  s = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, c: string) => escapeHtml(c));
  s = s.replace(/<ac:parameter\b[^>]*>[\s\S]*?<\/ac:parameter>/gi, "");
  s = s.replace(/<ri:attachment\b[^>]*ri:filename="([^"]*)"[^>]*\/?>/gi, " [attachment: $1] ");
  s = s.replace(/<ri:user\b[^>]*\/?>/gi, " @user ");
  s = s.replace(/<ri:page\b[^>]*ri:content-title="([^"]*)"[^>]*\/?>/gi, " [page: $1] ");
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<h([1-6])\b[^>]*>/gi, (_m, l: string) => `\n\n${"#".repeat(Number(l))} `);
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<(td|th)\b[^>]*>/gi, "| ");
  s = s.replace(/<\/(td|th)>/gi, " ");
  s = s.replace(/<\/tr>/gi, "|\n");
  s = s.replace(/<\/(p|div|h[1-6]|pre|blockquote|table|ul|ol|ac:structured-macro|ac:task)>/gi, "\n\n");
  s = s.replace(/<(p|div|pre|blockquote|table)\b[^>]*>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------------------------------------------
// Shaping

const person = (u: unknown) => (u && typeof u === "object" ? { accountId: (u as Obj).accountId ?? null, name: (u as Obj).displayName ?? null } : null);
const named = (x: unknown) => (x && typeof x === "object" ? (((x as Obj).name as string | undefined) ?? null) : null);

export const ISSUE_LIST_FIELDS = "summary,status,issuetype,priority,assignee,reporter,labels,project,parent,created,updated,duedate";

export function shapeIssueSummary(i: Obj, host: string) {
  const f = (i.fields ?? {}) as Obj;
  const status = (f.status ?? {}) as Obj;
  return {
    key: i.key,
    id: i.id,
    summary: f.summary ?? null,
    type: named(f.issuetype),
    status: named(f.status),
    statusCategory: ((status.statusCategory ?? {}) as Obj).name ?? null,
    priority: named(f.priority),
    assignee: person(f.assignee),
    reporter: person(f.reporter),
    labels: Array.isArray(f.labels) ? f.labels : [],
    project: ((f.project ?? {}) as Obj).key ?? null,
    parent: ((f.parent ?? {}) as Obj).key ?? null,
    created: f.created ?? null,
    updated: f.updated ?? null,
    due: f.duedate ?? null,
    url: `https://${host}/browse/${String(i.key)}`,
  };
}

export function shapeLinks(links: unknown) {
  if (!Array.isArray(links)) return [];
  return (links as Obj[]).map((l) => {
    const type = (l.type ?? {}) as Obj;
    const outward = l.outwardIssue as Obj | undefined;
    const other = (outward ?? l.inwardIssue ?? {}) as Obj;
    const of = (other.fields ?? {}) as Obj;
    return { relation: outward ? type.outward : type.inward, key: other.key, summary: of.summary ?? null, status: named(of.status) };
  });
}

export function shapeComment(c: Obj, maxChars: number) {
  const text = adfToText(c.body);
  return { id: c.id, author: person(c.author), created: c.created, updated: c.updated, text: text.slice(0, maxChars), ...(text.length > maxChars ? { truncated: true } : {}) };
}

export function shapeTransition(t: Obj) {
  const to = (t.to ?? {}) as Obj;
  return { id: t.id, name: t.name, to: to.name ?? null, toCategory: ((to.statusCategory ?? {}) as Obj).name ?? null, hasScreen: t.hasScreen === true };
}

/** The `cursor` query value of a Confluence `_links.next` URL. */
export function nextCursor(links: unknown): string | undefined {
  const next = links && typeof links === "object" ? (links as Obj).next : undefined;
  if (typeof next !== "string") return undefined;
  try {
    return new URL(next, "https://x.invalid").searchParams.get("cursor") ?? undefined;
  } catch {
    return undefined;
  }
}

export function webUrl(host: string, links: unknown): string | null {
  const w = links && typeof links === "object" ? (links as Obj).webui : undefined;
  return typeof w === "string" && w.startsWith("/") ? `https://${host}/wiki${w}` : null;
}

/** A Confluence space id from a space key or id; throws a clear error when it does not exist. */
export async function resolveSpace(api: ServiceApi, space: string): Promise<{ id: string; key: string; name: string }> {
  if (/^\d+$/.test(space)) {
    const s = await get(api, `/wiki/api/v2/spaces/${space}`);
    return { id: String(s.id), key: String(s.key), name: String(s.name) };
  }
  const r = await get<{ results?: Obj[] }>(api, "/wiki/api/v2/spaces", { keys: space, limit: 1 });
  const s = r.results?.[0];
  if (!s) throw new Error(`Confluence space ${space} does not exist or this account cannot see it.`);
  return { id: String(s.id), key: String(s.key), name: String(s.name) };
}

export interface PageInfo {
  id: string;
  title: string;
  status: string;
  spaceId: string;
  version: number;
  storage?: string;
}

export async function getPage(api: ServiceApi, id: string, withBody = false): Promise<PageInfo> {
  const p = await get(api, pagePath(id), withBody ? { "body-format": "storage" } : undefined);
  const body = ((p.body ?? {}) as Obj).storage as Obj | undefined;
  return {
    id: String(p.id),
    title: String(p.title ?? ""),
    status: String(p.status ?? ""),
    spaceId: String(p.spaceId ?? ""),
    version: Number(((p.version ?? {}) as Obj).number ?? 0),
    ...(withBody ? { storage: typeof body?.value === "string" ? body.value : "" } : {}),
  };
}

export function assertCurrentPage(p: PageInfo): void {
  if (p.status !== "current") throw new Error(`Confluence page ${p.id} ("${p.title}") is ${p.status || "not published"}; only published (current) pages can be changed here.`);
}
