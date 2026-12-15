/**
 * Notion REST helpers for the notion_* tools: ids, error wording, rich text, property flattening and validation,
 * markdown-ish text to blocks and blocks to text. Docs: https://developers.notion.com/reference (Notion-Version
 * 2026-03-11: databases hold data sources; schemas and queries live on the data source; `in_trash` replaces
 * `archived`; append takes a `position` object).
 */
import { z } from "zod";
import { ServiceHttpError, type RequestOpts, type ServiceApi } from "../http";

export const NOTION_VERSION = "2026-03-11";
export const NOTION_API = "https://api.notion.com/v1";
/** Notion's limit for one rich text item's content, and for the elements of any array in a request. */
export const MAX_TEXT_ITEM = 2000;
export const MAX_ARRAY = 100;
/** Blocks one create or append call may send (Notion: 100 children per request, 1000 elements per payload). */
export const MAX_BLOCKS_PER_CALL = 100;
export const MAX_ELEMENTS_PER_CALL = 1000;
export const MAX_CONTENT_CHARS = 100_000;
export const SHARE_STEPS =
  "In Notion, open the page or database, press ••• (top right), Connections, + Add connection, and pick this integration (sharing a parent page shares everything below it); or add it under the integration's Content access tab in Notion's Developer portal.";
export const CONNECTIONS_URL = "https://app.notion.com/developers/connections";
export const NOTION_OAUTH_AUTHORIZE = "https://api.notion.com/v1/oauth/authorize";
export const NOTION_OAUTH_TOKEN = "https://api.notion.com/v1/oauth/token";
export const NOTION_OAUTH_REVOKE = "https://api.notion.com/v1/oauth/revoke";

export type Obj = Record<string, unknown>;

const HEX32 = /^([0-9a-f]{32})$/i;
const DASHED = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const NOTION_HOSTS = /^(www\.)?notion\.so$|^app\.notion\.com$|\.notion\.site$/i;

/** A Notion id (32 hex digits, dashed or not) or a Notion link ending in one, as a dashed lower-case uuid. */
export function parseId(raw: string): string | undefined {
  let s = raw.trim();
  let m: RegExpExecArray | null;
  if (/^https?:\/\//i.test(s)) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return undefined;
    }
    if (!NOTION_HOSTS.test(u.hostname)) return undefined;
    s = u.searchParams.get("p") ?? u.pathname.split("/").filter(Boolean).pop() ?? "";
    // Links end in "Title-<32 hex>" or the bare id.
    m = /^(?:.*-)?([0-9a-f]{32})$/i.exec(s) ?? DASHED.exec(s);
  } else {
    m = HEX32.exec(s) ?? DASHED.exec(s);
  }
  if (!m) return undefined;
  const hex = m[1]!.replace(/-/g, "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function nid(raw: string): string {
  const id = parseId(raw);
  if (!id) throw new Error(`"${raw.slice(0, 80)}" is not a Notion id or link`);
  return id;
}

export const idArg = z
  .string()
  .min(32)
  .max(400)
  .refine((s) => parseId(s) !== undefined, "give a Notion id (32 hex digits) or a Notion link to it");
export const limitArg = z.number().int().min(1).max(100).default(25).describe("Items per page (max 100)");
export const cursorArg = z.string().min(1).max(100).optional().describe("nextCursor from the previous call");

/** Turn a Notion HTTP failure into plain words with the way out; the kit's message (status + Notion's text) is kept. */
export function explain(e: unknown, o: { what?: string; need?: string } = {}): never {
  if (!(e instanceof ServiceHttpError)) throw e;
  const s = e.status;
  const what = o.what ?? "this";
  if (s === 401) throw new ServiceHttpError(`Notion token rejected (401): the secret or access token is wrong, expired or was revoked, or the sign-in was removed; replace it on /connect (Replace token…, or Reconnect for a sign-in). ${e.message}`, s);
  if (s === 403) {
    throw new ServiceHttpError(
      `Notion refused ${what} (403): the integration lacks the "${o.need ?? "needed"}" capability. Turn it on in the integration's Configuration tab (${CONNECTIONS_URL}). ${e.message}`,
      s,
    );
  }
  if (s === 404) {
    throw new ServiceHttpError(
      `Notion found no ${what} (404). Notion answers 404 for anything this label cannot see, so it may exist. With an integration or a sign-in, share it: ${SHARE_STEPS} With a personal access token, check that you can open it yourself. Also check the id. ${e.message}`,
      s,
    );
  }
  if (s === 429) throw new ServiceHttpError(`Notion is rate limiting this integration (429; about 3 requests a second). Crossdrive waited as Retry-After asked and gave up; try again in a minute. ${e.message}`, s);
  if (s === 409) throw new ServiceHttpError(`Notion reported a conflict (409; the page changed at the same time). Read it again and retry. ${e.message}`, s);
  throw e;
}

interface Why {
  what?: string;
  need?: string;
}

export async function nget<T = Obj>(api: ServiceApi, path: string, query?: RequestOpts["query"], why: Why = {}): Promise<T> {
  return api.get<T>(path, query).catch((e: unknown) => explain(e, { need: "Read content", ...why }));
}
export async function npost<T = Obj>(api: ServiceApi, path: string, body: unknown, why: Why = {}): Promise<T> {
  return api.post<T>(path, body).catch((e: unknown) => explain(e, { need: "Read content", ...why }));
}
export async function npatch<T = Obj>(api: ServiceApi, path: string, body: unknown, why: Why = {}): Promise<T> {
  return api.patch<T>(path, body).catch((e: unknown) => explain(e, { need: "Update content", ...why }));
}

// ---------- rich text ----------

interface RichItem {
  type?: string;
  plain_text?: string;
  href?: string | null;
  text?: { content?: string; link?: { url?: string } | null };
  equation?: { expression?: string };
  annotations?: { bold?: boolean; italic?: boolean; strikethrough?: boolean; code?: boolean };
}

export function plain(rt: unknown): string {
  return Array.isArray(rt) ? (rt as RichItem[]).map((r) => r.plain_text ?? r.text?.content ?? "").join("") : "";
}

/** Rich text as markdown-ish text: bold, italic, strike, code, links. */
export function rtMd(rt: unknown): string {
  if (!Array.isArray(rt)) return "";
  return (rt as RichItem[])
    .map((r) => {
      let t = r.plain_text ?? r.text?.content ?? "";
      if (!t) return "";
      if (r.type === "equation") return `$${r.equation?.expression ?? t}$`;
      const a = r.annotations ?? {};
      if (a.code) t = `\`${t}\``;
      if (a.bold) t = `**${t}**`;
      if (a.italic) t = `_${t}_`;
      if (a.strikethrough) t = `~~${t}~~`;
      const href = r.href ?? r.text?.link?.url;
      if (href && r.type !== "mention") t = `[${t}](${href})`;
      return t;
    })
    .join("");
}

type Annot = { bold?: true; italic?: true; strikethrough?: true; code?: true };

function textItems(content: string, annotations: Annot = {}, url?: string): Obj[] {
  const out: Obj[] = [];
  for (let i = 0; i < content.length; i += MAX_TEXT_ITEM) {
    out.push({ type: "text", text: { content: content.slice(i, i + MAX_TEXT_ITEM), ...(url ? { link: { url } } : {}) }, ...(Object.keys(annotations).length ? { annotations } : {}) });
  }
  return out;
}

/** Plain text as rich text items of at most 2000 characters. */
export function richPlain(text: string): Obj[] {
  const items = textItems(text);
  if (items.length > MAX_ARRAY) throw new Error(`text of ${text.length} characters is too long for one Notion value (at most ${MAX_ARRAY * MAX_TEXT_ITEM})`);
  return items;
}

const INLINE = /\*\*([^*]+)\*\*|~~([^~]+)~~|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])|(?<![\w])_([^_\s][^_]*?)_(?![\w])/g;

/** Inline markdown-ish text (**bold**, _italic_ or *italic*, ~~strike~~, `code`, [text](https://link)) as rich text. */
export function richInline(text: string): Obj[] {
  const out: Obj[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(...textItems(text.slice(last, m.index)));
    if (m[1] !== undefined) out.push(...textItems(m[1], { bold: true }));
    else if (m[2] !== undefined) out.push(...textItems(m[2], { strikethrough: true }));
    else if (m[3] !== undefined) out.push(...textItems(m[3], { code: true }));
    else if (m[4] !== undefined) out.push(...textItems(m[4], {}, m[5]!.slice(0, 2000)));
    else out.push(...textItems((m[6] ?? m[7])!, { italic: true }));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(...textItems(text.slice(last)));
  if (out.length > MAX_ARRAY) throw new Error(`a paragraph of ${text.length} characters has too many pieces for Notion (at most ${MAX_ARRAY}); split it`);
  return out;
}

// ---------- shaping ----------

export function pageTitle(p: Obj): string {
  for (const v of Object.values((p.properties ?? {}) as Record<string, Obj>)) if (v?.type === "title") return plain(v.title);
  return "";
}

export function shapeParent(parent: unknown): Obj {
  const p = (parent ?? {}) as Obj;
  switch (p.type) {
    case "page_id":
      return { type: "page", id: p.page_id };
    case "data_source_id":
      return { type: "database", dataSourceId: p.data_source_id, ...(p.database_id ? { databaseId: p.database_id } : {}) };
    case "database_id":
      return { type: "database", databaseId: p.database_id };
    case "block_id":
      return { type: "block", id: p.block_id };
    case "workspace":
      return { type: "workspace" };
    default:
      return { type: String(p.type ?? "unknown") };
  }
}

const who = (u: unknown) => {
  const x = (u ?? {}) as Obj;
  return (x.name as string | undefined) ?? (x.id as string | undefined) ?? null;
};

function dateValue(d: unknown) {
  const x = d as { start?: string; end?: string | null } | null;
  if (!x) return null;
  return x.end ? { start: x.start, end: x.end } : (x.start ?? null);
}

/** A property value as a simple JSON value. */
export function flatValue(v: Obj): unknown {
  const t = v.type as string;
  const x = v[t];
  switch (t) {
    case "title":
    case "rich_text":
      return plain(x);
    case "number":
    case "checkbox":
    case "url":
    case "email":
    case "phone_number":
    case "created_time":
    case "last_edited_time":
      return x ?? null;
    case "select":
    case "status":
      return (x as Obj | null)?.name ?? null;
    case "multi_select":
      return Array.isArray(x) ? x.map((o) => (o as Obj).name) : [];
    case "date":
      return dateValue(x);
    case "people":
      return Array.isArray(x) ? x.map(who) : [];
    case "created_by":
    case "last_edited_by":
      return who(x);
    case "relation":
      return Array.isArray(x) ? x.map((r) => (r as Obj).id) : [];
    case "files":
      return Array.isArray(x) ? x.map((f) => (f as Obj).name) : [];
    case "unique_id": {
      const u = (x ?? {}) as Obj;
      return u.number === undefined || u.number === null ? null : `${u.prefix ? `${String(u.prefix)}-` : ""}${String(u.number)}`;
    }
    case "verification":
      return ((x ?? {}) as Obj).state ?? null;
    case "formula": {
      const f = (x ?? {}) as Obj;
      const ft = f.type as string;
      return ft === "date" ? dateValue(f.date) : (f[ft] ?? null);
    }
    case "rollup": {
      const r = (x ?? {}) as Obj;
      const rt = r.type as string;
      if (rt === "array") return Array.isArray(r.array) ? r.array.map((i) => flatValue(i as Obj)) : [];
      return rt === "date" ? dateValue(r.date) : (r[rt] ?? null);
    }
    default:
      return null;
  }
}

export function flatProperties(props: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries((props ?? {}) as Record<string, Obj>)) if (v && v.type !== "button") out[name] = flatValue(v);
  return out;
}

export function shapePage(p: Obj) {
  return {
    id: p.id,
    title: pageTitle(p),
    url: p.url ?? null,
    parent: shapeParent(p.parent),
    inTrash: p.in_trash === true,
    createdTime: p.created_time,
    lastEditedTime: p.last_edited_time,
    createdBy: who(p.created_by),
    lastEditedBy: who(p.last_edited_by),
  };
}

export function shapeRow(p: Obj) {
  return { id: p.id, title: pageTitle(p), url: p.url ?? null, lastEditedTime: p.last_edited_time, properties: flatProperties(p.properties) };
}

export interface SchemaProp {
  id: string;
  name: string;
  type: string;
  options?: string[];
  relation?: { dataSourceId?: string };
}

export function schemaOf(ds: Obj): SchemaProp[] {
  return Object.entries((ds.properties ?? {}) as Record<string, Obj>).map(([key, p]) => {
    const t = p.type as string;
    const cfg = (p[t] ?? {}) as Obj;
    const opts = Array.isArray(cfg.options) ? (cfg.options as Obj[]).map((o) => String(o.name)) : undefined;
    return {
      id: String(p.id ?? key),
      name: String(p.name ?? key),
      type: t,
      ...(opts ? { options: opts } : {}),
      ...(t === "relation" ? { relation: { dataSourceId: cfg.data_source_id as string | undefined } } : {}),
    };
  });
}

export function shapeDataSource(ds: Obj) {
  const parent = (ds.parent ?? {}) as Obj;
  return {
    dataSourceId: ds.id,
    databaseId: parent.database_id ?? null,
    title: plain(ds.title),
    url: ds.url ?? null,
    inTrash: ds.in_trash === true,
    properties: schemaOf(ds),
  };
}

// ---------- data sources ----------

/**
 * The data source for a database id or a data source id. A database with several data sources needs `dataSource`.
 * Data source ids come back from notion_search (type=database) and notion_database.
 */
export async function resolveDataSource(api: ServiceApi, raw: string, dataSource?: string): Promise<Obj> {
  if (dataSource) return nget(api, `/data_sources/${nid(dataSource)}`, undefined, { what: "data source" });
  const id = nid(raw);
  try {
    return await api.get<Obj>(`/data_sources/${id}`);
  } catch (e) {
    if (!(e instanceof ServiceHttpError) || e.status !== 404) explain(e, { what: "database", need: "Read content" });
  }
  const db = await nget(api, `/databases/${id}`, undefined, { what: "database or data source" });
  const list = Array.isArray(db.data_sources) ? (db.data_sources as Obj[]) : [];
  if (!list.length) throw new Error(`Notion database ${id} has no data source the integration can see.`);
  if (list.length > 1) {
    throw new Error(`Notion database "${plain(db.title)}" has ${list.length} data sources; pass dataSource as one of: ${list.map((d) => `${String(d.id)} (${String(d.name ?? "")})`).join(", ")}.`);
  }
  return nget(api, `/data_sources/${String(list[0]!.id)}`, undefined, { what: "data source" });
}

export function findProp(schema: SchemaProp[], name: string): SchemaProp {
  const p = schema.find((s) => s.name === name || s.id === name) ?? schema.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!p) throw new Error(`No property "${name}" in this database. Properties: ${schema.map((s) => `${s.name} (${s.type})`).join(", ")}.`);
  return p;
}

// ---------- writing property values ----------

export const propValueArg = z.union([
  z.string().max(20_000),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.string().max(2000)).max(MAX_ARRAY),
  z.object({ start: z.string().max(40), end: z.string().max(40).optional() }),
]);
export const propsArg = z
  .record(z.string().min(1).max(200), propValueArg)
  .describe(
    'Property name -> simple value, checked against the database schema: text and title "text"; number 3; select or status "Option" (must exist); multi_select ["A","B"]; date "2026-12-01" or {"start","end"}; people ["user id"]; checkbox true; url, email, phone "..."; relation ["page id"]; null clears',
  );

const DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const WRITABLE = ["title", "rich_text", "number", "select", "multi_select", "status", "date", "people", "checkbox", "url", "email", "phone_number", "relation"];

function pickOption(p: SchemaProp, v: string): string {
  const opts = p.options ?? [];
  const hit = opts.find((o) => o === v) ?? opts.find((o) => o.toLowerCase() === v.toLowerCase());
  if (!hit) throw new Error(`"${v}" is not an option of ${p.name} (${p.type}). Options: ${opts.join(", ") || "none"}. Crossdrive does not add options (that changes the database schema).`);
  return hit;
}

function asDate(p: SchemaProp, v: string): string {
  if (!DATE_RE.test(v) || Number.isNaN(Date.parse(v))) throw new Error(`${p.name}: "${v}" is not a date (use 2026-12-01 or 2026-12-01T09:30:00Z)`);
  return v;
}

function ids(p: SchemaProp, v: unknown, kind: string): { id: string }[] {
  const list = Array.isArray(v) ? v : typeof v === "string" ? [v] : undefined;
  if (!list) throw new Error(`${p.name} (${p.type}) takes a list of ${kind} ids`);
  return list.map((x) => {
    const id = parseId(String(x));
    if (!id) throw new Error(`${p.name}: "${String(x).slice(0, 60)}" is not a ${kind} id`);
    return { id };
  });
}

/** One simple value as the Notion property value for its schema type; throws with the reason when it does not fit. */
export function toPropertyValue(p: SchemaProp, v: z.infer<typeof propValueArg>): Obj {
  if (!WRITABLE.includes(p.type)) throw new Error(`${p.name} is a ${p.type} property, which Crossdrive does not write (computed, file or button values).`);
  const str = (): string => {
    if (typeof v !== "string") throw new Error(`${p.name} (${p.type}) takes text`);
    return v;
  };
  if (v === null) {
    if (p.type === "title" || p.type === "checkbox" || p.type === "status") throw new Error(`${p.name} (${p.type}) cannot be cleared`);
    if (["rich_text", "multi_select", "people", "relation"].includes(p.type)) return { [p.type]: [] };
    return { [p.type]: null };
  }
  switch (p.type) {
    case "title":
    case "rich_text":
      return { [p.type]: richPlain(str()) };
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${p.name} (number) takes a number`);
      return { number: v };
    case "checkbox":
      if (typeof v !== "boolean") throw new Error(`${p.name} (checkbox) takes true or false`);
      return { checkbox: v };
    case "select":
    case "status":
      return { [p.type]: { name: pickOption(p, str()) } };
    case "multi_select": {
      const list = Array.isArray(v) ? v : typeof v === "string" ? [v] : undefined;
      if (!list) throw new Error(`${p.name} (multi_select) takes a list of option names`);
      return { multi_select: list.map((o) => ({ name: pickOption(p, o) })) };
    }
    case "date": {
      if (typeof v === "string") return { date: { start: asDate(p, v) } };
      if (typeof v === "object" && !Array.isArray(v) && "start" in v) return { date: { start: asDate(p, v.start), ...(v.end ? { end: asDate(p, v.end) } : {}) } };
      throw new Error(`${p.name} (date) takes "2026-12-01" or {"start": ..., "end": ...}`);
    }
    case "people":
      return { people: ids(p, v, "user").map((x) => ({ object: "user", id: x.id })) };
    case "relation":
      return { relation: ids(p, v, "page") };
    case "url": {
      const s = str();
      if (!/^https?:\/\/\S+$/i.test(s) || s.length > 2000) throw new Error(`${p.name} (url) takes an http(s) link of at most 2000 characters`);
      return { url: s };
    }
    case "email": {
      const s = str();
      if (!/^[^\s@]+@[^\s@]+$/.test(s) || s.length > 200) throw new Error(`${p.name} (email) takes an e-mail address`);
      return { email: s };
    }
    default: {
      const s = str();
      if (s.length > 200) throw new Error(`${p.name} (phone_number) takes at most 200 characters`);
      return { phone_number: s };
    }
  }
}

/** Checks simple values against a schema; returns Notion's `properties` object and the property names touched. */
export function buildProperties(schema: SchemaProp[], values: Record<string, z.infer<typeof propValueArg>>, title?: string): { properties: Obj; names: string[] } {
  const properties: Obj = {};
  const names: string[] = [];
  const titleProp = schema.find((s) => s.type === "title");
  if (title !== undefined) {
    if (!titleProp) throw new Error("This database has no title property.");
    properties[titleProp.name] = { title: richPlain(title) };
    names.push(titleProp.name);
  }
  for (const [k, v] of Object.entries(values)) {
    const p = findProp(schema, k);
    if (properties[p.name] !== undefined) throw new Error(`${p.name} is given twice (title sets the ${titleProp?.name ?? "title"} property)`);
    properties[p.name] = toPropertyValue(p, v);
    names.push(p.name);
  }
  return { properties, names };
}

// ---------- query helpers ----------

export const whereArg = z
  .record(z.string().min(1).max(200), z.union([z.string().max(2000), z.number(), z.boolean()]))
  .describe('Simple filter: property name -> value, all must match. Text contains; select/status equals; multi_select/people/relation contains; checkbox, number, date equals');

/** A `where` map as a Notion filter built from the schema. */
export function whereFilter(schema: SchemaProp[], where: Record<string, string | number | boolean>): Obj[] {
  return Object.entries(where).map(([k, v]) => {
    const p = findProp(schema, k);
    const s = String(v);
    switch (p.type) {
      case "title":
      case "rich_text":
      case "url":
      case "email":
      case "phone_number":
        return { property: p.name, [p.type]: { contains: s } };
      case "select":
      case "status":
        return { property: p.name, [p.type]: { equals: pickOption(p, s) } };
      case "multi_select":
        return { property: p.name, multi_select: { contains: pickOption(p, s) } };
      case "checkbox":
        if (typeof v !== "boolean") throw new Error(`${p.name} (checkbox): use true or false`);
        return { property: p.name, checkbox: { equals: v } };
      case "number":
        if (typeof v !== "number") throw new Error(`${p.name} (number): use a number`);
        return { property: p.name, number: { equals: v } };
      case "date":
        return { property: p.name, date: { equals: asDate(p, s) } };
      case "people":
      case "relation":
        return { property: p.name, [p.type]: { contains: nid(s) } };
      default:
        throw new Error(`${p.name} is a ${p.type} property; use filter for it.`);
    }
  });
}

/** Every property name a filter or sort list mentions must exist; compound filters nest at most 2 deep (Notion's limit). */
export function checkFilter(schema: SchemaProp[], filter: unknown, depth = 0): void {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) throw new Error("filter must be a JSON object (a property filter, or {\"and\": [...]}/{\"or\": [...]})");
  const f = filter as Obj;
  for (const k of ["and", "or"] as const) {
    if (k in f) {
      if (depth >= 2) throw new Error("filter nests and/or more than 2 levels deep (Notion's limit)");
      if (!Array.isArray(f[k]) || (f[k] as unknown[]).length > MAX_ARRAY) throw new Error(`filter.${k} must be a list of at most ${MAX_ARRAY} filters`);
      for (const sub of f[k] as unknown[]) checkFilter(schema, sub, depth + 1);
      return;
    }
  }
  if (typeof f.property === "string") findProp(schema, f.property);
  else if (typeof f.timestamp !== "string") throw new Error("each filter needs property (a property name) or timestamp (created_time or last_edited_time)");
}

export const sortsArg = z
  .array(z.object({ property: z.string().min(1).max(200).optional(), timestamp: z.enum(["created_time", "last_edited_time"]).optional(), direction: z.enum(["ascending", "descending"]) }))
  .max(10)
  .describe('e.g. [{"property":"Due","direction":"ascending"}] or [{"timestamp":"last_edited_time","direction":"descending"}]');

export function checkSorts(schema: SchemaProp[], sorts: z.infer<typeof sortsArg>): Obj[] {
  return sorts.map((s) => {
    if ((s.property === undefined) === (s.timestamp === undefined)) throw new Error("each sort needs exactly one of property or timestamp");
    return s.property ? { property: findProp(schema, s.property).name, direction: s.direction } : { timestamp: s.timestamp, direction: s.direction };
  });
}

// ---------- markdown-ish text to blocks ----------

const CODE_LANGS = new Set([
  "bash", "c", "c#", "c++", "css", "diff", "docker", "go", "graphql", "html", "java", "javascript", "json", "kotlin", "latex", "makefile", "markdown",
  "mermaid", "php", "plain text", "powershell", "python", "ruby", "rust", "scala", "shell", "sql", "swift", "toml", "typescript", "xml", "yaml",
]);
const LANG_ALIAS: Record<string, string> = { js: "javascript", ts: "typescript", py: "python", sh: "shell", yml: "yaml", md: "markdown", text: "plain text", txt: "plain text", csharp: "c#", cpp: "c++" };

const block = (type: string, body: Obj): Obj => ({ object: "block", type, [type]: body });

function countElements(blocks: Obj[]): number {
  let n = 0;
  for (const b of blocks) {
    n++;
    const kids = ((b[b.type as string] as Obj).children ?? []) as Obj[];
    n += countElements(kids);
  }
  return n;
}

/**
 * Markdown-ish text as Notion blocks: # to ### headings, paragraphs (blank line separated), - or * bullets, 1. numbers,
 * - [ ] / - [x] to-dos (indented items nest one level), > quotes, ``` code fences, --- dividers; inline bold, italic,
 * strike, code and https links. At most 100 top-level blocks and 1000 in all per call.
 */
export function markdownToBlocks(md: string): Obj[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: Obj[] = [];
  let para: string[] = [];
  let lastList: Obj | undefined;
  const flush = () => {
    if (para.length) out.push(block("paragraph", { rich_text: richInline(para.join("\n")) }));
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*```\s*([\w#+ -]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]!); i++) body.push(lines[i]!);
      const want = fence[1]!.trim().toLowerCase();
      const language = CODE_LANGS.has(want) ? want : (LANG_ALIAS[want] ?? "plain text");
      const rich = textItems(body.join("\n"));
      if (rich.length > MAX_ARRAY) throw new Error("a code block is too long for Notion (at most 200,000 characters)");
      out.push(block("code", { rich_text: rich, language }));
      lastList = undefined;
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const item =
      /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line) ?? /^(\s*)([-*+])\s+(.*)$/.exec(line) ?? /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
    if (item) {
      flush();
      const [, indent, mark, text] = item as unknown as [string, string, string, string];
      const type = /^[ xX]$/.test(mark) && /\[/.test(line) ? "to_do" : /^\d+$/.test(mark) ? "numbered_list_item" : "bulleted_list_item";
      const b = block(type, { rich_text: richInline(text), ...(type === "to_do" ? { checked: mark.toLowerCase() === "x" } : {}) });
      if (indent.length >= 2 && lastList) {
        const body = lastList[lastList.type as string] as Obj;
        body.children = [...((body.children as Obj[] | undefined) ?? []), b];
      } else {
        out.push(b);
        lastList = b;
      }
      continue;
    }
    lastList = undefined;
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      out.push(block(`heading_${Math.min(h[1]!.length, 3)}`, { rich_text: richInline(h[2]!.trim()) }));
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      out.push(block("divider", {}));
      continue;
    }
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      flush();
      const quote: string[] = [q[1]!];
      while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1]!)) quote.push(lines[++i]!.replace(/^\s*>\s?/, ""));
      out.push(block("quote", { rich_text: richInline(quote.join("\n")) }));
      continue;
    }
    para.push(line);
  }
  flush();
  if (out.length > MAX_BLOCKS_PER_CALL) throw new Error(`the text makes ${out.length} blocks; one call sends at most ${MAX_BLOCKS_PER_CALL}. Send the rest with notion_blocks_append.`);
  const n = countElements(out);
  if (n > MAX_ELEMENTS_PER_CALL) throw new Error(`the text makes ${n} blocks in all; one call sends at most ${MAX_ELEMENTS_PER_CALL}.`);
  return out;
}

// ---------- blocks to text ----------

export interface WalkLimits {
  maxDepth: number;
  maxBlocks: number;
  maxRequests: number;
}

export interface WalkResult {
  text: string;
  blocks: number;
  requests: number;
  truncated: boolean;
  truncatedReason?: string;
}

const CONTAINERS = new Set(["column_list", "column", "synced_block"]);

/** Walks a page's block children depth first (paged, capped) and renders them as markdown-ish text. */
export async function readBlocks(api: ServiceApi, rootId: string, lim: WalkLimits): Promise<WalkResult> {
  const lines: string[] = [];
  let blocks = 0;
  let requests = 0;
  let reason: string | undefined;
  const stop = (why: string) => {
    reason ??= why;
  };

  async function children(id: string): Promise<Obj[]> {
    const out: Obj[] = [];
    let cursor: string | undefined;
    do {
      if (requests >= lim.maxRequests) {
        stop(`request cap (${lim.maxRequests}) reached`);
        break;
      }
      if (blocks >= lim.maxBlocks) {
        stop(`block cap (${lim.maxBlocks}) reached`);
        break;
      }
      requests++;
      const r = await nget<{ results: Obj[]; has_more: boolean; next_cursor: string | null }>(api, `/blocks/${id}/children`, { page_size: 100, start_cursor: cursor }, { what: "page or block" });
      for (const b of r.results) {
        if (blocks >= lim.maxBlocks) {
          stop(`block cap (${lim.maxBlocks}) reached`);
          return out;
        }
        blocks++;
        out.push(b);
      }
      cursor = r.has_more && r.next_cursor ? r.next_cursor : undefined;
    } while (cursor);
    return out;
  }

  async function nested(b: Obj, depth: number, indent: string): Promise<void> {
    if (!b.has_children) return;
    const t = b.type as string;
    if (t === "child_page" || t === "child_database") return;
    if (depth >= lim.maxDepth) {
      stop(`depth cap (${lim.maxDepth}) reached`);
      lines.push(`${indent}  …`);
      return;
    }
    const from = t === "synced_block" ? (((b.synced_block as Obj | undefined)?.synced_from as Obj | null)?.block_id as string | undefined) : undefined;
    const kids = await children(from ?? String(b.id));
    if (t === "table") {
      const header = ((b.table ?? {}) as Obj).has_column_header === true;
      kids.forEach((row, n) => {
        const cells = (((row.table_row ?? {}) as Obj).cells ?? []) as unknown[];
        lines.push(`${indent}| ${cells.map((c) => rtMd(c).replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`);
        if (n === 0 && header) lines.push(`${indent}|${cells.map(() => " --- |").join("")}`);
      });
      return;
    }
    await render(kids, depth + 1, CONTAINERS.has(t) ? indent : `${indent}  `);
  }

  async function render(list: Obj[], depth: number, indent: string): Promise<void> {
    let n = 0;
    for (const b of list) {
      const t = b.type as string;
      const body = (b[t] ?? {}) as Obj;
      const text = rtMd(body.rich_text);
      n = t === "numbered_list_item" ? n + 1 : 0;
      const push = (s: string) => lines.push(...s.split("\n").map((l, i) => (i === 0 ? `${indent}${l}` : `${indent}${t === "quote" || t === "callout" ? "> " : "  "}${l}`)));
      switch (t) {
        case "paragraph":
          push(text);
          break;
        case "heading_1":
        case "heading_2":
        case "heading_3":
          push(`${"#".repeat(Number(t.slice(-1)))} ${text}`);
          break;
        case "bulleted_list_item":
          push(`- ${text}`);
          break;
        case "numbered_list_item":
          push(`${n}. ${text}`);
          break;
        case "to_do":
          push(`- [${body.checked ? "x" : " "}] ${text}`);
          break;
        case "toggle":
          push(`▸ ${text}`);
          break;
        case "quote":
          push(`> ${text}`);
          break;
        case "callout": {
          const icon = (body.icon as Obj | null)?.emoji;
          push(`> ${icon ? `${String(icon)} ` : ""}${text}`);
          break;
        }
        case "code":
          lines.push(`${indent}\`\`\`${String(body.language ?? "")}`, ...plain(body.rich_text).split("\n").map((l) => `${indent}${l}`), `${indent}\`\`\``);
          break;
        case "equation":
          push(`$$ ${String(body.expression ?? "")} $$`);
          break;
        case "divider":
          push("---");
          break;
        case "child_page":
          push(`[child page: ${String(body.title ?? "")}] (page ${String(b.id)})`);
          break;
        case "child_database":
          push(`[child database: ${String(body.title ?? "")}] (database ${String(b.id)})`);
          break;
        case "link_to_page":
          push(`[link to ${body.type === "database_id" ? "database" : "page"} ${String(body.page_id ?? body.database_id ?? "")}]`);
          break;
        case "bookmark":
        case "embed":
        case "link_preview":
          push(`[${t}${text ? `: ${text}` : ""}] ${String(body.url ?? "")}`);
          break;
        case "image":
        case "video":
        case "file":
        case "pdf":
        case "audio": {
          const src = ((body.external ?? body.file ?? {}) as Obj).url;
          push(`[${t}${body.caption ? `: ${rtMd(body.caption)}` : ""}${body.name ? ` ${String(body.name)}` : ""}]${src ? ` ${String(src)}` : ""}`);
          break;
        }
        case "table":
        case "column_list":
        case "column":
        case "synced_block":
          break;
        case "table_of_contents":
        case "breadcrumb":
          push(`[${t.replace(/_/g, " ")}]`);
          break;
        default:
          push(`[${t.replace(/_/g, " ")} block]`);
      }
      await nested(b, depth, indent);
    }
  }

  await render(await children(rootId), 1, "");
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n"), blocks, requests, truncated: reason !== undefined, ...(reason ? { truncatedReason: reason } : {}) };
}
