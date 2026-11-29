/** Read tools of the Linear service. Every one sends GraphQL query operations only (the read-only client checks). */
import { z } from "zod";
import { readTool } from "../types";
import {
  cap,
  cursorArg,
  gql,
  IDENTIFIER_RE,
  isNotFound,
  ISSUE_ROW,
  issueRefArg,
  limitArg,
  MAX_COMMENT_TEXT,
  MAX_TEXT,
  nodes,
  page,
  PRIORITIES,
  priorityArg,
  projectFilter,
  shapeCycle,
  shapeIssueRow,
  shapeProjectRow,
  sinceArg,
  stateTypeArg,
  teamArg,
  teamFilter,
  userFilter,
  UUID_RE,
} from "./api";

type Obj = Record<string, unknown>;

const TEAMS = `query CrossdriveTeams($first: Int!, $after: String) {
  teams(first: $first, after: $after) {
    nodes {
      id key name description cyclesEnabled timezone
      activeCycle { number name startsAt endsAt }
      states(first: 25) { nodes { id name type position } }
      labels(first: 50) { nodes { id name isGroup parent { name } } }
    }
    pageInfo { hasNextPage endCursor }
  }
  workspaceLabels: issueLabels(first: 100, filter: { team: { null: true } }) { nodes { id name isGroup parent { name } } }
}`;

const label = (l: Obj) => ({ id: l.id, name: l.name, ...(l.isGroup ? { group: true } : {}), ...(l.parent ? { inGroup: (l.parent as Obj).name } : {}) });

export const linearTeams = readTool({
  name: "linear_teams",
  title: "Teams, workflow states and labels",
  description: "Teams the API key can see, each with its key (ENG), workflow states (name and type), labels and active cycle, plus the workspace-wide labels.",
  input: { limit: limitArg(20, 50), cursor: cursorArg },
  async run({ api }, a) {
    const d = await gql<{ teams: Obj; workspaceLabels: unknown }>(api, TEAMS, { first: a.limit, after: a.cursor ?? null });
    return {
      teams: nodes(d.teams).map((t) => ({
        id: t.id,
        key: t.key,
        name: t.name,
        description: t.description ?? null,
        cyclesEnabled: t.cyclesEnabled,
        timezone: t.timezone ?? null,
        activeCycle: t.activeCycle ?? null,
        states: nodes(t.states)
          .sort((x, y) => Number(x.position) - Number(y.position))
          .map((s) => ({ id: s.id, name: s.name, type: s.type })),
        labels: nodes(t.labels).map(label),
      })),
      workspaceLabels: nodes(d.workspaceLabels).map(label),
      ...page(d.teams.pageInfo),
    };
  },
});

const PROJECT_ROW = `fragment ProjectRow on Project {
  id name url health progress startDate targetDate updatedAt
  status { name type } lead { name } teams(first: 5) { nodes { key } }
}`;

const PROJECTS = `query CrossdriveProjects($first: Int!, $after: String, $filter: ProjectFilter) {
  projects(first: $first, after: $after, filter: $filter, orderBy: updatedAt) { nodes { ...ProjectRow } pageInfo { hasNextPage endCursor } }
}
${PROJECT_ROW}`;

const PROJECT_STATUS = ["backlog", "planned", "started", "paused", "completed", "canceled"] as const;

export const linearProjects = readTool({
  name: "linear_projects",
  title: "List projects",
  description: "Projects, most recently updated first, with status, health, progress (0-1), lead, teams and dates. Filter by team, status type or a name fragment.",
  input: {
    team: teamArg.optional(),
    status: z.array(z.enum(PROJECT_STATUS)).max(6).optional().describe("Status types to include, e.g. [planned, started]"),
    query: z.string().trim().min(1).max(100).optional().describe("Part of the project name"),
    limit: limitArg(25, 100),
    cursor: cursorArg,
  },
  pagingHint: "Lower limit or follow next.",
  async run({ api }, a) {
    const and: Obj[] = [];
    if (a.team) and.push({ accessibleTeams: { some: teamFilter(a.team) } });
    if (a.status?.length) and.push({ status: { type: { in: a.status } } });
    if (a.query) and.push({ name: { containsIgnoreCase: a.query } });
    const d = await gql<{ projects: Obj }>(api, PROJECTS, { first: a.limit, after: a.cursor ?? null, filter: and.length ? { and } : null });
    return { projects: nodes(d.projects).map(shapeProjectRow), ...page(d.projects.pageInfo) };
  },
});

const PROJECT = `query CrossdriveProject($id: String!) {
  project(id: $id) {
    ...ProjectRow
    description content createdAt startedAt completedAt canceledAt
    members(first: 20) { nodes { name } }
    initiatives(first: 5) { nodes { id name } }
    projectMilestones(first: 20) { nodes { id name targetDate progress } }
    projectUpdates(first: 3) { nodes { id createdAt health body user { name } url } }
  }
}
${PROJECT_ROW}`;

export const linearProject = readTool({
  name: "linear_project",
  title: "One project",
  description: "One project by id, slug or exact name: description and content (markdown, capped), status, health, progress, lead, members, milestones, initiatives and the 3 latest project updates.",
  input: { project: z.string().trim().min(1).max(200).describe("Project id, slug id or exact name (see linear_projects)"), maxChars: z.number().int().min(200).max(MAX_TEXT).default(8000) },
  async run({ api }, a) {
    let id = a.project;
    if (!UUID_RE.test(id)) {
      const found = nodes((await gql<{ projects: unknown }>(api, `query CrossdriveProjectByName($filter: ProjectFilter) { projects(first: 3, filter: $filter) { nodes { id name } } }`, { filter: projectFilter(id) })).projects);
      if (!found.length) throw new Error(`No Linear project "${a.project}"; linear_projects lists them.`);
      if (found.length > 1) throw new Error(`"${a.project}" matches several projects (${found.map((p) => p.name).join(", ")}); give its id.`);
      id = found[0]!.id as string;
    }
    const p = (await gql<{ project: Obj }>(api, PROJECT, { id })).project;
    const content = cap(p.content, a.maxChars);
    return {
      ...shapeProjectRow(p),
      summary: p.description || null,
      content: content.text,
      ...(content.truncated ? { contentTruncated: true } : {}),
      createdAt: p.createdAt,
      startedAt: p.startedAt ?? null,
      completedAt: p.completedAt ?? null,
      canceledAt: p.canceledAt ?? null,
      members: nodes(p.members).map((m) => m.name),
      initiatives: nodes(p.initiatives).map((i) => ({ id: i.id, name: i.name })),
      milestones: nodes(p.projectMilestones).map((m) => ({ id: m.id, name: m.name, targetDate: m.targetDate ?? null, progress: m.progress ?? null })),
      latestUpdates: nodes(p.projectUpdates).map((u) => ({ id: u.id, createdAt: u.createdAt, health: u.health, author: ((u.user ?? null) as Obj | null)?.name ?? null, body: cap(u.body, 2000).text, url: u.url })),
    };
  },
});

const CYCLES = `query CrossdriveCycles($first: Int!, $filter: CycleFilter) {
  cycles(first: $first, filter: $filter) { nodes { id number name startsAt endsAt isActive isNext isFuture progress team { key } } pageInfo { hasNextPage endCursor } }
}`;

export const linearCycles = readTool({
  name: "linear_cycles",
  title: "Current and upcoming cycles",
  description: "Cycles (sprints) per team: by default the current and upcoming ones, or the recent past ones. progress is 0-1.",
  input: { team: teamArg.optional(), which: z.enum(["current_and_upcoming", "past"]).default("current_and_upcoming"), limit: limitArg(20, 50) },
  async run({ api }, a) {
    const when = a.which === "past" ? { isPast: { eq: true } } : { or: [{ isActive: { eq: true } }, { isFuture: { eq: true } }] };
    const filter = a.team ? { and: [{ team: teamFilter(a.team) }, when] } : when;
    const d = await gql<{ cycles: Obj }>(api, CYCLES, { first: a.limit, filter });
    const list = nodes(d.cycles).map(shapeCycle);
    list.sort((x, y) => (a.which === "past" ? String(y.startsAt).localeCompare(String(x.startsAt)) : String(x.startsAt).localeCompare(String(y.startsAt))));
    return { cycles: list, hasMore: page(d.cycles.pageInfo).hasMore };
  },
});

const ISSUES = `query CrossdriveIssues($first: Int!, $after: String, $filter: IssueFilter, $orderBy: PaginationOrderBy) {
  issues(first: $first, after: $after, filter: $filter, orderBy: $orderBy) { nodes { ...IssueRow } pageInfo { hasNextPage endCursor } }
}
${ISSUE_ROW}`;

const filterInput = {
  team: teamArg.optional(),
  assignee: z.string().trim().min(1).max(200).optional().describe('"me", "none" (unassigned), an e-mail, a name or a user id'),
  state: z.string().trim().min(1).max(100).optional().describe("Workflow state name, e.g. In Review"),
  stateType: z.array(stateTypeArg).max(6).optional().describe("State types to include, e.g. [unstarted, started]"),
  label: z.string().trim().min(1).max(100).optional().describe("Label name"),
  project: z.string().trim().min(1).max(200).optional().describe("Project id or exact name"),
  cycle: z.union([z.enum(["current", "next", "previous"]), z.number().int().min(1)]).optional().describe('"current", "next", "previous" or a cycle number (a number needs team)'),
  priority: z.array(priorityArg).max(5).optional(),
  text: z.string().trim().min(1).max(200).optional().describe("Words in the title or description (case-insensitive)"),
  updatedSince: sinceArg.optional(),
};

type FilterArgs = { [K in keyof typeof filterInput]?: z.infer<(typeof filterInput)[K]> };

export function issueFilter(a: FilterArgs): Obj | null {
  if (typeof a.cycle === "number" && !a.team) throw new Error("A cycle number needs team (cycle numbers are per team).");
  const and: Obj[] = [];
  if (a.team) and.push({ team: teamFilter(a.team) });
  if (a.assignee) and.push({ assignee: userFilter(a.assignee) });
  if (a.state) and.push({ state: { name: { eqIgnoreCase: a.state } } });
  if (a.stateType?.length) and.push({ state: { type: { in: a.stateType } } });
  if (a.label) and.push({ labels: { some: { name: { eqIgnoreCase: a.label } } } });
  if (a.project) and.push({ project: projectFilter(a.project) });
  if (a.cycle !== undefined) {
    const c = a.cycle;
    and.push({ cycle: c === "current" ? { isActive: { eq: true } } : c === "next" ? { isNext: { eq: true } } : c === "previous" ? { isPrevious: { eq: true } } : { number: { eq: c } } });
  }
  if (a.priority?.length) and.push({ priority: { in: a.priority.map((p) => PRIORITIES[p]) } });
  if (a.text) and.push({ or: [{ title: { containsIgnoreCase: a.text } }, { description: { containsIgnoreCase: a.text } }] });
  if (a.updatedSince) and.push({ updatedAt: { gte: a.updatedSince } });
  return and.length ? { and } : null;
}

export const linearIssues = readTool({
  name: "linear_issues",
  title: "Search and list issues",
  description:
    "Issues matching all given filters (team, assignee incl. me/none, state, state type, label, project, cycle, priority, text in title/description, updated since), most recently updated first by default; paged with next.",
  input: { ...filterInput, orderBy: z.enum(["updatedAt", "createdAt"]).default("updatedAt"), limit: limitArg(25, 100), cursor: cursorArg },
  pagingHint: "Lower limit, add filters or follow next.",
  async run({ api }, a) {
    const d = await gql<{ issues: Obj }>(api, ISSUES, { first: a.limit, after: a.cursor ?? null, filter: issueFilter(a), orderBy: a.orderBy });
    return { issues: nodes(d.issues).map(shapeIssueRow), ...page(d.issues.pageInfo) };
  },
});

const MY_ISSUES = `query CrossdriveMyIssues($first: Int!, $after: String, $filter: IssueFilter) {
  viewer { name assignedIssues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) { nodes { ...IssueRow } pageInfo { hasNextPage endCursor } } }
}
${ISSUE_ROW}`;

export const linearMyIssues = readTool({
  name: "linear_my_issues",
  title: "My assigned issues",
  description: "Issues assigned to the key's user, most recently updated first; open ones (not completed or canceled) unless includeDone.",
  input: { includeDone: z.boolean().default(false), team: teamArg.optional(), limit: limitArg(25, 100), cursor: cursorArg },
  async run({ api }, a) {
    const and: Obj[] = [];
    if (!a.includeDone) and.push({ state: { type: { nin: ["completed", "canceled"] } } });
    if (a.team) and.push({ team: teamFilter(a.team) });
    const d = await gql<{ viewer: Obj }>(api, MY_ISSUES, { first: a.limit, after: a.cursor ?? null, filter: and.length ? { and } : null });
    const conn = d.viewer.assignedIssues as Obj;
    return { user: d.viewer.name, issues: nodes(conn).map(shapeIssueRow), ...page(conn.pageInfo) };
  },
});

const ISSUE = `query CrossdriveIssue($id: String!, $comments: Int!) {
  issue(id: $id) {
    ...IssueRow
    description estimate startedAt completedAt canceledAt archivedAt branchName
    creator { name } team { key name } cycle { number name startsAt endsAt } project { id name }
    parent { identifier title state { name } }
    children(first: 50) { nodes { identifier title state { name type } } }
    relations(first: 25) { nodes { type relatedIssue { identifier title } } }
    inverseRelations(first: 25) { nodes { type issue { identifier title } } }
    comments(first: $comments, orderBy: createdAt) { nodes { id body createdAt editedAt user { name } parent { id } url } }
  }
}
${ISSUE_ROW}`;

const INVERSE: Record<string, string> = { blocks: "blocked by", duplicate: "duplicated by", related: "related", similar: "similar" };

export const linearIssue = readTool({
  name: "linear_issue",
  title: "One issue",
  description:
    "One issue by identifier (ENG-123) or id: description (markdown, capped), state, assignee, priority, labels, project, cycle, parent and sub-issues, relations, and the newest comments (newest first).",
  input: { issue: issueRefArg, comments: z.number().int().min(0).max(50).default(10).describe("How many of the newest comments"), maxChars: z.number().int().min(200).max(MAX_TEXT).default(MAX_TEXT) },
  async run({ api }, a) {
    let i: Obj | null;
    try {
      i = (await gql<{ issue: Obj | null }>(api, ISSUE, { id: IDENTIFIER_RE.test(a.issue) ? a.issue.toUpperCase() : a.issue, comments: a.comments })).issue;
    } catch (e) {
      if (isNotFound(e)) throw new Error(`No Linear issue ${a.issue} that this key can see.`);
      throw e;
    }
    if (!i) throw new Error(`No Linear issue ${a.issue} that this key can see.`);
    const desc = cap(i.description, a.maxChars);
    const parent = i.parent as Obj | null | undefined;
    return {
      ...shapeIssueRow(i),
      description: desc.text,
      ...(desc.truncated ? { descriptionTruncated: true } : {}),
      estimate: i.estimate ?? null,
      creator: ((i.creator ?? null) as Obj | null)?.name ?? null,
      teamName: ((i.team ?? {}) as Obj).name ?? null,
      cycle: i.cycle ?? null,
      project: i.project ?? null,
      startedAt: i.startedAt ?? null,
      completedAt: i.completedAt ?? null,
      canceledAt: i.canceledAt ?? null,
      archivedAt: i.archivedAt ?? null,
      branchName: i.branchName ?? null,
      parent: parent ? { identifier: parent.identifier, title: parent.title, state: ((parent.state ?? {}) as Obj).name ?? null } : null,
      children: nodes(i.children).map((c) => ({ identifier: c.identifier, title: c.title, state: ((c.state ?? {}) as Obj).name ?? null })),
      relations: [
        ...nodes(i.relations).map((r) => ({ type: r.type, issue: ((r.relatedIssue ?? {}) as Obj).identifier, title: ((r.relatedIssue ?? {}) as Obj).title })),
        ...nodes(i.inverseRelations).map((r) => ({ type: INVERSE[String(r.type)] ?? r.type, issue: ((r.issue ?? {}) as Obj).identifier, title: ((r.issue ?? {}) as Obj).title })),
      ],
      comments: nodes(i.comments).map((c) => {
        const b = cap(c.body, MAX_COMMENT_TEXT);
        return { id: c.id, author: ((c.user ?? null) as Obj | null)?.name ?? null, createdAt: c.createdAt, editedAt: c.editedAt ?? null, ...(c.parent ? { replyTo: (c.parent as Obj).id } : {}), body: b.text, ...(b.truncated ? { truncated: true } : {}), url: c.url };
      }),
    };
  },
});

const USERS = `query CrossdriveUsers($first: Int!, $after: String, $filter: UserFilter) {
  users(first: $first, after: $after, filter: $filter) { nodes { id name displayName email active admin guest isMe } pageInfo { hasNextPage endCursor } }
}`;

export const linearUsers = readTool({
  name: "linear_users",
  title: "Workspace users",
  description: "People in the workspace (active ones unless includeInactive), with name, display name and e-mail, to use as assignee.",
  input: { query: z.string().trim().min(1).max(100).optional().describe("Part of a name or e-mail"), includeInactive: z.boolean().default(false), limit: limitArg(50, 100), cursor: cursorArg },
  async run({ api }, a) {
    const and: Obj[] = [];
    if (!a.includeInactive) and.push({ active: { eq: true } });
    if (a.query) and.push({ or: [{ name: { containsIgnoreCase: a.query } }, { displayName: { containsIgnoreCase: a.query } }, { email: { containsIgnoreCase: a.query } }] });
    const d = await gql<{ users: Obj }>(api, USERS, { first: a.limit, after: a.cursor ?? null, filter: and.length ? { and } : null });
    return {
      users: nodes(d.users).map((u) => ({ id: u.id, name: u.name, displayName: u.displayName, email: u.email, active: u.active, admin: u.admin, guest: u.guest, ...(u.isMe ? { me: true } : {}) })),
      ...page(d.users.pageInfo),
    };
  },
});

const INITIATIVES = `query CrossdriveInitiatives($first: Int!, $after: String) {
  initiatives(first: $first, after: $after, orderBy: updatedAt) {
    nodes { id name status health targetDate updatedAt url owner { name } projects(first: 10) { nodes { name } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

export const linearInitiatives = readTool({
  name: "linear_initiatives",
  title: "Initiatives (roadmap)",
  description: "Initiatives, most recently updated first, with status, health, owner, target date and their projects.",
  input: { limit: limitArg(25, 50), cursor: cursorArg },
  async run({ api }, a) {
    const d = await gql<{ initiatives: Obj }>(api, INITIATIVES, { first: a.limit, after: a.cursor ?? null });
    return {
      initiatives: nodes(d.initiatives).map((i) => ({
        id: i.id,
        name: i.name,
        status: i.status,
        health: i.health ?? null,
        owner: ((i.owner ?? null) as Obj | null)?.name ?? null,
        targetDate: i.targetDate ?? null,
        projects: nodes(i.projects).map((p) => p.name),
        updatedAt: i.updatedAt,
        url: i.url,
      })),
      ...page(d.initiatives.pageInfo),
    };
  },
});

export const LINEAR_READ_TOOLS = [linearTeams, linearProjects, linearProject, linearCycles, linearIssues, linearIssue, linearMyIssues, linearUsers, linearInitiatives];
