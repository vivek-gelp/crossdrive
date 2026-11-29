/**
 * HubSpot CRM helpers for the hubspot_* tools: object types, argument schemas, the request wrapper with HubSpot's
 * error mapping, property validation, pipeline stage resolution and result shaping. Uses HubSpot's date-versioned API
 * 2026-09 (https://developers.hubspot.com/docs/api-reference/latest/overview), host api.hubapi.com only.
 */
import { z } from "zod";
import { ServiceHttpError, type RequestOpts, type ServiceApi } from "../http";

export const API_VERSION = "2026-09";
export const HUBSPOT_API = "https://api.hubapi.com";
export const OBJ = `/crm/objects/${API_VERSION}`;

/** Record object types the tools support. */
export const OBJECT_TYPES = ["contacts", "companies", "deals", "tickets"] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];
/** Activity (engagement) object types read by hubspot_engagements. */
export const ENGAGEMENT_KINDS = ["notes", "calls", "meetings", "tasks", "emails"] as const;
export type EngagementKind = (typeof ENGAGEMENT_KINDS)[number];

/** The CRM search endpoints the read-only client may POST to: search reads, never writes. */
export const SEARCH_PATH_RE = new RegExp(`^/crm/objects/${API_VERSION}/(contacts|companies|deals|tickets|notes|calls|meetings|emails|tasks)/search$`);

interface ObjectInfo {
  /** Singular name, as the search pseudo-property `associations.<singular>` uses it. */
  singular: string;
  /** Plain word for messages. */
  word: string;
  /** Default properties returned by the read tools. */
  defaults: string[];
  /** Properties that make up the record's display name. */
  nameProps: string[];
  /** HubSpot-defined association type ids: note to object, task to object. */
  noteType: number;
  taskType: number;
  /** Pipeline and stage property names (deals, tickets). */
  pipelineProp?: string;
  stageProp?: string;
}

export const OBJECTS: Record<ObjectType, ObjectInfo> = {
  contacts: {
    singular: "contact",
    word: "contact",
    defaults: ["firstname", "lastname", "email", "phone", "company", "jobtitle", "lifecyclestage", "hubspot_owner_id", "createdate", "lastmodifieddate"],
    nameProps: ["firstname", "lastname", "email"],
    noteType: 202,
    taskType: 204,
  },
  companies: {
    singular: "company",
    word: "company",
    defaults: ["name", "domain", "industry", "city", "country", "phone", "lifecyclestage", "hubspot_owner_id", "createdate", "hs_lastmodifieddate"],
    nameProps: ["name", "domain"],
    noteType: 190,
    taskType: 192,
  },
  deals: {
    singular: "deal",
    word: "deal",
    defaults: ["dealname", "amount", "pipeline", "dealstage", "closedate", "hubspot_owner_id", "createdate", "hs_lastmodifieddate"],
    nameProps: ["dealname"],
    noteType: 214,
    taskType: 216,
    pipelineProp: "pipeline",
    stageProp: "dealstage",
  },
  tickets: {
    singular: "ticket",
    word: "ticket",
    defaults: ["subject", "content", "hs_pipeline", "hs_pipeline_stage", "hs_ticket_priority", "hubspot_owner_id", "createdate", "hs_lastmodifieddate"],
    nameProps: ["subject"],
    noteType: 228,
    taskType: 230,
    pipelineProp: "hs_pipeline",
    stageProp: "hs_pipeline_stage",
  },
};

const ENGAGEMENT_PROPS: Record<EngagementKind, string[]> = {
  notes: ["hs_timestamp", "hs_note_body", "hubspot_owner_id"],
  calls: ["hs_timestamp", "hs_call_title", "hs_call_body", "hs_call_direction", "hs_call_duration", "hs_call_status", "hs_call_disposition", "hubspot_owner_id"],
  meetings: ["hs_timestamp", "hs_meeting_title", "hs_meeting_body", "hs_meeting_start_time", "hs_meeting_end_time", "hs_meeting_outcome", "hubspot_owner_id"],
  tasks: ["hs_timestamp", "hs_task_subject", "hs_task_body", "hs_task_status", "hs_task_priority", "hs_task_type", "hubspot_owner_id"],
  emails: ["hs_timestamp", "hs_email_subject", "hs_email_direction", "hs_email_status", "hs_email_from_email", "hs_email_to_email", "hubspot_owner_id"],
};

/** Longest activity text (note, call or meeting body) returned, in characters. */
export const MAX_BODY_CHARS = 2000;
/** HubSpot's search API stops at 10,000 results per query. */
export const SEARCH_RESULT_CAP = 10_000;

// ---------- argument schemas ----------

export const objectTypeArg = z.enum(OBJECT_TYPES).describe("contacts, companies, deals or tickets");
export const idArg = z.string().regex(/^\d{1,20}$/, "a HubSpot record id is a number, e.g. 12345").describe("Record id (hs_object_id)");
export const propName = z.string().regex(/^[a-z0-9_]{1,100}$/, "property names are lower-case internal names, e.g. lifecyclestage (see hubspot_properties)");
export const propertiesArg = z.array(propName).min(1).max(50).describe("Internal property names to return (see hubspot_properties); omit for sensible defaults");
export const afterArg = z.string().regex(/^\d{1,10}$/, "after is the nextAfter value of the previous page").describe("Paging cursor: nextAfter from the previous page");
export const ownerArg = z
  .string()
  .min(1)
  .max(254)
  .refine((s) => /^\d{1,20}$/.test(s) || /^[^\s@]+@[^\s@]+$/.test(s), "give the owner's id (from hubspot_owners) or e-mail")
  .describe("Owner id (from hubspot_owners) or the owner's e-mail");
const scalar = z.union([z.string().max(65_536), z.number(), z.boolean()]);
export const propertyValuesArg = z
  .record(propName, scalar.nullable())
  .refine((r) => Object.keys(r).length <= 100, "at most 100 properties per call")
  .describe("Property values by internal name, e.g. { \"firstname\": \"Ada\" }; null or \"\" clears a value. Dropdowns accept the option's value or label.");

export const OPERATORS = ["EQ", "NEQ", "LT", "LTE", "GT", "GTE", "BETWEEN", "IN", "NOT_IN", "HAS_PROPERTY", "NOT_HAS_PROPERTY", "CONTAINS_TOKEN", "NOT_CONTAINS_TOKEN"] as const;
export const filterArg = z
  .object({
    property: propName,
    operator: z.enum(OPERATORS),
    value: z.union([z.string().max(500), z.number(), z.boolean()]).optional(),
    highValue: z.union([z.string().max(500), z.number()]).optional().describe("Upper bound for BETWEEN"),
    values: z.array(z.union([z.string().max(500), z.number()])).min(1).max(100).optional().describe("For IN / NOT_IN"),
  })
  .superRefine((f, ctx) => {
    const need = (ok: boolean, message: string) => void (ok || ctx.addIssue({ code: "custom", message }));
    if (f.operator === "IN" || f.operator === "NOT_IN") need(f.values !== undefined, `${f.operator} needs values`);
    else if (f.operator === "BETWEEN") need(f.value !== undefined && f.highValue !== undefined, "BETWEEN needs value and highValue");
    else if (f.operator === "HAS_PROPERTY" || f.operator === "NOT_HAS_PROPERTY") need(f.value === undefined && f.values === undefined, `${f.operator} takes no value`);
    else need(f.value !== undefined, `${f.operator} needs a value`);
  });
export type FilterArg = z.infer<typeof filterArg>;

// ---------- requests and errors ----------

type Obj = Record<string, unknown>;

/** Scopes HubSpot names in a 403 body (errors[].context.requiredGranularScopes and similar). */
function missingScopes(j: Obj): string[] {
  const out = new Set<string>();
  const take = (ctx: unknown) => {
    if (!ctx || typeof ctx !== "object") return;
    for (const k of ["requiredGranularScopes", "requiredScopes", "missingScopes"]) {
      const v = (ctx as Obj)[k];
      if (Array.isArray(v)) for (const s of v) if (typeof s === "string" && /^[a-z0-9._-]{2,80}$/i.test(s)) out.add(s);
    }
  };
  take(j.context);
  if (Array.isArray(j.errors)) for (const e of j.errors) take((e as Obj | null)?.context);
  return [...out];
}

/** A loud, specific error for a failed HubSpot call (never containing the credential). */
export async function hubspotError(res: Response, method: string, path: string, need?: string): Promise<ServiceHttpError> {
  const text = await res.text().catch(() => "");
  let j: Obj = {};
  try {
    j = JSON.parse(text) as Obj;
  } catch {
    j = { message: text.replace(/\s+/g, " ").trim().slice(0, 200) };
  }
  const msg = typeof j.message === "string" ? j.message.slice(0, 300) : "";
  const details = Array.isArray(j.errors)
    ? j.errors
        .map((e) => (e as Obj | null)?.message)
        .filter((m): m is string => typeof m === "string" && m !== msg)
        .slice(0, 3)
        .join("; ")
    : "";
  const say = [msg, details].filter(Boolean).join(" ").slice(0, 400);
  const where = `${method} ${path}`;
  const s = res.status;
  let out: string;
  if (s === 401) {
    out = `HubSpot rejected the token (401${say ? `: ${say}` : ""}). It may have been rotated, expired or deleted: create a new service key in HubSpot and replace it on /connect.`;
  } else if (s === 403) {
    const scopes = missingScopes(j);
    const named = scopes.length ? scopes : need ? [need] : [];
    out =
      named.length || j.category === "MISSING_SCOPES"
        ? `HubSpot refused ${where} (403): the key is missing the scope ${named.join(" or ") || "this call needs"}. Add it in HubSpot (Development, Keys, Service keys, open the key, Add new scope; for a legacy private app, its Scopes tab) and try again.`
        : `HubSpot refused ${where} (403${say ? `: ${say}` : ""}). The user who created the key may lack permission for this record or object.`;
  } else if (s === 404) {
    out = `HubSpot: not found (404) at ${path}${say ? `: ${say}` : ""}. Check the id and object type.`;
  } else if (s === 429) {
    const ra = res.headers.get("retry-after");
    const policy = typeof j.policyName === "string" ? `, ${j.policyName}` : "";
    out = `HubSpot rate limit reached (429${policy})${say ? `: ${say}` : ""}. Crossdrive already retried with back-off; wait${ra ? ` ${ra} s` : " a little"} and try again. Search allows 5 requests a second per account; daily limits depend on the HubSpot plan.`;
  } else {
    out = `HubSpot ${where} failed (${s}${typeof j.category === "string" ? ` ${j.category}` : ""}${say ? `: ${say}` : ""})`;
  }
  return new ServiceHttpError(out, s);
}

export interface HsOpts {
  query?: RequestOpts["query"];
  json?: unknown;
  /** Scope to name when HubSpot answers 403 without listing one. */
  need?: string;
}

/** One HubSpot request through the guarded client; JSON back, HubSpot's errors mapped to plain words. */
export async function hs<T = Obj>(api: ServiceApi, method: "GET" | "POST" | "PATCH" | "PUT", path: string, o: HsOpts = {}): Promise<T> {
  const u = api.url(path, o.query);
  const headers: Record<string, string> = { Accept: "application/json" };
  let body: string | undefined;
  if (o.json !== undefined) {
    body = JSON.stringify(o.json);
    headers["Content-Type"] = "application/json";
  }
  const res = await api.fetch(u.toString(), { method, headers, body });
  if (!res.ok) throw await hubspotError(res, method, u.pathname, o.need);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const isNotFound = (e: unknown) => e instanceof ServiceHttpError && e.status === 404;
export const readScope = (t: string) => `crm.objects.${t}.read`;
export const writeScope = (t: string) => `crm.objects.${t}.write`;

// ---------- shaping ----------

export interface HsRecord {
  id: string;
  properties?: Record<string, string | null>;
  createdAt?: string;
  updatedAt?: string;
  archived?: boolean;
  url?: string;
  associations?: Record<string, { results?: { id?: string | number; type?: string }[] }>;
}

/** The record's display name: contact name or e-mail, company name, deal name, ticket subject. */
export function recordName(type: ObjectType, p: Record<string, string | null | undefined> = {}): string {
  if (type === "contacts") {
    const n = [p.firstname, p.lastname].filter((x) => x && x.trim()).join(" ");
    return n || p.email || "(no name)";
  }
  if (type === "companies") return p.name || p.domain || "(no name)";
  if (type === "deals") return p.dealname || "(no name)";
  return p.subject || "(no subject)";
}

export function shapeRecord(type: ObjectType, r: HsRecord) {
  return {
    id: r.id,
    name: recordName(type, r.properties),
    properties: r.properties ?? {},
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    ...(r.archived ? { archived: true } : {}),
    ...(r.url ? { url: r.url } : {}),
  };
}

/** Plain text from a HubSpot rich-text body (notes, calls, meetings are HTML), capped. */
export function plainText(html: string | null | undefined, max = MAX_BODY_CHARS): { text: string; truncated?: boolean } {
  const t = String(html ?? "")
    .replace(/<\s*(br|\/p|\/div|\/li)\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t.length > max ? { text: t.slice(0, max), truncated: true } : { text: t };
}

/** Escape plain text for a note or task body (HubSpot stores rich text). */
export function toRichText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>");
}

export function shapeEngagement(kind: EngagementKind, r: HsRecord) {
  const p = r.properties ?? {};
  const base = { id: r.id, kind: kind.slice(0, -1), timestamp: p.hs_timestamp ?? r.createdAt ?? null, ownerId: p.hubspot_owner_id ?? null };
  const body = (v: string | null | undefined) => {
    const b = plainText(v);
    return { body: b.text, ...(b.truncated ? { bodyTruncated: true } : {}) };
  };
  switch (kind) {
    case "notes":
      return { ...base, ...body(p.hs_note_body) };
    case "calls":
      return { ...base, title: p.hs_call_title ?? null, direction: p.hs_call_direction ?? null, status: p.hs_call_status ?? null, durationMs: p.hs_call_duration ?? null, disposition: p.hs_call_disposition ?? null, ...body(p.hs_call_body) };
    case "meetings":
      return { ...base, title: p.hs_meeting_title ?? null, start: p.hs_meeting_start_time ?? null, end: p.hs_meeting_end_time ?? null, outcome: p.hs_meeting_outcome ?? null, ...body(p.hs_meeting_body) };
    case "tasks":
      return { ...base, subject: p.hs_task_subject ?? null, status: p.hs_task_status ?? null, priority: p.hs_task_priority ?? null, type: p.hs_task_type ?? null, ...body(p.hs_task_body) };
    case "emails":
      return { ...base, subject: p.hs_email_subject ?? null, direction: p.hs_email_direction ?? null, status: p.hs_email_status ?? null, from: p.hs_email_from_email ?? null, to: p.hs_email_to_email ?? null };
  }
}

// ---------- search ----------

export interface SearchPage {
  total: number;
  results: HsRecord[];
  paging?: { next?: { after?: string } };
}

export function filterJson(f: FilterArg): Obj {
  const out: Obj = { propertyName: f.property, operator: f.operator };
  if (f.values) out.values = f.values.map(String);
  if (f.value !== undefined) out.value = String(f.value);
  if (f.highValue !== undefined) out.highValue = String(f.highValue);
  return out;
}

export async function search(
  api: ServiceApi,
  type: ObjectType | EngagementKind,
  b: { query?: string; filters?: Obj[]; sorts?: Obj[]; properties: string[]; limit: number; after?: string },
): Promise<SearchPage> {
  if (b.after && Number(b.after) + b.limit > SEARCH_RESULT_CAP) {
    throw new Error(`HubSpot search returns at most ${SEARCH_RESULT_CAP.toLocaleString("en")} results per query; narrow it with filters (e.g. createdate ranges) instead of paging further.`);
  }
  return hs<SearchPage>(api, "POST", `${OBJ}/${type}/search`, {
    json: {
      ...(b.query ? { query: b.query } : {}),
      ...(b.filters?.length ? { filterGroups: [{ filters: b.filters }] } : {}),
      ...(b.sorts?.length ? { sorts: b.sorts } : {}),
      properties: b.properties,
      limit: b.limit,
      ...(b.after ? { after: b.after } : {}),
    },
    need: readScope(type),
  });
}

/** Recent activities of one kind associated with a record, newest first. */
export async function engagementsOf(api: ServiceApi, type: ObjectType, id: string, kind: EngagementKind, limit: number, after?: string) {
  const r = await search(api, kind, {
    filters: [{ propertyName: `associations.${OBJECTS[type].singular}`, operator: "EQ", value: id }],
    sorts: [{ propertyName: "hs_timestamp", direction: "DESCENDING" }],
    properties: ENGAGEMENT_PROPS[kind],
    limit,
    after,
  });
  return { total: r.total, items: r.results.map((x) => shapeEngagement(kind, x)), nextAfter: r.paging?.next?.after ?? null };
}

// ---------- records ----------

export async function getRecord(api: ServiceApi, type: ObjectType, id: string, properties: string[], associations?: string[]): Promise<HsRecord> {
  return hs<HsRecord>(api, "GET", `${OBJ}/${type}/${id}`, {
    query: { properties: properties.join(","), ...(associations?.length ? { associations: associations.join(",") } : {}), archived: false },
    need: readScope(type),
  });
}

/** The record's name, and its pipeline for deals and tickets; throws a clear error when it does not exist. */
export async function recordSummary(api: ServiceApi, type: ObjectType, id: string): Promise<{ name: string; pipeline?: string; stage?: string }> {
  const info = OBJECTS[type];
  let r: HsRecord;
  try {
    r = await getRecord(api, type, id, [...info.nameProps, ...(info.pipelineProp ? [info.pipelineProp, info.stageProp!] : [])]);
  } catch (e) {
    if (isNotFound(e)) throw new Error(`There is no ${info.word} with id ${id} in this HubSpot account (or it was archived).`);
    throw e;
  }
  const p = r.properties ?? {};
  return { name: recordName(type, p), ...(info.pipelineProp && p[info.pipelineProp] ? { pipeline: p[info.pipelineProp]!, stage: p[info.stageProp!] ?? undefined } : {}) };
}

// ---------- properties ----------

export interface HsProperty {
  name: string;
  label?: string;
  type?: string;
  fieldType?: string;
  description?: string;
  groupName?: string;
  options?: { label?: string; value?: string; hidden?: boolean; displayOrder?: number }[];
  calculated?: boolean;
  hidden?: boolean;
  hasUniqueValue?: boolean;
  modificationMetadata?: { readOnlyValue?: boolean; readOnlyDefinition?: boolean; archivable?: boolean };
}

export async function listProperties(api: ServiceApi, type: ObjectType): Promise<HsProperty[]> {
  const r = await hs<{ results: HsProperty[] }>(api, "GET", `/crm/properties/${API_VERSION}/${type}`, { query: { archived: false }, need: `crm.schemas.${type}.read` });
  return r.results ?? [];
}

const isReadOnly = (p: HsProperty) => p.modificationMetadata?.readOnlyValue === true || p.calculated === true;

/** Similar property names, for an unknown-property message. */
function similar(name: string, all: HsProperty[]): string[] {
  const parts = name.split("_").filter((x) => x.length > 2);
  return all
    .filter((p) => p.name.includes(name) || name.includes(p.name) || parts.some((x) => p.name.includes(x)) || (p.label ?? "").toLowerCase().includes(name.replace(/_/g, " ")))
    .slice(0, 5)
    .map((p) => p.name);
}

/**
 * Check every value against the properties API and convert it to what HubSpot stores: unknown and read-only
 * properties are refused, dropdown labels become option values, numbers, booleans and dates are checked.
 */
export function validateProperties(type: ObjectType, values: Record<string, string | number | boolean | null>, all: HsProperty[]): Record<string, string> {
  const byName = new Map(all.map((p) => [p.name, p]));
  const info = OBJECTS[type];
  const out: Record<string, string> = {};
  const problems: string[] = [];
  for (const [k, raw] of Object.entries(values)) {
    if (k === info.pipelineProp || k === info.stageProp) {
      problems.push(`${k}: pass the pipeline and stage as the pipeline and stage arguments (names or ids), not as properties`);
      continue;
    }
    const p = byName.get(k);
    if (!p) {
      const s = similar(k, all);
      problems.push(`${k}: no such ${info.word} property${s.length ? ` (did you mean ${s.join(", ")}?)` : ""}; see hubspot_properties`);
      continue;
    }
    if (isReadOnly(p)) {
      problems.push(`${k}: read only in HubSpot (calculated or set by HubSpot)`);
      continue;
    }
    if (raw === null || raw === "") {
      out[k] = "";
      continue;
    }
    const v = String(raw);
    switch (p.type) {
      case "number":
        if (!Number.isFinite(Number(v))) problems.push(`${k}: "${v.slice(0, 40)}" is not a number`);
        else out[k] = String(Number(v));
        break;
      case "bool":
        if (!/^(true|false)$/i.test(v)) problems.push(`${k}: give true or false`);
        else out[k] = v.toLowerCase();
        break;
      case "date":
      case "datetime":
        if (!/^\d{10,13}$/.test(v) && Number.isNaN(Date.parse(v))) problems.push(`${k}: "${v.slice(0, 40)}" is not a date (use YYYY-MM-DD or an ISO 8601 time)`);
        else out[k] = v;
        break;
      case "enumeration": {
        const opts = (p.options ?? []).filter((o) => typeof o.value === "string");
        const pick = (one: string) => opts.find((o) => o.value === one) ?? opts.find((o) => (o.label ?? "").toLowerCase() === one.toLowerCase() || (o.value ?? "").toLowerCase() === one.toLowerCase());
        const wanted = p.fieldType === "checkbox" ? v.split(";").map((x) => x.trim()).filter(Boolean) : [v];
        const got = wanted.map((w) => [w, pick(w)] as const);
        const bad = got.filter(([, o]) => !o).map(([w]) => w);
        if (bad.length) {
          problems.push(`${k}: "${bad.join(", ").slice(0, 60)}" is not an option (options: ${opts.slice(0, 15).map((o) => o.label ? `${o.value} (${o.label})` : o.value).join(", ")}${opts.length > 15 ? ", ..." : ""})`);
        } else out[k] = got.map(([, o]) => o!.value!).join(";");
        break;
      }
      default:
        out[k] = v;
    }
  }
  if (problems.length) throw new Error(`HubSpot would refuse these properties; nothing was changed:\n- ${problems.join("\n- ")}`);
  return out;
}

// ---------- pipelines ----------

export interface HsStage {
  id: string;
  label: string;
  displayOrder?: number;
  archived?: boolean;
  metadata?: Record<string, string>;
}
export interface HsPipeline {
  id: string;
  label: string;
  displayOrder?: number;
  archived?: boolean;
  stages: HsStage[];
}

export async function listPipelines(api: ServiceApi, type: "deals" | "tickets"): Promise<HsPipeline[]> {
  const r = await hs<{ results: HsPipeline[] }>(api, "GET", `/crm/pipelines/${API_VERSION}/${type}`, { need: readScope(type) });
  return (r.results ?? []).filter((p) => !p.archived).sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0));
}

const same = (a: string, b: string) => a === b || a.trim().toLowerCase() === b.trim().toLowerCase();

export interface StageChoice {
  pipelineId: string;
  pipelineLabel: string;
  stageId: string;
  stageLabel: string;
}

/**
 * Resolve a pipeline and stage given by id or label. Without a pipeline: the record's current pipeline, else the
 * only pipeline that has such a stage, else (no stage either) nothing.
 */
export async function resolveStage(api: ServiceApi, type: "deals" | "tickets", a: { pipeline?: string; stage?: string; currentPipeline?: string }): Promise<StageChoice> {
  const all = await listPipelines(api, type);
  if (!all.length) throw new Error(`This HubSpot account has no ${type} pipelines.`);
  let pipe: HsPipeline | undefined;
  if (a.pipeline) {
    pipe = all.find((p) => p.id === a.pipeline) ?? all.find((p) => same(p.label, a.pipeline!));
    if (!pipe) throw new Error(`No ${type} pipeline "${a.pipeline}". Pipelines: ${all.map((p) => `${p.label} (${p.id})`).join(", ")}.`);
  } else if (a.currentPipeline && !a.stage) {
    pipe = all.find((p) => p.id === a.currentPipeline);
  } else if (a.currentPipeline && a.stage) {
    const cur = all.find((p) => p.id === a.currentPipeline);
    if (cur && cur.stages.some((s) => s.id === a.stage || same(s.label, a.stage!))) pipe = cur;
  }
  if (!pipe && a.stage) {
    const having = all.filter((p) => p.stages.some((s) => !s.archived && (s.id === a.stage || same(s.label, a.stage!))));
    if (having.length > 1) throw new Error(`Stage "${a.stage}" exists in several ${type} pipelines (${having.map((p) => p.label).join(", ")}); give pipeline too.`);
    pipe = having[0];
    if (!pipe) throw new Error(`No ${type} stage "${a.stage}"${a.currentPipeline ? "" : " in any pipeline"}. See hubspot_pipelines for the stages.`);
  }
  if (!pipe) throw new Error(`Give a stage for the ${type.slice(0, -1)} (see hubspot_pipelines).`);
  const stages = pipe.stages.filter((s) => !s.archived).sort((x, y) => (x.displayOrder ?? 0) - (y.displayOrder ?? 0));
  const st = a.stage ? (stages.find((s) => s.id === a.stage) ?? stages.find((s) => same(s.label, a.stage!))) : undefined;
  if (!st) throw new Error(`${a.stage ? `No stage "${a.stage}"` : "A stage is needed"} in pipeline ${pipe.label}. Stages: ${stages.map((s) => `${s.label} (${s.id})`).join(", ")}.`);
  return { pipelineId: pipe.id, pipelineLabel: pipe.label, stageId: st.id, stageLabel: st.label };
}

// ---------- owners ----------

export interface HsOwner {
  id: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  userId?: number | null;
  archived?: boolean;
  teams?: { id?: string; name?: string; primary?: boolean }[];
}

export function shapeOwner(o: HsOwner) {
  return {
    id: o.id,
    name: [o.firstName, o.lastName].filter(Boolean).join(" ") || null,
    email: o.email ?? null,
    userId: o.userId ?? null,
    archived: o.archived === true,
    teams: (o.teams ?? []).map((t) => ({ id: t.id, name: t.name, primary: t.primary === true })),
  };
}

/** An active owner by id or e-mail; throws a clear error when there is none. */
export async function resolveOwner(api: ServiceApi, owner: string): Promise<HsOwner> {
  const need = "crm.objects.owners.read";
  if (/^\d+$/.test(owner)) {
    try {
      const o = await hs<HsOwner>(api, "GET", `/crm/owners/${API_VERSION}/${owner}`, { query: { idProperty: "id", archived: false }, need });
      if (o && !o.archived) return o;
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
    throw new Error(`There is no active owner with id ${owner}; see hubspot_owners.`);
  }
  const r = await hs<{ results: HsOwner[] }>(api, "GET", `/crm/owners/${API_VERSION}`, { query: { email: owner, limit: 10, archived: false }, need });
  const o = (r.results ?? []).find((x) => (x.email ?? "").toLowerCase() === owner.toLowerCase());
  if (!o) throw new Error(`There is no active owner with e-mail ${owner}; see hubspot_owners.`);
  return o;
}
