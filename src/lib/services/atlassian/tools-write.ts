/**
 * Write tools of the Jira & Confluence service. Deliberately absent: deleting issues, pages, comments or attachments,
 * attachment uploads, bulk changes, project/space creation and settings, permissions, workflows, users and groups.
 * Every refusal happens in plan(), which runs with a read-only client for dryRun and before every real run.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";
import { writeTool } from "../types";
import {
  accountIdArg,
  assertCurrentPage,
  call,
  get,
  getPage,
  idArg,
  issueKeyArg,
  issuePath,
  labelsArg,
  pagePath,
  projectKeyArg,
  resolveSpace,
  shapeTransition,
  siteHost,
  textToAdf,
  textToStorage,
} from "./api";

type Obj = Record<string, unknown>;

const summaryArg = z.string().min(1).max(255).refine((s) => !/[\r\n]/.test(s), "the summary is one line");
const textArg = z.string().max(32_000);
const titleArg = z.string().min(1).max(255).refine((s) => !/[\r\n]/.test(s), "the title is one line");
const bodyArg = z.string().max(200_000);

const markdownNote = "Plain text; blank lines separate paragraphs, '# ' headings, '- ' or '1. ' lists, ``` code blocks, **bold** and `code` are kept.";

// --- Jira helpers -----------------------------------------------------------------------------------------------

async function issueSummary(api: ServiceApi, key: string): Promise<{ key: string; summary: string }> {
  const i = await get(api, issuePath(key), { fields: "summary" });
  return { key: String(i.key ?? key.toUpperCase()), summary: String(((i.fields ?? {}) as Obj).summary ?? "") };
}

/** The accountId must be assignable to the issue (or in the project, for a new issue). */
async function assertAssignable(api: ServiceApi, accountId: string, where: { issueKey?: string; project?: string }): Promise<string> {
  const users = await get<Obj[]>(api, "/rest/api/3/user/assignable/search", { accountId, ...(where.issueKey ? { issueKey: where.issueKey.toUpperCase() } : { project: where.project?.toUpperCase() }), maxResults: 5 });
  const u = (Array.isArray(users) ? users : []).find((x) => x.accountId === accountId);
  if (!u) throw new Error(`accountId ${accountId} cannot be assigned ${where.issueKey ? `to ${where.issueKey.toUpperCase()}` : `in project ${where.project?.toUpperCase()}`} (unknown user or no Assignable user permission). Find people with atlassian_jira_users.`);
  return String(u.displayName ?? accountId);
}

function allowedName(field: Obj | undefined, wanted: string): Obj | undefined {
  const vals = Array.isArray(field?.allowedValues) ? (field!.allowedValues as Obj[]) : [];
  return vals.find((v) => String(v.name ?? "").toLowerCase() === wanted.toLowerCase() || String(v.id) === wanted);
}

interface CreatePlan {
  project: string;
  typeId: string;
  typeName: string;
  priorityId?: string;
  assigneeName?: string;
}

/** Fields Crossdrive sets on create; any other required field without a default makes create fail, so refuse early. */
const CREATE_FIELDS = new Set(["project", "issuetype", "summary", "description", "labels", "assignee", "priority", "parent", "reporter"]);

async function planCreate(api: ServiceApi, a: { project: string; type: string; description?: string; labels?: string[]; assignee?: string; priority?: string; parent?: string }): Promise<CreatePlan> {
  const project = a.project.toUpperCase();
  const types = await get<{ issueTypes?: Obj[]; values?: Obj[]; createMetaIssueType?: Obj[] }>(api, `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes`, { maxResults: 200 });
  const list = types.issueTypes ?? types.values ?? types.createMetaIssueType ?? [];
  const t = list.find((x) => String(x.id) === a.type || String(x.name ?? "").toLowerCase() === a.type.toLowerCase());
  if (!t) throw new Error(`Issue type "${a.type}" is not available in project ${project}. Available: ${list.map((x) => String(x.name)).join(", ") || "none (no Create issues permission?)"}.`);
  if (t.subtask === true && !a.parent) throw new Error(`"${String(t.name)}" is a sub-task type; give parent (the parent issue key).`);
  const meta = await get<{ fields?: Obj[]; results?: Obj[] }>(api, `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes/${encodeURIComponent(String(t.id))}`, { maxResults: 200 });
  const fields = new Map((meta.fields ?? meta.results ?? []).map((f) => [String(f.fieldId ?? f.key), f]));
  const missing = [...fields.values()].filter((f) => f.required === true && f.hasDefaultValue !== true && !CREATE_FIELDS.has(String(f.fieldId ?? f.key))).map((f) => String(f.name ?? f.fieldId));
  if (missing.length) throw new Error(`Project ${project} requires fields Crossdrive cannot set for "${String(t.name)}": ${missing.join(", ")}. Create it in Jira instead.`);
  for (const [k, v] of [["description", a.description], ["labels", a.labels], ["assignee", a.assignee], ["priority", a.priority], ["parent", a.parent]] as const) {
    if (v !== undefined && !fields.has(k)) throw new Error(`${k} is not on the create screen of "${String(t.name)}" in ${project}; leave it out.`);
  }
  let priorityId: string | undefined;
  if (a.priority) {
    const p = allowedName(fields.get("priority"), a.priority);
    if (!p) throw new Error(`Priority "${a.priority}" is not allowed in ${project}. Allowed: ${((fields.get("priority")?.allowedValues as Obj[] | undefined) ?? []).map((x) => String(x.name)).join(", ")}.`);
    priorityId = String(p.id);
  }
  const assigneeName = a.assignee ? await assertAssignable(api, a.assignee, { project }) : undefined;
  if (a.parent) await issueSummary(api, a.parent);
  return { project, typeId: String(t.id), typeName: String(t.name), ...(priorityId ? { priorityId } : {}), ...(assigneeName ? { assigneeName } : {}) };
}

// --- Jira tools -------------------------------------------------------------------------------------------------

export const jiraIssueCreate = writeTool({
  name: "atlassian_jira_issue_create",
  title: "Create a Jira issue",
  description: `Create an issue in a project: type (name or id), summary, optional description, labels, assignee (accountId), priority (name), parent (for sub-tasks). The project and type are checked against the create screen first. Description: ${markdownNote}`,
  input: {
    project: projectKeyArg,
    type: z.string().min(1).max(100).describe("Issue type name or id, e.g. Task, Bug, Story"),
    summary: summaryArg,
    description: textArg.optional(),
    labels: labelsArg.optional(),
    assignee: accountIdArg.optional().describe("accountId from atlassian_jira_users"),
    priority: z.string().min(1).max(100).optional().describe("Priority name, e.g. High"),
    parent: issueKeyArg.optional().describe("Parent issue key (sub-tasks, or a parent epic where the project allows it)"),
  },
  async plan({ api }, a) {
    const p = await planCreate(api, a);
    return {
      summary: `Create ${p.typeName} "${a.summary}" in ${p.project}${a.parent ? ` under ${a.parent.toUpperCase()}` : ""}${p.assigneeName ? `, assigned to ${p.assigneeName}` : ""}${a.priority ? `, priority ${a.priority}` : ""}${a.labels?.length ? `, labels ${a.labels.join(", ")}` : ""}.`,
      details: { issueTypeId: p.typeId },
    };
  },
  async run({ api, config }, a) {
    const p = await planCreate(api.readOnlyView(), a);
    const fields: Obj = { project: { key: p.project }, issuetype: { id: p.typeId }, summary: a.summary };
    if (a.description !== undefined) fields.description = textToAdf(a.description);
    if (a.labels) fields.labels = a.labels;
    if (a.assignee) fields.assignee = { accountId: a.assignee };
    if (p.priorityId) fields.priority = { id: p.priorityId };
    if (a.parent) fields.parent = { key: a.parent.toUpperCase() };
    const { data } = await call(api, "POST", "/rest/api/3/issue", { json: { fields } });
    return { key: String(data.key), id: data.id, url: `https://${siteHost(config)}/browse/${String(data.key)}` };
  },
  audit: (a, r) => ({ target: r.key, summary: `created issue "${a.summary}" in ${a.project.toUpperCase()}` }),
});

export const jiraIssueUpdate = writeTool({
  name: "atlassian_jira_issue_update",
  title: "Update a Jira issue",
  description:
    `Change an issue's summary, description (replaces it; Jira keeps the history), labels (labels replaces the set; addLabels/removeLabels edit it), assignee (accountId, or null to unassign) or priority (name). Fields not on the edit screen are refused. Description: ${markdownNote}`,
  input: {
    key: issueKeyArg,
    summary: summaryArg.optional(),
    description: textArg.optional(),
    labels: labelsArg.optional().describe("The complete new label set"),
    addLabels: labelsArg.optional(),
    removeLabels: labelsArg.optional(),
    assignee: accountIdArg.nullable().optional().describe("accountId from atlassian_jira_users; null unassigns"),
    priority: z.string().min(1).max(100).optional(),
  },
  destructive: true,
  idempotent: true,
  async plan({ api }, a) {
    const changes = (["summary", "description", "labels", "addLabels", "removeLabels", "assignee", "priority"] as const).filter((k) => a[k] !== undefined);
    if (!changes.length) throw new Error("Nothing to change: give summary, description, labels, addLabels, removeLabels, assignee or priority.");
    if (a.labels && (a.addLabels || a.removeLabels)) throw new Error("Give either labels (the whole set) or addLabels/removeLabels, not both.");
    const i = await issueSummary(api, a.key);
    const meta = await get<{ fields?: Record<string, Obj> }>(api, `${issuePath(a.key)}/editmeta`);
    const editable = meta.fields ?? {};
    for (const k of ["summary", "description", "priority"] as const) if (a[k] !== undefined && !editable[k]) throw new Error(`${k} cannot be edited on ${i.key} (not on its edit screen, or no Edit issues permission).`);
    if ((a.labels || a.addLabels || a.removeLabels) && !editable.labels) throw new Error(`labels cannot be edited on ${i.key} (not on its edit screen, or no Edit issues permission).`);
    if (a.priority && !allowedName(editable.priority, a.priority)) throw new Error(`Priority "${a.priority}" is not allowed on ${i.key}.`);
    let who = "";
    if (a.assignee) who = await assertAssignable(api, a.assignee, { issueKey: a.key });
    const parts = changes.map((k) => (k === "assignee" ? (a.assignee === null ? "unassign" : `assignee -> ${who}`) : k === "priority" ? `priority -> ${a.priority}` : k === "labels" ? `labels -> [${a.labels!.join(", ")}]` : k === "addLabels" ? `add labels ${a.addLabels!.join(", ")}` : k === "removeLabels" ? `remove labels ${a.removeLabels!.join(", ")}` : k));
    return `Update ${i.key} ("${i.summary}"): ${parts.join(", ")}.`;
  },
  async run({ api, config }, a) {
    const ro = api.readOnlyView();
    const fields: Obj = {};
    const update: Obj = {};
    if (a.summary !== undefined) fields.summary = a.summary;
    if (a.description !== undefined) fields.description = textToAdf(a.description);
    if (a.labels) fields.labels = a.labels;
    if (a.addLabels || a.removeLabels) update.labels = [...(a.addLabels ?? []).map((l) => ({ add: l })), ...(a.removeLabels ?? []).map((l) => ({ remove: l }))];
    if (a.priority) {
      const meta = await get<{ fields?: Record<string, Obj> }>(ro, `${issuePath(a.key)}/editmeta`);
      fields.priority = { id: String(allowedName(meta.fields?.priority, a.priority)?.id ?? "") };
    }
    if (Object.keys(fields).length || Object.keys(update).length) await call(api, "PUT", issuePath(a.key), { json: { ...(Object.keys(fields).length ? { fields } : {}), ...(Object.keys(update).length ? { update } : {}) } });
    if (a.assignee !== undefined) await call(api, "PUT", `${issuePath(a.key)}/assignee`, { json: { accountId: a.assignee } });
    return { key: a.key.toUpperCase(), url: `https://${siteHost(config)}/browse/${a.key.toUpperCase()}` };
  },
  audit: (a, r) => ({ target: r.key, summary: `updated ${(["summary", "description", "labels", "addLabels", "removeLabels", "assignee", "priority"] as const).filter((k) => a[k] !== undefined).join(", ")}` }),
});

export const jiraComment = writeTool({
  name: "atlassian_jira_comment",
  title: "Comment on a Jira issue",
  description: `Add a comment to an issue (visible to everyone who can see the issue). ${markdownNote}`,
  input: { key: issueKeyArg, body: textArg.min(1) },
  async plan({ api }, a) {
    if (!a.body.trim()) throw new Error("The comment is empty.");
    const i = await issueSummary(api, a.key);
    return `Comment on ${i.key} ("${i.summary}"), ${a.body.length} characters.`;
  },
  async run({ api }, a) {
    const { data } = await call(api, "POST", `${issuePath(a.key)}/comment`, { json: { body: textToAdf(a.body) } });
    return { key: a.key.toUpperCase(), commentId: String(data.id) };
  },
  audit: (_a, r) => ({ target: r.key, summary: `commented (comment ${r.commentId})` }),
});

async function resolveTransition(api: ServiceApi, key: string, wanted: string): Promise<ReturnType<typeof shapeTransition>> {
  const r = await get<{ transitions?: Obj[] }>(api, `${issuePath(key)}/transitions`);
  const all = (r.transitions ?? []).map(shapeTransition);
  const w = wanted.trim().toLowerCase();
  const byId = all.find((t) => String(t.id) === wanted.trim());
  const byName = all.filter((t) => String(t.name).toLowerCase() === w);
  const byTarget = all.filter((t) => String(t.to ?? "").toLowerCase() === w);
  const hit = byId ?? (byName.length === 1 ? byName[0] : byName.length === 0 && byTarget.length === 1 ? byTarget[0] : undefined);
  if (!hit) {
    const avail = all.map((t) => `${String(t.name)} (id ${String(t.id)} -> ${String(t.to)})`).join(", ") || "none";
    throw new Error(`${byName.length > 1 || byTarget.length > 1 ? `"${wanted}" matches several transitions; give the id` : `No transition "${wanted}" is available on ${key.toUpperCase()} now`}. Available: ${avail}.`);
  }
  return hit;
}

export const jiraTransition = writeTool({
  name: "atlassian_jira_transition",
  title: "Move a Jira issue through its workflow",
  description:
    "Apply one of the issue's available transitions, by id or name (or by target status name when that is unique); see transitions in atlassian_jira_issue. Transitions that need extra screen fields may be refused by Jira. Reversible through the workflow's other transitions.",
  input: { key: issueKeyArg, transition: z.string().min(1).max(100).describe("Transition id or name, e.g. 31 or 'In Progress'") },
  async plan({ api }, a) {
    const i = await issueSummary(api, a.key);
    const t = await resolveTransition(api, a.key, a.transition);
    return { summary: `Transition ${i.key} ("${i.summary}") with "${String(t.name)}" to ${String(t.to)}.`, details: { transitionId: t.id, ...(t.hasScreen ? { note: "This transition has a screen; Jira may require fields Crossdrive does not set." } : {}) } };
  },
  async run({ api }, a) {
    const t = await resolveTransition(api.readOnlyView(), a.key, a.transition);
    await call(api, "POST", `${issuePath(a.key)}/transitions`, { json: { transition: { id: String(t.id) } } });
    return { key: a.key.toUpperCase(), transition: String(t.name), to: t.to };
  },
  audit: (_a, r) => ({ target: r.key, summary: `transition "${r.transition}" to ${String(r.to)}` }),
});

// --- Confluence tools -------------------------------------------------------------------------------------------

async function planPageCreate(api: ServiceApi, a: { space: string; parentId?: string; title: string }) {
  const space = await resolveSpace(api, a.space);
  let parentTitle: string | undefined;
  if (a.parentId) {
    const parent = await getPage(api, a.parentId);
    if (parent.spaceId !== space.id) throw new Error(`Parent page ${a.parentId} is not in space ${space.key}.`);
    assertCurrentPage(parent);
    parentTitle = parent.title;
  }
  const same = await get<{ results?: Obj[] }>(api, "/wiki/api/v2/pages", { "space-id": space.id, title: a.title, status: "current", limit: 1 });
  if (same.results?.length) throw new Error(`Space ${space.key} already has a page titled "${a.title}" (id ${String(same.results[0]!.id)}); Confluence titles are unique per space. Pick another title or update that page.`);
  return { space, parentTitle };
}

export const confluencePageCreate = writeTool({
  name: "atlassian_confluence_page_create",
  title: "Create a Confluence page",
  description: `Create a published page in a space (key or id), optionally under a parent page. Body: ${markdownNote} Everything is escaped: no HTML, macros or links are passed through.`,
  input: { space: z.string().regex(/^[A-Za-z0-9~_-]{1,255}$/).describe("Space key (e.g. ENG) or numeric id"), parentId: idArg.optional().describe("Parent page id; omit for the space's homepage"), title: titleArg, body: bodyArg },
  async plan({ api }, a) {
    const p = await planPageCreate(api, a);
    return `Create page "${a.title}" in space ${p.space.key} (${p.space.name})${p.parentTitle ? ` under "${p.parentTitle}"` : ""}, ${a.body.length} characters.`;
  },
  async run({ api, config }, a) {
    const p = await planPageCreate(api.readOnlyView(), a);
    const { data } = await call(api, "POST", "/wiki/api/v2/pages", { json: { spaceId: p.space.id, status: "current", title: a.title, ...(a.parentId ? { parentId: a.parentId } : {}), body: { representation: "storage", value: textToStorage(a.body) } } });
    const links = (data._links ?? {}) as Obj;
    return { pageId: String(data.id), title: String(data.title ?? a.title), version: Number(((data.version ?? {}) as Obj).number ?? 1), space: p.space.key, url: typeof links.webui === "string" ? `https://${siteHost(config)}/wiki${links.webui}` : null };
  },
  audit: (a, r) => ({ target: `page ${r.pageId}`, summary: `created page "${a.title}" in space ${r.space}` }),
});

export const confluencePageUpdate = writeTool({
  name: "atlassian_confluence_page_update",
  title: "Update a Confluence page",
  description:
    `Change a page's title and/or replace its whole body. version must be the page's current version number (from atlassian_confluence_page); if someone changed the page since, the update is refused. A new body replaces formatting, macros and images of the old one; Confluence keeps every version (Page history, Restore). Body: ${markdownNote}`,
  input: { pageId: idArg, version: z.number().int().min(1).describe("Current version number, as read"), title: titleArg.optional(), body: bodyArg.optional(), versionMessage: z.string().max(255).optional() },
  destructive: true,
  async plan({ api }, a) {
    if (a.title === undefined && a.body === undefined) throw new Error("Nothing to change: give title and/or body.");
    const p = await getPage(api, a.pageId);
    assertCurrentPage(p);
    if (p.version !== a.version) throw new Error(`Page ${p.id} ("${p.title}") is now at version ${p.version}, not ${a.version}: it changed since you read it. Read it again with atlassian_confluence_page.`);
    if (a.title !== undefined && a.title !== p.title) {
      const same = await get<{ results?: Obj[] }>(api, "/wiki/api/v2/pages", { "space-id": p.spaceId, title: a.title, status: "current", limit: 1 });
      if (same.results?.some((x) => String(x.id) !== p.id)) throw new Error(`The space already has a page titled "${a.title}".`);
    }
    const parts = [a.title !== undefined ? `title -> "${a.title}"` : "", a.body !== undefined ? `body replaced (${a.body.length} characters)` : ""].filter(Boolean);
    return `Update page ${p.id} ("${p.title}") from version ${p.version} to ${p.version + 1}: ${parts.join(", ")}.`;
  },
  async run({ api, config }, a) {
    const p = await getPage(api.readOnlyView(), a.pageId, a.body === undefined);
    assertCurrentPage(p);
    if (p.version !== a.version) throw new Error(`Page ${p.id} changed (now version ${p.version}); nothing was written.`);
    const value = a.body !== undefined ? textToStorage(a.body) : (p.storage ?? "");
    const { data } = await call(api, "PUT", pagePath(a.pageId), {
      json: { id: a.pageId, status: "current", title: a.title ?? p.title, body: { representation: "storage", value }, version: { number: p.version + 1, ...(a.versionMessage ? { message: a.versionMessage } : {}) } },
    });
    const links = (data._links ?? {}) as Obj;
    return { pageId: a.pageId, title: String(data.title ?? a.title ?? p.title), version: Number(((data.version ?? {}) as Obj).number ?? p.version + 1), url: typeof links.webui === "string" ? `https://${siteHost(config)}/wiki${links.webui}` : null };
  },
  audit: (a, r) => ({ target: `page ${r.pageId}`, summary: `updated ${[a.title !== undefined ? "title" : "", a.body !== undefined ? "body" : ""].filter(Boolean).join(" and ")} of "${r.title}" (now version ${r.version})` }),
});

export const confluenceComment = writeTool({
  name: "atlassian_confluence_comment",
  title: "Comment on a Confluence page",
  description: `Add a footer comment to a published page. ${markdownNote} Everything is escaped.`,
  input: { pageId: idArg, body: z.string().min(1).max(32_000) },
  async plan({ api }, a) {
    if (!a.body.trim()) throw new Error("The comment is empty.");
    const p = await getPage(api, a.pageId);
    assertCurrentPage(p);
    return `Comment on page ${p.id} ("${p.title}"), ${a.body.length} characters.`;
  },
  async run({ api }, a) {
    const { data } = await call(api, "POST", "/wiki/api/v2/footer-comments", { json: { pageId: a.pageId, body: { representation: "storage", value: textToStorage(a.body) } } });
    return { pageId: a.pageId, commentId: String(data.id) };
  },
  audit: (_a, r) => ({ target: `page ${r.pageId}`, summary: `commented (comment ${r.commentId})` }),
});

export const ATLASSIAN_WRITE_TOOLS = [jiraIssueCreate, jiraIssueUpdate, jiraComment, jiraTransition, confluencePageCreate, confluencePageUpdate, confluenceComment];
