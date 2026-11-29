/** Read tools of the HubSpot service. They GET, plus POST to the CRM search endpoints (declared read-only). */
import { z } from "zod";
import { readTool } from "../types";
import {
  afterArg,
  API_VERSION,
  ENGAGEMENT_KINDS,
  engagementsOf,
  filterArg,
  filterJson,
  getRecord,
  hs,
  idArg,
  isNotFound,
  listPipelines,
  listProperties,
  OBJECT_TYPES,
  OBJECTS,
  objectTypeArg,
  propertiesArg,
  propName,
  search,
  SEARCH_RESULT_CAP,
  shapeEngagement,
  shapeOwner,
  shapeRecord,
  type EngagementKind,
  type HsOwner,
  type HsRecord,
} from "./api";

export const hubspotRecords = readTool({
  name: "hubspot_records",
  title: "Search or list records",
  description:
    "Find contacts, companies, deals or tickets with HubSpot's CRM search: a text query (matches names, e-mails, domains, deal names, ticket subjects), " +
    "up to 6 property filters combined with AND (operators EQ, NEQ, LT, LTE, GT, GTE, BETWEEN, IN, NOT_IN, HAS_PROPERTY, NOT_HAS_PROPERTY, CONTAINS_TOKEN with * wildcards), " +
    "associatedWith to limit to records linked to another record, one sort, and chosen properties. With nothing set, lists records. " +
    `Follow nextAfter for more; HubSpot stops at ${SEARCH_RESULT_CAP.toLocaleString("en")} results per query. Dropdown filters are case-sensitive; IN on text needs lower case. New records can take a moment to appear.`,
  input: {
    objectType: objectTypeArg,
    query: z.string().min(1).max(200).optional().describe("Text to search for"),
    filters: z.array(filterArg).max(6).optional().describe("Property filters, all must match"),
    associatedWith: z.object({ objectType: objectTypeArg, id: idArg }).optional().describe("Only records associated with this record"),
    sort: z.object({ property: propName, direction: z.enum(["asc", "desc"]).default("desc") }).optional(),
    properties: propertiesArg.optional(),
    limit: z.number().int().min(1).max(100).default(20),
    after: afterArg.optional(),
  },
  pagingHint: "Use a smaller limit or fewer properties, and follow nextAfter.",
  async run({ api }, a) {
    const filters = (a.filters ?? []).map(filterJson);
    if (a.associatedWith) {
      if (filters.length >= 6) throw new Error("At most 6 filters, associatedWith included.");
      filters.push({ propertyName: `associations.${OBJECTS[a.associatedWith.objectType].singular}`, operator: "EQ", value: a.associatedWith.id });
    }
    const properties = a.properties ?? OBJECTS[a.objectType].defaults;
    const r = await search(api, a.objectType, {
      query: a.query,
      filters,
      sorts: a.sort ? [{ propertyName: a.sort.property, direction: a.sort.direction === "asc" ? "ASCENDING" : "DESCENDING" }] : undefined,
      properties,
      limit: a.limit,
      after: a.after,
    });
    const next = r.paging?.next?.after;
    const capped = next !== undefined && Number(next) >= SEARCH_RESULT_CAP;
    return {
      objectType: a.objectType,
      total: r.total,
      records: r.results.map((x) => shapeRecord(a.objectType, x)),
      hasMore: next !== undefined && !capped,
      ...(next !== undefined && !capped ? { nextAfter: next } : {}),
      ...(r.total > SEARCH_RESULT_CAP ? { note: `More than ${SEARCH_RESULT_CAP.toLocaleString("en")} matches; HubSpot returns only the first ${SEARCH_RESULT_CAP.toLocaleString("en")}. Narrow the filters.` } : {}),
    };
  },
});

const ASSOC_LIMIT = 100;

export const hubspotRecord = readTool({
  name: "hubspot_record",
  title: "One record",
  description:
    "One contact, company, deal or ticket by id: its properties (defaults, or the ones you name), the ids of associated contacts, companies, deals and tickets " +
    `(first ${ASSOC_LIMIT} of each), and its most recent activity (notes, calls, meetings, tasks, e-mail metadata). For more activity use hubspot_engagements.`,
  input: {
    objectType: objectTypeArg,
    id: idArg,
    properties: propertiesArg.optional(),
    recentActivity: z.number().int().min(0).max(20).default(5).describe("How many recent activities to include (0 for none)"),
  },
  async run({ api }, a) {
    const others = OBJECT_TYPES.filter((t) => t !== a.objectType);
    let r: HsRecord;
    try {
      r = await getRecord(api, a.objectType, a.id, a.properties ?? OBJECTS[a.objectType].defaults, others);
    } catch (e) {
      if (isNotFound(e)) throw new Error(`There is no ${OBJECTS[a.objectType].word} with id ${a.id} in this HubSpot account (or it was archived).`);
      throw e;
    }
    const associations: Record<string, { ids: string[]; more?: boolean }> = {};
    for (const t of others) {
      const hit = Object.entries(r.associations ?? {}).find(([k]) => k === t || k === OBJECTS[t].singular || k.startsWith(`${t}`));
      const ids = [...new Set((hit?.[1].results ?? []).map((x) => String(x.id)))];
      associations[t] = { ids: ids.slice(0, ASSOC_LIMIT), ...(ids.length > ASSOC_LIMIT ? { more: true } : {}) };
    }
    let recentActivity: unknown[] = [];
    const activityErrors: Record<string, string> = {};
    if (a.recentActivity > 0) {
      const lists: { items: ReturnType<typeof shapeEngagement>[] }[] = [];
      for (const k of ENGAGEMENT_KINDS) {
        lists.push(
          await engagementsOf(api, a.objectType, a.id, k, a.recentActivity).catch((e: unknown) => {
            activityErrors[k] = e instanceof Error ? e.message : String(e);
            return { items: [] };
          }),
        );
      }
      recentActivity = lists
        .flatMap((l) => l.items)
        .sort((x, y) => String(y.timestamp ?? "").localeCompare(String(x.timestamp ?? "")))
        .slice(0, a.recentActivity);
    }
    return {
      objectType: a.objectType,
      ...shapeRecord(a.objectType, r),
      associations,
      recentActivity,
      ...(Object.keys(activityErrors).length ? { activityErrors, partial: true } : {}),
    };
  },
});

export const hubspotEngagements = readTool({
  name: "hubspot_engagements",
  title: "Activity of a record",
  description:
    "Notes, calls, meetings, tasks and e-mails (metadata only: subject, direction, status, from, to) associated with one record, newest first. " +
    "Bodies are plain text, capped. Give one kind to page with after.",
  input: {
    objectType: objectTypeArg,
    id: idArg,
    kinds: z.array(z.enum(ENGAGEMENT_KINDS)).min(1).max(5).optional().describe("Default: all five"),
    limit: z.number().int().min(1).max(100).default(10).describe("Per kind"),
    after: afterArg.optional().describe("Paging cursor (only with exactly one kind)"),
  },
  pagingHint: "Ask for one kind with a smaller limit and follow nextAfter.",
  async run({ api }, a) {
    const kinds: readonly EngagementKind[] = a.kinds ? [...new Set(a.kinds)] : ENGAGEMENT_KINDS;
    if (a.after && kinds.length !== 1) throw new Error("after pages one kind at a time; give exactly one kind.");
    const out: Record<string, unknown> = {};
    const errors: Record<string, string> = {};
    for (const k of kinds) {
      try {
        const r = await engagementsOf(api, a.objectType, a.id, k, a.limit, a.after);
        out[k] = { total: r.total, items: r.items, ...(r.nextAfter ? { nextAfter: r.nextAfter } : {}) };
      } catch (e) {
        errors[k] = e instanceof Error ? e.message : String(e);
      }
    }
    if (!Object.keys(out).length) throw new Error(`HubSpot activity could not be read: ${Object.entries(errors).map(([k, m]) => `${k}: ${m}`).join(" | ")}`);
    return { objectType: a.objectType, id: a.id, ...out, ...(Object.keys(errors).length ? { errors, partial: true } : {}) };
  },
});

export const hubspotPipelines = readTool({
  name: "hubspot_pipelines",
  title: "Deal and ticket pipelines",
  description: "Pipelines of deals or tickets with their stages in order (id, label, deal probability or ticket state, closed or open). Stage ids are what dealstage and hs_pipeline_stage hold.",
  input: { objectType: z.enum(["deals", "tickets"]) },
  async run({ api }, a) {
    const pipes = await listPipelines(api, a.objectType);
    return {
      objectType: a.objectType,
      pipelines: pipes.map((p) => ({
        id: p.id,
        label: p.label,
        stages: p.stages
          .filter((s) => !s.archived)
          .sort((x, y) => (x.displayOrder ?? 0) - (y.displayOrder ?? 0))
          .map((s) => ({
            id: s.id,
            label: s.label,
            ...(s.metadata?.probability !== undefined ? { probability: Number(s.metadata.probability) } : {}),
            ...(s.metadata?.ticketState ? { ticketState: s.metadata.ticketState } : {}),
            ...(s.metadata?.isClosed !== undefined ? { closed: String(s.metadata.isClosed) === "true" } : {}),
          })),
      })),
    };
  },
});

export const hubspotOwners = readTool({
  name: "hubspot_owners",
  title: "Owners",
  description: "Users records can be assigned to (owner id, name, e-mail, teams). The owner id is what hubspot_owner_id holds and what hubspot_task_create takes.",
  input: {
    email: z.string().email().max(254).optional().describe("Only the owner with this e-mail"),
    includeArchived: z.boolean().default(false).describe("Deactivated users instead of active ones"),
    limit: z.number().int().min(1).max(100).default(100),
    after: z.string().min(1).max(200).regex(/^[A-Za-z0-9_=-]+$/).optional(),
  },
  pagingHint: "Use a smaller limit and follow nextAfter.",
  async run({ api }, a) {
    const r = await hs<{ results: HsOwner[]; paging?: { next?: { after?: string } } }>(api, "GET", `/crm/owners/${API_VERSION}`, {
      query: { email: a.email, archived: a.includeArchived, limit: a.limit, after: a.after },
      need: "crm.objects.owners.read",
    });
    const next = r.paging?.next?.after;
    return { owners: (r.results ?? []).map(shapeOwner), hasMore: !!next, ...(next ? { nextAfter: next } : {}) };
  },
});

const MAX_OPTIONS = 100;

export const hubspotProperties = readTool({
  name: "hubspot_properties",
  title: "Properties of an object",
  description:
    "The properties of contacts, companies, deals or tickets: internal name (what filters and writes use), label, type, field type, group, dropdown options, and whether it is read only. " +
    "Filter with query (matches name or label) or names. Hidden and HubSpot-calculated properties are marked.",
  input: {
    objectType: objectTypeArg,
    query: z.string().min(1).max(100).optional().describe("Only properties whose name or label contains this"),
    names: z.array(propName).min(1).max(100).optional().describe("Only these properties"),
    includeHidden: z.boolean().default(false),
    limit: z.number().int().min(1).max(500).default(200),
    offset: z.number().int().min(0).default(0),
  },
  pagingHint: "Use query or names, or page with offset and a smaller limit.",
  async run({ api }, a) {
    const all = await listProperties(api, a.objectType);
    const q = a.query?.toLowerCase();
    const want = a.names ? new Set(a.names) : undefined;
    const hits = all
      .filter((p) => (want ? want.has(p.name) : a.includeHidden || !p.hidden))
      .filter((p) => !q || p.name.toLowerCase().includes(q) || (p.label ?? "").toLowerCase().includes(q))
      .sort((x, y) => x.name.localeCompare(y.name));
    const page = hits.slice(a.offset, a.offset + a.limit);
    return {
      objectType: a.objectType,
      total: hits.length,
      properties: page.map((p) => {
        const options = (p.options ?? []).filter((o) => !o.hidden);
        return {
          name: p.name,
          label: p.label ?? null,
          type: p.type ?? null,
          fieldType: p.fieldType ?? null,
          group: p.groupName ?? null,
          ...(p.description ? { description: p.description.slice(0, 300) } : {}),
          readOnly: p.modificationMetadata?.readOnlyValue === true || p.calculated === true,
          ...(p.hidden ? { hidden: true } : {}),
          ...(p.hasUniqueValue ? { unique: true } : {}),
          ...(options.length ? { options: options.slice(0, MAX_OPTIONS).map((o) => ({ value: o.value, label: o.label })), ...(options.length > MAX_OPTIONS ? { optionsTruncated: options.length } : {}) } : {}),
        };
      }),
      ...(a.offset + page.length < hits.length ? { nextOffset: a.offset + page.length } : {}),
      ...(want ? { missing: [...want].filter((n) => !all.some((p) => p.name === n)) } : {}),
    };
  },
});

export const HUBSPOT_READ_TOOLS = [hubspotRecords, hubspotRecord, hubspotEngagements, hubspotPipelines, hubspotOwners, hubspotProperties];
