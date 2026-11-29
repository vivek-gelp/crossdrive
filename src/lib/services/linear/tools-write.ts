/**
 * Write tools of the Linear service. Names (team, state, assignee, labels, project, cycle, parent) are resolved to ids
 * and checked in plan() with query operations only; run() resolves again and sends one mutation. Deliberately absent:
 * deleting, archiving or trashing anything, moving issues to a Canceled state, team/workspace settings, workflow and
 * label management, webhooks, integrations, attachments. Audit entries carry the identifier and title, never
 * descriptions or comment text.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";
import { writeTool } from "../types";
import { cycleArg, findCycle, findLabels, findProject, findState, findTeam, findUser, gql, issueBrief, issueRefArg, PRIORITIES, priorityArg, teamArg, type TeamCtx } from "./api";

type Obj = Record<string, unknown>;

const title = z.string().trim().min(1).max(255);
const markdown = z.string().max(100_000);
const dueDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "give the date as YYYY-MM-DD");
const who = z.string().trim().min(1).max(200);
const labelNames = z.array(z.string().trim().min(1).max(100)).max(20);

interface Resolved {
  input: Obj;
  parts: string[];
}

async function resolveCommon(
  api: ServiceApi,
  team: TeamCtx,
  a: { assignee?: string; priority?: z.infer<typeof priorityArg>; project?: string; cycle?: "current" | "next" | number | "none"; state?: string; dueDate?: string },
  out: Resolved,
): Promise<void> {
  if (a.state !== undefined) {
    const s = findState(team, a.state);
    out.input.stateId = s.id;
    out.parts.push(`state ${s.name}`);
  }
  if (a.assignee !== undefined) {
    if (a.assignee === "none") {
      out.input.assigneeId = null;
      out.parts.push("unassigned");
    } else {
      const u = await findUser(api, a.assignee);
      out.input.assigneeId = u.id;
      out.parts.push(`assignee ${u.name}`);
    }
  }
  if (a.priority !== undefined) {
    out.input.priority = PRIORITIES[a.priority];
    out.parts.push(`priority ${a.priority}`);
  }
  if (a.project !== undefined) {
    if (a.project === "none") {
      out.input.projectId = null;
      out.parts.push("no project");
    } else {
      const p = await findProject(api, a.project, team);
      if (p.statusType === "canceled" || p.statusType === "completed") throw new Error(`Project "${p.name}" is ${p.statusType}; pick an open project.`);
      out.input.projectId = p.id;
      out.parts.push(`project ${p.name}`);
    }
  }
  if (a.cycle !== undefined) {
    if (a.cycle === "none") {
      out.input.cycleId = null;
      out.parts.push("no cycle");
    } else {
      const c = await findCycle(api, team, a.cycle);
      out.input.cycleId = c.id;
      out.parts.push(`cycle ${c.number}`);
    }
  }
  if (a.dueDate !== undefined) {
    out.input.dueDate = a.dueDate === "none" ? null : a.dueDate;
    out.parts.push(a.dueDate === "none" ? "no due date" : `due ${a.dueDate}`);
  }
}

const createInput = {
  team: teamArg,
  title,
  description: markdown.optional().describe("Markdown"),
  state: z.string().trim().min(1).max(100).optional().describe("Workflow state name (default: the team's default state); Canceled states are refused"),
  assignee: who.optional().describe('"me", an e-mail, a name or a user id'),
  priority: priorityArg.optional(),
  labels: labelNames.optional().describe("Label names (team or workspace labels)"),
  project: z.string().trim().min(1).max(200).optional().describe("Project id or exact name; must include the team"),
  cycle: cycleArg.optional(),
  parent: issueRefArg.optional().describe("Parent issue (makes this a sub-issue)"),
  dueDate: dueDate.optional(),
};

type CreateArgs = z.infer<z.ZodObject<typeof createInput>>;

async function resolveCreate(api: ServiceApi, a: CreateArgs): Promise<Resolved & { team: TeamCtx }> {
  const team = await findTeam(api, a.team);
  const out: Resolved = { input: { teamId: team.id, title: a.title, ...(a.description !== undefined ? { description: a.description } : {}) }, parts: [] };
  await resolveCommon(api, team, a, out);
  if (a.labels?.length) {
    const ls = await findLabels(api, team, a.labels);
    out.input.labelIds = ls.map((l) => l.id);
    out.parts.push(`labels ${ls.map((l) => l.name).join(", ")}`);
  }
  if (a.parent) {
    const p = await issueBrief(api, a.parent);
    out.input.parentId = p.id;
    out.parts.push(`sub-issue of ${p.identifier}`);
  }
  return { ...out, team };
}

const ISSUE_CREATE = `mutation CrossdriveIssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id identifier title url state { name } } }
}`;

export const linearIssueCreate = writeTool({
  name: "linear_issue_create",
  title: "Create an issue",
  description: "Create an issue in a team with a title and optional markdown description, state, assignee, priority, labels, project, cycle, parent and due date. Names are resolved and checked first.",
  input: createInput,
  async plan({ api }, a) {
    const r = await resolveCreate(api, a);
    return { summary: `Create issue "${a.title}" in team ${r.team.key} (${r.team.name})${r.parts.length ? `: ${r.parts.join(", ")}` : ""}${a.description ? `, description ${a.description.length} characters` : ""}.` };
  },
  async run({ api }, a) {
    const r = await resolveCreate(api, a);
    const d = await gql<{ issueCreate: { success: boolean; issue: Obj | null } }>(api, ISSUE_CREATE, { input: r.input });
    if (!d.issueCreate.success || !d.issueCreate.issue) throw new Error("Linear did not confirm the new issue.");
    const i = d.issueCreate.issue;
    return { id: i.id as string, identifier: i.identifier as string, title: i.title as string, state: ((i.state ?? {}) as Obj).name ?? null, url: i.url };
  },
  audit: (a, r) => ({ target: r.identifier, summary: `created issue ${r.identifier} "${r.title}" in team ${a.team}` }),
});

const updateInput = {
  issue: issueRefArg,
  title: title.optional(),
  description: markdown.optional().describe("Replaces the whole description (markdown; Linear keeps the history)"),
  state: z.string().trim().min(1).max(100).optional().describe("Workflow state name of the issue's team; Canceled states are refused"),
  assignee: who.optional().describe('"me", "none" (unassign), an e-mail, a name or a user id'),
  priority: priorityArg.optional(),
  addLabels: labelNames.optional(),
  removeLabels: labelNames.optional(),
  project: z.string().trim().min(1).max(200).optional().describe('Project id or exact name, or "none"'),
  cycle: z.union([cycleArg, z.literal("none")]).optional(),
  dueDate: z.union([dueDate, z.literal("none")]).optional(),
};

type UpdateArgs = z.infer<z.ZodObject<typeof updateInput>>;
const UPDATE_FIELDS = ["title", "description", "state", "assignee", "priority", "addLabels", "removeLabels", "project", "cycle", "dueDate"] as const;

async function resolveUpdate(api: ServiceApi, a: UpdateArgs): Promise<Resolved & { issue: { id: string; identifier: string; title: string } }> {
  const changes = UPDATE_FIELDS.filter((k) => a[k] !== undefined);
  if (!changes.length) throw new Error("Nothing to change: give title, description, state, assignee, priority, addLabels, removeLabels, project, cycle or dueDate.");
  const issue = await issueBrief(api, a.issue);
  const team = await findTeam(api, issue.team.id);
  const out: Resolved = { input: {}, parts: [] };
  if (a.title !== undefined) {
    out.input.title = a.title;
    out.parts.push(`title -> "${a.title}"`);
  }
  if (a.description !== undefined) {
    out.input.description = a.description;
    out.parts.push(`description (${a.description.length} characters)`);
  }
  if (a.state !== undefined) {
    const s = findState(team, a.state);
    if (s.name.toLowerCase() !== issue.state.name.toLowerCase()) {
      out.input.stateId = s.id;
      out.parts.push(`state ${issue.state.name} -> ${s.name}`);
    }
  }
  await resolveCommon(api, team, { assignee: a.assignee, priority: a.priority, project: a.project, cycle: a.cycle, dueDate: a.dueDate }, out);
  const has = new Set(issue.labels.nodes.map((l) => l.id));
  if (a.addLabels?.length) {
    const ls = await findLabels(api, team, a.addLabels);
    out.input.addedLabelIds = ls.map((l) => l.id);
    out.parts.push(`add labels ${ls.map((l) => l.name).join(", ")}`);
  }
  if (a.removeLabels?.length) {
    const ls = await findLabels(api, team, a.removeLabels);
    const missing = ls.filter((l) => !has.has(l.id));
    if (missing.length) throw new Error(`${issue.identifier} does not have label ${missing.map((l) => l.name).join(", ")}.`);
    out.input.removedLabelIds = ls.map((l) => l.id);
    out.parts.push(`remove labels ${ls.map((l) => l.name).join(", ")}`);
  }
  if (!Object.keys(out.input).length) throw new Error(`${issue.identifier} already has these values; nothing to change.`);
  return { ...out, issue };
}

const ISSUE_UPDATE = `mutation CrossdriveIssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { id identifier title url state { name } } }
}`;

export const linearIssueUpdate = writeTool({
  name: "linear_issue_update",
  title: "Update an issue",
  description:
    "Change an issue's title, description, state (by name), assignee, priority, labels (add/remove), project, cycle or due date. Moving to a Canceled state, archiving and deleting are not offered.",
  input: updateInput,
  destructive: true,
  idempotent: true,
  async plan({ api }, a) {
    const r = await resolveUpdate(api, a);
    return `Update ${r.issue.identifier} ("${r.issue.title}"): ${r.parts.join(", ")}.`;
  },
  async run({ api }, a) {
    const r = await resolveUpdate(api, a);
    const d = await gql<{ issueUpdate: { success: boolean; issue: Obj | null } }>(api, ISSUE_UPDATE, { id: r.issue.id, input: r.input });
    if (!d.issueUpdate.success || !d.issueUpdate.issue) throw new Error(`Linear did not confirm the update of ${r.issue.identifier}.`);
    const i = d.issueUpdate.issue;
    return { id: i.id as string, identifier: i.identifier as string, title: i.title as string, state: ((i.state ?? {}) as Obj).name ?? null, url: i.url, changed: Object.keys(r.input) };
  },
  audit: (a, r) => ({ target: r.identifier, summary: `updated ${r.identifier} "${r.title}": ${UPDATE_FIELDS.filter((k) => a[k] !== undefined).join(", ")}` }),
});

const COMMENT_CREATE = `mutation CrossdriveCommentCreate($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id url } }
}`;

export const linearComment = writeTool({
  name: "linear_comment",
  title: "Comment on an issue",
  description: "Add a markdown comment to an issue.",
  input: { issue: issueRefArg, body: markdown.min(1) },
  async plan({ api }, a) {
    const i = await issueBrief(api, a.issue);
    return `Comment on ${i.identifier} ("${i.title}"), ${a.body.length} characters.`;
  },
  async run({ api }, a) {
    const i = await issueBrief(api, a.issue);
    const d = await gql<{ commentCreate: { success: boolean; comment: Obj | null } }>(api, COMMENT_CREATE, { input: { issueId: i.id, body: a.body } });
    if (!d.commentCreate.success || !d.commentCreate.comment) throw new Error(`Linear did not confirm the comment on ${i.identifier}.`);
    return { identifier: i.identifier, title: i.title, commentId: d.commentCreate.comment.id as string, url: d.commentCreate.comment.url };
  },
  audit: (_a, r) => ({ target: r.identifier, summary: `commented on ${r.identifier} "${r.title}" (comment ${r.commentId})` }),
});

const PROJECT_UPDATE_CREATE = `mutation CrossdriveProjectUpdateCreate($input: ProjectUpdateCreateInput!) {
  projectUpdateCreate(input: $input) { success projectUpdate { id url health } }
}`;

const HEALTH = { on_track: "onTrack", at_risk: "atRisk", off_track: "offTrack" } as const;

export const linearProjectUpdateCreate = writeTool({
  name: "linear_project_update_create",
  title: "Post a project update",
  description: "Post a status update (markdown) on a project, optionally with health on_track, at_risk or off_track.",
  input: {
    project: z.string().trim().min(1).max(200).describe("Project id or exact name"),
    body: markdown.min(1),
    health: z.enum(["on_track", "at_risk", "off_track"]).optional(),
  },
  async plan({ api }, a) {
    const p = await findProject(api, a.project);
    return `Post an update on project "${p.name}"${a.health ? ` with health ${a.health}` : ""}, ${a.body.length} characters.`;
  },
  async run({ api }, a) {
    const p = await findProject(api, a.project);
    const d = await gql<{ projectUpdateCreate: { success: boolean; projectUpdate: Obj | null } }>(api, PROJECT_UPDATE_CREATE, {
      input: { projectId: p.id, body: a.body, ...(a.health ? { health: HEALTH[a.health] } : {}) },
    });
    if (!d.projectUpdateCreate.success || !d.projectUpdateCreate.projectUpdate) throw new Error(`Linear did not confirm the update on "${p.name}".`);
    return { project: p.name, projectId: p.id, updateId: d.projectUpdateCreate.projectUpdate.id as string, url: d.projectUpdateCreate.projectUpdate.url };
  },
  audit: (a, r) => ({ target: `project ${r.project}`, summary: `posted project update ${r.updateId} on "${r.project}"${a.health ? ` (health ${a.health})` : ""}` }),
});

export const LINEAR_WRITE_TOOLS = [linearIssueCreate, linearIssueUpdate, linearComment, linearProjectUpdateCreate];
