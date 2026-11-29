/**
 * Linear GraphQL helpers for the linear_* tools: the one `gql()` call every tool uses, error mapping, argument
 * schemas, filter building and result shaping. Docs: https://linear.app/developers/graphql (endpoint
 * https://api.linear.app/graphql, personal API key sent bare in Authorization, Relay pagination with first/after and
 * pageInfo, errors in an `errors` array with extensions.code, RATELIMITED on 429 with Retry-After).
 *
 * Every document is a named operation with variables; assistant-supplied values only ever travel in `variables`.
 */
import { z } from "zod";
import type { ServiceApi } from "../http";

export const LINEAR_API = "https://api.linear.app";
export const GRAPHQL_PATH = "/graphql";
/** Longest description or comment text returned in one piece. */
export const MAX_TEXT = 20_000;
export const MAX_COMMENT_TEXT = 4_000;

type Obj = Record<string, unknown>;

export class LinearError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "LinearError";
  }
}

interface GqlError {
  message?: string;
  extensions?: { code?: string; userPresentableMessage?: string; type?: string };
}

function errorText(errs: GqlError[]): string {
  return [...new Set(errs.map((e) => e.extensions?.userPresentableMessage ?? e.message).filter((m): m is string => typeof m === "string" && m.length > 0))].join("; ").slice(0, 300);
}

const NOT_FOUND_RE = /not found|could not find|does not exist/i;

/** Turn an HTTP status and GraphQL errors into one plain message. Never includes the credential. */
export function linearError(status: number, errs: GqlError[], retryAfter: string | null, fallback: string): LinearError {
  const codes = errs.map((e) => e.extensions?.code).filter((c): c is string => typeof c === "string");
  const msg = errorText(errs) || fallback;
  const code = codes[0];
  const tag = `HTTP ${status}${code ? `, ${code}` : ""}`;
  if (status === 401 || codes.includes("AUTHENTICATION_ERROR")) {
    return new LinearError(`Linear rejected the API key (${tag}${msg ? `: ${msg}` : ""}). Key rejected: replace it on /connect.`, status, "AUTHENTICATION_ERROR");
  }
  if (status === 429 || codes.includes("RATELIMITED")) {
    return new LinearError(`Linear rate limit reached (${tag}${msg ? `: ${msg}` : ""}); try again${retryAfter ? ` in ${retryAfter} s` : " later"}. Smaller limits use less of the hourly quota.`, status, "RATELIMITED");
  }
  if (status === 403 || codes.includes("FORBIDDEN")) {
    return new LinearError(
      `Linear refused this request (${tag}${msg ? `: ${msg}` : ""}). The API key is missing a permission or team access: reading needs Read; creating issues needs Create issues (or Write); comments need Create comments (or Write); updates and project updates need Write; and the key must include the issue's team.`,
      status,
      code ?? "FORBIDDEN",
    );
  }
  if (status === 404 || codes.includes("ENTITY_NOT_FOUND") || (codes.length === 0 || codes.includes("INVALID_INPUT") || codes.includes("INPUT_ERROR")) && NOT_FOUND_RE.test(msg)) {
    return new LinearError(`Linear: not found (${tag}${msg ? `: ${msg}` : ""}).`, status === 200 ? 404 : status, "NOT_FOUND");
  }
  return new LinearError(`Linear refused the request (${tag}${msg ? `: ${msg}` : ""}).`, status, code);
}

export const isNotFound = (e: unknown) => e instanceof LinearError && e.code === "NOT_FOUND";

/** POST one named GraphQL operation. Throws LinearError on any `errors` entry or non-2xx status. */
export async function gql<T = Obj>(api: ServiceApi, query: string, variables: Obj = {}): Promise<T> {
  const res = await api.fetch(GRAPHQL_PATH, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ query, variables }) });
  const text = await res.text().catch(() => "");
  let j: { data?: unknown; errors?: GqlError[] } | undefined;
  try {
    j = JSON.parse(text) as typeof j;
  } catch {
    j = undefined;
  }
  const errs = Array.isArray(j?.errors) ? j.errors : [];
  if (errs.length || !res.ok) throw linearError(res.status, errs, res.headers.get("retry-after"), res.ok ? "" : text.replace(/\s+/g, " ").trim().slice(0, 200));
  if (!j || j.data === undefined || j.data === null) throw new LinearError("Linear returned no data.", res.status);
  return j.data as T;
}

// ---------- arguments ----------

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]{0,9}-[0-9]{1,9}$/;

export const issueRefArg = z
  .string()
  .trim()
  .refine((s) => IDENTIFIER_RE.test(s) || UUID_RE.test(s), "give an issue identifier like ENG-123 or the issue's id")
  .describe("Issue identifier like ENG-123, or its id");
export const teamArg = z.string().trim().min(1).max(100).describe("Team key (ENG), name or id; see linear_teams");
export const limitArg = (def: number, max: number) => z.number().int().min(1).max(max).default(def).describe(`Items per page (max ${max})`);
export const cursorArg = z.string().min(1).max(500).optional().describe("The `next` cursor of the previous page");
/** ISO date/time or an ISO 8601 duration back from now (Linear's relative form, e.g. -P7D). */
export const sinceArg = z
  .string()
  .trim()
  .regex(/^(\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?|-P(\d+[YMWD])+(T(\d+[HMS])+)?)$/, "give a date (2026-11-01), a timestamp, or a duration like -P7D")
  .describe("Updated on or after: a date, a timestamp, or a duration back from now such as -P7D (last 7 days)");

export const PRIORITIES = { none: 0, urgent: 1, high: 2, medium: 3, low: 4 } as const;
export type PriorityName = keyof typeof PRIORITIES;
export const priorityArg = z.enum(["none", "urgent", "high", "medium", "low"]);
export const STATE_TYPES = ["triage", "backlog", "unstarted", "started", "completed", "canceled"] as const;
export const stateTypeArg = z.enum(STATE_TYPES);

/** Paging fields for a connection. */
export function page(pi: unknown) {
  const p = (pi ?? {}) as { hasNextPage?: boolean; endCursor?: string | null };
  return { hasMore: p.hasNextPage === true, ...(p.hasNextPage && p.endCursor ? { next: p.endCursor } : {}) };
}

export function nodes(conn: unknown): Obj[] {
  const n = (conn as { nodes?: unknown } | null | undefined)?.nodes;
  return Array.isArray(n) ? (n as Obj[]) : [];
}

export function cap(text: unknown, max: number): { text: string | null; truncated?: true } {
  if (typeof text !== "string") return { text: null };
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text };
}

// ---------- filters (always sent as variables) ----------

export function teamFilter(team: string): Obj {
  if (UUID_RE.test(team)) return { id: { eq: team } };
  return { or: [{ key: { eqIgnoreCase: team } }, { name: { eqIgnoreCase: team } }] };
}

export function userFilter(who: string): Obj {
  if (who === "me") return { isMe: { eq: true } };
  if (who === "none") return { null: true };
  if (UUID_RE.test(who)) return { id: { eq: who } };
  if (who.includes("@")) return { email: { eqIgnoreCase: who } };
  return { or: [{ name: { eqIgnoreCase: who } }, { displayName: { eqIgnoreCase: who } }] };
}

export function projectFilter(p: string): Obj {
  if (UUID_RE.test(p)) return { id: { eq: p } };
  return { or: [{ name: { eqIgnoreCase: p } }, { slugId: { eq: p } }] };
}

// ---------- shaping ----------

const name = (u: unknown) => (u && typeof u === "object" ? ((u as Obj).name as string | undefined) ?? null : null);

export const ISSUE_ROW = `fragment IssueRow on Issue {
  id identifier title priority priorityLabel url createdAt updatedAt dueDate
  state { name type } assignee { name email } team { key } project { name } cycle { number }
  labels(first: 10) { nodes { name } }
}`;

export function shapeIssueRow(i: Obj) {
  const st = (i.state ?? {}) as Obj;
  const as = i.assignee as Obj | null | undefined;
  return {
    id: i.id,
    identifier: i.identifier,
    title: i.title,
    state: st.name ?? null,
    stateType: st.type ?? null,
    priority: i.priorityLabel ?? i.priority ?? null,
    assignee: as ? { name: as.name ?? null, email: as.email ?? null } : null,
    team: ((i.team ?? {}) as Obj).key ?? null,
    project: name(i.project),
    cycle: ((i.cycle ?? null) as Obj | null)?.number ?? null,
    labels: nodes(i.labels).map((l) => l.name),
    dueDate: i.dueDate ?? null,
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    url: i.url,
  };
}

export function shapeCycle(c: Obj) {
  return {
    id: c.id,
    number: c.number,
    name: c.name ?? null,
    startsAt: c.startsAt,
    endsAt: c.endsAt,
    current: c.isActive === true,
    next: c.isNext === true,
    upcoming: c.isFuture === true,
    progress: typeof c.progress === "number" ? Math.round(c.progress * 100) / 100 : null,
    team: ((c.team ?? null) as Obj | null)?.key ?? null,
  };
}

export function shapeProjectRow(p: Obj) {
  const st = (p.status ?? {}) as Obj;
  return {
    id: p.id,
    name: p.name,
    status: st.name ?? null,
    statusType: st.type ?? null,
    health: p.health ?? null,
    progress: typeof p.progress === "number" ? Math.round(p.progress * 100) / 100 : null,
    lead: name(p.lead),
    teams: nodes(p.teams).map((t) => t.key),
    startDate: p.startDate ?? null,
    targetDate: p.targetDate ?? null,
    updatedAt: p.updatedAt,
    url: p.url,
  };
}

// ---------- name resolution for write tools (queries only) ----------

export interface TeamCtx {
  id: string;
  key: string;
  name: string;
  cyclesEnabled: boolean;
  states: { id: string; name: string; type: string }[];
}

const FIND_TEAM = `query CrossdriveFindTeam($filter: TeamFilter) {
  teams(first: 3, filter: $filter) { nodes { id key name cyclesEnabled states(first: 50) { nodes { id name type } } } }
}`;

export async function findTeam(api: ServiceApi, team: string): Promise<TeamCtx> {
  const d = await gql<{ teams: unknown }>(api, FIND_TEAM, { filter: teamFilter(team) });
  const found = nodes(d.teams);
  if (!found.length) throw new Error(`No Linear team "${team}" that this key can see; linear_teams lists them.`);
  const exact = found.length > 1 ? found.filter((t) => String(t.key).toLowerCase() === team.toLowerCase()) : found;
  if (exact.length !== 1) throw new Error(`"${team}" matches several teams (${found.map((t) => t.key).join(", ")}); give the team key.`);
  const t = exact[0]!;
  return { id: t.id as string, key: t.key as string, name: t.name as string, cyclesEnabled: t.cyclesEnabled === true, states: nodes(t.states) as unknown as TeamCtx["states"] };
}

export function findState(team: TeamCtx, state: string): { id: string; name: string; type: string } {
  const s = team.states.find((x) => x.name.toLowerCase() === state.toLowerCase());
  if (!s) throw new Error(`Team ${team.key} has no workflow state "${state}"; its states are ${team.states.map((x) => x.name).join(", ")}.`);
  if (s.type === "canceled") throw new Error(`"${s.name}" is a canceled state; moving issues to Canceled is not included in this release. Nothing was changed.`);
  return s;
}

const FIND_USERS = `query CrossdriveFindUser($filter: UserFilter) {
  users(first: 3, filter: $filter) { nodes { id name displayName email active } }
}`;

export async function findUser(api: ServiceApi, who: string): Promise<{ id: string; name: string }> {
  if (who === "me") {
    const d = await gql<{ viewer: Obj }>(api, `query CrossdriveViewer { viewer { id name } }`);
    return { id: d.viewer.id as string, name: d.viewer.name as string };
  }
  const found = nodes((await gql<{ users: unknown }>(api, FIND_USERS, { filter: userFilter(who) })).users);
  if (!found.length) throw new Error(`No Linear user "${who}" in this workspace; linear_users lists them.`);
  if (found.length > 1) throw new Error(`"${who}" matches several users (${found.map((u) => u.email).join(", ")}); give the e-mail.`);
  const u = found[0]!;
  if (u.active === false) throw new Error(`${String(u.name)} is deactivated in Linear and cannot be assigned.`);
  return { id: u.id as string, name: u.name as string };
}

const FIND_LABELS = `query CrossdriveFindLabels($filter: IssueLabelFilter) {
  issueLabels(first: 50, filter: $filter) { nodes { id name isGroup team { id } } }
}`;

/** Labels by name usable on an issue of `team` (team labels and workspace labels). */
export async function findLabels(api: ServiceApi, team: TeamCtx, names: string[]): Promise<{ id: string; name: string }[]> {
  if (!names.length) return [];
  const filter = { and: [{ or: names.map((n) => ({ name: { eqIgnoreCase: n } })) }, { or: [{ team: { id: { eq: team.id } } }, { team: { null: true } }] }] };
  const found = nodes((await gql<{ issueLabels: unknown }>(api, FIND_LABELS, { filter })).issueLabels);
  return names.map((n) => {
    const hits = found.filter((l) => String(l.name).toLowerCase() === n.toLowerCase());
    const pick = hits.find((l) => ((l.team ?? null) as Obj | null)?.id === team.id) ?? hits[0];
    if (!pick) throw new Error(`Team ${team.key} has no label "${n}" (team or workspace label); linear_teams lists them. Creating labels is not included.`);
    if (pick.isGroup) throw new Error(`"${String(pick.name)}" is a label group; pick one of the labels inside it.`);
    return { id: pick.id as string, name: pick.name as string };
  });
}

const FIND_PROJECTS = `query CrossdriveFindProject($filter: ProjectFilter) {
  projects(first: 3, filter: $filter) { nodes { id name url status { type } teams(first: 20) { nodes { id key } } } }
}`;

export async function findProject(api: ServiceApi, p: string, team?: TeamCtx): Promise<{ id: string; name: string; url: string; statusType: string }> {
  const found = nodes((await gql<{ projects: unknown }>(api, FIND_PROJECTS, { filter: projectFilter(p) })).projects);
  if (!found.length) throw new Error(`No Linear project "${p}"; linear_projects lists them.`);
  if (found.length > 1) throw new Error(`"${p}" matches several projects; give the project id from linear_projects.`);
  const pr = found[0]!;
  if (team && !nodes(pr.teams).some((t) => t.id === team.id)) throw new Error(`Project "${String(pr.name)}" is not shared with team ${team.key}; add the team to the project in Linear first.`);
  return { id: pr.id as string, name: pr.name as string, url: pr.url as string, statusType: String(((pr.status ?? {}) as Obj).type ?? "") };
}

const FIND_CYCLES = `query CrossdriveFindCycle($filter: CycleFilter) {
  cycles(first: 5, filter: $filter) { nodes { id number name isActive isNext isFuture isPast endsAt } }
}`;

export const cycleArg = z
  .union([z.enum(["current", "next"]), z.number().int().min(1).max(100_000)])
  .describe('"current", "next" or the cycle number');

export async function findCycle(api: ServiceApi, team: TeamCtx, cycle: "current" | "next" | number): Promise<{ id: string; number: number }> {
  if (!team.cyclesEnabled) throw new Error(`Team ${team.key} does not use cycles.`);
  const which = cycle === "current" ? { isActive: { eq: true } } : cycle === "next" ? { isNext: { eq: true } } : { number: { eq: cycle } };
  const found = nodes((await gql<{ cycles: unknown }>(api, FIND_CYCLES, { filter: { and: [{ team: { id: { eq: team.id } } }, which] } })).cycles);
  const c = found[0];
  if (!c) throw new Error(`Team ${team.key} has no ${typeof cycle === "number" ? `cycle ${cycle}` : `${cycle} cycle`}; linear_cycles lists them.`);
  if (c.isPast) throw new Error(`Cycle ${String(c.number)} of team ${team.key} has ended; pick the current or an upcoming cycle.`);
  return { id: c.id as string, number: c.number as number };
}

const ISSUE_BRIEF = `query CrossdriveIssueBrief($id: String!) {
  issue(id: $id) { id identifier title archivedAt trashed state { name type } team { id key } labels(first: 50) { nodes { id name } } }
}`;

export interface IssueBrief {
  id: string;
  identifier: string;
  title: string;
  archivedAt?: string | null;
  trashed?: boolean | null;
  state: { name: string; type: string };
  team: { id: string; key: string };
  labels: { nodes: { id: string; name: string }[] };
}

export async function issueBrief(api: ServiceApi, ref: string): Promise<IssueBrief> {
  let d: { issue: IssueBrief | null };
  try {
    d = await gql<{ issue: IssueBrief | null }>(api, ISSUE_BRIEF, { id: ref });
  } catch (e) {
    if (isNotFound(e)) throw new Error(`No Linear issue ${ref} that this key can see.`);
    throw e;
  }
  if (!d.issue) throw new Error(`No Linear issue ${ref} that this key can see.`);
  if (d.issue.archivedAt || d.issue.trashed) throw new Error(`${d.issue.identifier} is archived or in the trash; restore it in Linear first.`);
  return d.issue;
}
