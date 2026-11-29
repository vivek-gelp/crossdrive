/**
 * Write tools of the HubSpot service. Deliberately absent: deleting or archiving records (HubSpot's archive is a
 * recycle bin, still left out of this release), merges, batch operations, marketing e-mails, sequences, workflows,
 * forms, list membership, imports and exports, settings, users and teams, CMS and payments.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";
import { writeTool } from "../types";
import {
  API_VERSION,
  hs,
  idArg,
  isNotFound,
  listProperties,
  OBJ,
  OBJECTS,
  objectTypeArg,
  ownerArg,
  propertyValuesArg,
  recordName,
  recordSummary,
  resolveOwner,
  resolveStage,
  search,
  toRichText,
  validateProperties,
  writeScope,
  type HsRecord,
  type ObjectType,
  type StageChoice,
} from "./api";

type Values = Record<string, string | number | boolean | null>;
const stageArgs = {
  pipeline: z.string().min(1).max(100).optional().describe("Deals and tickets: pipeline label or id (see hubspot_pipelines)"),
  stage: z.string().min(1).max(100).optional().describe("Deals and tickets: stage label or id, e.g. \"Closed won\""),
};

interface Prepared {
  properties: Record<string, string>;
  stage?: StageChoice;
}

/** Validate the values and resolve pipeline and stage; GET only, so it runs in plan() and again in run(). */
async function prepare(api: ServiceApi, type: ObjectType, values: Values, a: { pipeline?: string; stage?: string; currentPipeline?: string; create: boolean }): Promise<Prepared> {
  const info = OBJECTS[type];
  if ((a.pipeline || a.stage) && !info.pipelineProp) throw new Error(`${info.word}s have no pipeline or stage; pipeline and stage apply to deals and tickets.`);
  const properties = Object.keys(values).length ? validateProperties(type, values, await listProperties(api, type)) : {};
  let stage: StageChoice | undefined;
  if (info.pipelineProp && (a.stage || a.pipeline || a.create)) {
    if (a.create && !a.stage) throw new Error(`A new ${info.word} needs a stage: give stage (and pipeline if there are several), see hubspot_pipelines.`);
    stage = await resolveStage(api, type as "deals" | "tickets", { pipeline: a.pipeline, stage: a.stage, currentPipeline: a.currentPipeline });
    properties[info.pipelineProp] = stage.pipelineId;
    properties[info.stageProp!] = stage.stageId;
  }
  return { properties, ...(stage ? { stage } : {}) };
}

function requireFor(type: ObjectType, p: Record<string, string>): void {
  const has = (k: string) => (p[k] ?? "").trim() !== "";
  if (type === "contacts" && !["email", "firstname", "lastname"].some(has)) throw new Error("A new contact needs at least an email, firstname or lastname.");
  if (type === "companies" && !has("name") && !has("domain")) throw new Error("A new company needs a name or domain.");
  if (type === "deals" && !has("dealname")) throw new Error("A new deal needs a dealname.");
  if (type === "tickets" && !has("subject")) throw new Error("A new ticket needs a subject.");
}

/** Existing records that look like the one about to be created (same e-mail, same name, same domain). */
async function duplicates(api: ServiceApi, type: ObjectType, p: Record<string, string>): Promise<{ by: string; records: { id: string; name: string }[] } | undefined> {
  const look = async (by: string, filters: Record<string, string>[]) => {
    const r = await search(api, type, { filters, properties: OBJECTS[type].nameProps, limit: 5 });
    return r.results.length ? { by, records: r.results.map((x) => ({ id: x.id, name: recordName(type, x.properties) })) } : undefined;
  };
  const eq = (k: string) => ({ propertyName: k, operator: "EQ", value: p[k]! });
  if (type === "contacts") {
    if (p.email) return look("e-mail", [{ propertyName: "email", operator: "EQ", value: p.email.toLowerCase() }]);
    if (p.firstname && p.lastname) return look("name", [eq("firstname"), eq("lastname")]);
  }
  if (type === "companies" && p.domain) return look("domain", [eq("domain")]);
  return undefined;
}

const stageText = (s?: StageChoice) => (s ? `stage ${s.stageLabel} (${s.pipelineLabel})` : "");

export const hubspotRecordCreate = writeTool({
  name: "hubspot_record_create",
  title: "Create a record",
  description:
    "Create a contact, company, deal or ticket. Properties are checked against HubSpot's properties first (unknown, read-only or invalid values are refused). " +
    "Deals and tickets need a stage (names accepted). A contact with the same e-mail (or the same first and last name), or a company with the same domain, is refused unless allowDuplicate=true.",
  input: { objectType: objectTypeArg, properties: propertyValuesArg, ...stageArgs, allowDuplicate: z.boolean().default(false) },
  async plan({ api }, a) {
    const p = await prepare(api, a.objectType, a.properties, { ...a, create: true });
    requireFor(a.objectType, p.properties);
    const word = OBJECTS[a.objectType].word;
    const dup = await duplicates(api, a.objectType, p.properties);
    if (dup && !a.allowDuplicate) {
      throw new Error(`A ${word} with the same ${dup.by} already exists: ${dup.records.map((r) => `${r.id} ("${r.name}")`).join(", ")}. Update it with hubspot_record_update, or pass allowDuplicate=true to create another one; nothing was changed.`);
    }
    const name = recordName(a.objectType, p.properties);
    return {
      summary: `Create ${word} "${name}" with ${Object.keys(p.properties).length} properties${p.stage ? `, ${stageText(p.stage)}` : ""}${dup ? ` (allowDuplicate: ${dup.records.length} similar exist${dup.by === "e-mail" ? "; HubSpot itself refuses a second contact with the same primary e-mail" : ""})` : ""}.`,
      details: { properties: Object.keys(p.properties) },
    };
  },
  async run({ api }, a) {
    const p = await prepare(api, a.objectType, a.properties, { ...a, create: true });
    const r = await hs<HsRecord>(api, "POST", `${OBJ}/${a.objectType}`, { json: { properties: p.properties }, need: writeScope(a.objectType) });
    return { objectType: a.objectType, id: r.id, name: recordName(a.objectType, { ...p.properties, ...r.properties }), ...(r.url ? { url: r.url } : {}) };
  },
  audit: (a, r) => ({ target: `${a.objectType}/${r.id}`, summary: `created ${OBJECTS[a.objectType].word} "${r.name}"` }),
});

export const hubspotRecordUpdate = writeTool({
  name: "hubspot_record_update",
  title: "Update a record",
  description:
    "Change properties of a contact, company, deal or ticket (checked against HubSpot's properties first; null or \"\" clears a value), " +
    "or move a deal or ticket to another stage (stage and pipeline by name or id). HubSpot keeps each property's history.",
  input: { objectType: objectTypeArg, id: idArg, properties: propertyValuesArg.optional(), ...stageArgs },
  destructive: true,
  idempotent: true,
  async plan({ api }, a) {
    if (!Object.keys(a.properties ?? {}).length && !a.stage && !a.pipeline) throw new Error("Nothing to change: give properties or a stage.");
    const cur = await recordSummary(api, a.objectType, a.id);
    const p = await prepare(api, a.objectType, a.properties ?? {}, { ...a, currentPipeline: cur.pipeline, create: false });
    const names = Object.keys(a.properties ?? {});
    const move = p.stage ? `${p.stage.stageId === cur.stage ? "stage stays" : "stage ->"} ${p.stage.stageLabel} (${p.stage.pipelineLabel})` : "";
    return { summary: `Update ${OBJECTS[a.objectType].word} ${a.id} ("${cur.name}"): ${[names.join(", "), move].filter(Boolean).join("; ")}.`, details: { properties: Object.keys(p.properties) } };
  },
  async run({ api }, a) {
    const cur = await recordSummary(api, a.objectType, a.id);
    const p = await prepare(api, a.objectType, a.properties ?? {}, { ...a, currentPipeline: cur.pipeline, create: false });
    const r = await hs<HsRecord>(api, "PATCH", `${OBJ}/${a.objectType}/${a.id}`, { json: { properties: p.properties }, need: writeScope(a.objectType) });
    return { objectType: a.objectType, id: a.id, name: cur.name, updated: Object.keys(p.properties), updatedAt: r.updatedAt };
  },
  audit: (a, r) => ({ target: `${a.objectType}/${a.id}`, summary: `updated ${OBJECTS[a.objectType].word} "${r.name}": ${r.updated.join(", ")}` }),
});

const recordArg = z.object({ objectType: objectTypeArg, id: idArg });

export const hubspotNoteCreate = writeTool({
  name: "hubspot_note_create",
  title: "Add a note to a record",
  description: "Add a note to the timeline of a contact, company, deal or ticket. Plain text; line breaks are kept.",
  input: {
    objectType: objectTypeArg,
    id: idArg,
    body: z.string().min(1).max(20_000),
    owner: ownerArg.optional().describe("Owner shown as the note's author: id (from hubspot_owners) or e-mail"),
    timestamp: z.string().datetime({ offset: true }).optional().describe("Where the note sits on the timeline (default: now)"),
  },
  async plan({ api }, a) {
    const rec = await recordSummary(api, a.objectType, a.id);
    const owner = a.owner ? await resolveOwner(api, a.owner) : undefined;
    return `Add a note (${a.body.length} characters) to ${OBJECTS[a.objectType].word} ${a.id} ("${rec.name}")${owner ? ` as owner ${owner.id}` : ""}.`;
  },
  async run({ api }, a) {
    const rec = await recordSummary(api, a.objectType, a.id);
    const owner = a.owner ? await resolveOwner(api, a.owner) : undefined;
    const n = await hs<HsRecord>(api, "POST", `${OBJ}/notes`, {
      json: {
        properties: { hs_timestamp: a.timestamp ?? new Date().toISOString(), hs_note_body: toRichText(a.body), ...(owner ? { hubspot_owner_id: owner.id } : {}) },
        associations: [{ to: { id: a.id }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: OBJECTS[a.objectType].noteType }] }],
      },
      need: "crm.objects.notes.write",
    });
    return { noteId: n.id, objectType: a.objectType, id: a.id, name: rec.name };
  },
  audit: (a, r) => ({ target: `${a.objectType}/${a.id}`, summary: `added note ${r.noteId} to ${OBJECTS[a.objectType].word} "${r.name}"` }),
});

export const hubspotTaskCreate = writeTool({
  name: "hubspot_task_create",
  title: "Create a task for an owner",
  description: "Create a task (status Not started) assigned to an owner, with a due time, optionally on a contact, company, deal or ticket.",
  input: {
    subject: z.string().min(1).max(500),
    body: z.string().max(20_000).optional().describe("Task notes"),
    dueAt: z.string().datetime({ offset: true }).describe("Due date and time, ISO 8601"),
    owner: ownerArg,
    priority: z.enum(["LOW", "MEDIUM", "HIGH"]).optional(),
    type: z.enum(["TODO", "CALL", "EMAIL"]).default("TODO"),
    record: recordArg.optional().describe("Record the task is about"),
  },
  async plan({ api }, a) {
    const owner = await resolveOwner(api, a.owner);
    const rec = a.record ? await recordSummary(api, a.record.objectType, a.record.id) : undefined;
    const who = [owner.firstName, owner.lastName].filter(Boolean).join(" ") || owner.email || owner.id;
    return `Create ${a.type} task "${a.subject}" due ${a.dueAt} for ${who} (owner ${owner.id})${rec && a.record ? ` on ${OBJECTS[a.record.objectType].word} ${a.record.id} ("${rec.name}")` : ""}.`;
  },
  async run({ api }, a) {
    const owner = await resolveOwner(api, a.owner);
    if (a.record) await recordSummary(api, a.record.objectType, a.record.id);
    const t = await hs<HsRecord>(api, "POST", `${OBJ}/tasks`, {
      json: {
        properties: {
          hs_timestamp: a.dueAt,
          hs_task_subject: a.subject,
          ...(a.body ? { hs_task_body: toRichText(a.body) } : {}),
          hs_task_status: "NOT_STARTED",
          ...(a.priority ? { hs_task_priority: a.priority } : {}),
          hs_task_type: a.type,
          hubspot_owner_id: owner.id,
        },
        ...(a.record ? { associations: [{ to: { id: a.record.id }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: OBJECTS[a.record.objectType].taskType }] }] } : {}),
      },
      need: "crm.objects.tasks.write",
    });
    return { taskId: t.id, ownerId: owner.id, ...(a.record ? { record: `${a.record.objectType}/${a.record.id}` } : {}) };
  },
  audit: (a, r) => ({ target: `tasks/${r.taskId}`, summary: `created task "${a.subject}" for owner ${r.ownerId}${r.record ? ` on ${r.record}` : ""}` }),
});

async function associated(api: ServiceApi, from: { objectType: ObjectType; id: string }, to: { objectType: ObjectType; id: string }): Promise<boolean> {
  try {
    const r = await hs<{ results?: { toObjectId?: string | number }[] }>(api, "GET", `${OBJ}/${from.objectType}/${from.id}/associations/${to.objectType}`, { query: { limit: 500 } });
    return (r.results ?? []).some((x) => String(x.toObjectId) === to.id);
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

export const hubspotAssociationCreate = writeTool({
  name: "hubspot_association_create",
  title: "Associate two records",
  description: "Link two records of different types (e.g. a contact to a company, a deal to a contact) with HubSpot's default association. Labels are not set.",
  input: { from: recordArg, to: recordArg },
  idempotent: true,
  async plan({ api }, a) {
    if (a.from.objectType === a.to.objectType) throw new Error("Associating two records of the same type (e.g. parent and child companies) needs a label and is not included; link records of different types.");
    const [f, t] = [await recordSummary(api, a.from.objectType, a.from.id), await recordSummary(api, a.to.objectType, a.to.id)];
    if (await associated(api, a.from, a.to)) throw new Error(`${OBJECTS[a.from.objectType].word} ${a.from.id} ("${f.name}") is already associated with ${OBJECTS[a.to.objectType].word} ${a.to.id} ("${t.name}"); nothing was changed.`);
    return `Associate ${OBJECTS[a.from.objectType].word} ${a.from.id} ("${f.name}") with ${OBJECTS[a.to.objectType].word} ${a.to.id} ("${t.name}").`;
  },
  async run({ api }, a) {
    await hs(api, "PUT", `/crm/objects/${API_VERSION}/${a.from.objectType}/${a.from.id}/associations/default/${a.to.objectType}/${a.to.id}`, { need: `${writeScope(a.from.objectType)} and ${writeScope(a.to.objectType)}` });
    return { from: `${a.from.objectType}/${a.from.id}`, to: `${a.to.objectType}/${a.to.id}` };
  },
  audit: (_a, r) => ({ target: `${r.from} -> ${r.to}`, summary: `associated ${r.from} with ${r.to}` }),
});

export const HUBSPOT_WRITE_TOOLS = [hubspotRecordCreate, hubspotRecordUpdate, hubspotNoteCreate, hubspotTaskCreate, hubspotAssociationCreate];
