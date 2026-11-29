/** Read tools of the Jira & Confluence service. Every one runs with a client that may only GET. */
import { z } from "zod";
import { readTool } from "../types";
import {
  adfToText,
  cursorArg,
  get,
  idArg,
  ISSUE_LIST_FIELDS,
  issueKeyArg,
  issuePath,
  nextCursor,
  pagePath,
  projectKeyArg,
  shapeComment,
  shapeIssueSummary,
  shapeLinks,
  shapeTransition,
  siteHost,
  storageToText,
  webUrl,
} from "./api";

type Obj = Record<string, unknown>;

const limit = (max: number, def: number) => z.number().int().min(1).max(max).default(def).describe(`Items per page (max ${max})`);

// --- Jira -------------------------------------------------------------------------------------------------------

export const jiraProjects = readTool({
  name: "atlassian_jira_projects",
  title: "Jira projects",
  description: "Jira projects the account can browse on this site, by key; query filters by name or key.",
  input: { query: z.string().min(1).max(200).optional().describe("Part of a project name or key"), limit: limit(100, 50), startAt: z.number().int().min(0).default(0) },
  pagingHint: "Use a smaller limit and follow nextStartAt.",
  async run({ api, config }, a) {
    const host = siteHost(config);
    const r = await get<{ values?: Obj[]; isLast?: boolean; total?: number }>(api, "/rest/api/3/project/search", { query: a.query, maxResults: a.limit, startAt: a.startAt, orderBy: "key" });
    const values = r.values ?? [];
    return {
      total: r.total ?? null,
      projects: values.map((p) => ({ key: p.key, id: p.id, name: p.name, type: p.projectTypeKey ?? null, style: p.style ?? null, url: `https://${host}/browse/${String(p.key)}` })),
      hasMore: r.isLast === false,
      ...(r.isLast === false ? { nextStartAt: a.startAt + values.length } : {}),
    };
  },
});

export const jiraSearch = readTool({
  name: "atlassian_jira_search",
  title: "Search Jira issues (JQL)",
  description:
    "Search issues with JQL, e.g. 'project = ABC AND statusCategory != Done ORDER BY updated DESC' or 'assignee = currentUser()'. Jira refuses unbounded queries: include a restriction such as a project. Returns trimmed fields; follow nextPageToken while hasMore.",
  input: { jql: z.string().min(1).max(4000), limit: limit(100, 25), nextPageToken: cursorArg.optional().describe("From the previous page") },
  pagingHint: "Use a smaller limit and follow nextPageToken.",
  async run({ api, config }, a) {
    const host = siteHost(config);
    const r = await get<{ issues?: Obj[]; nextPageToken?: string; isLast?: boolean }>(api, "/rest/api/3/search/jql", { jql: a.jql, maxResults: a.limit, fields: ISSUE_LIST_FIELDS, nextPageToken: a.nextPageToken });
    const more = r.isLast === false || (r.isLast === undefined && !!r.nextPageToken);
    return { jql: a.jql, issues: (r.issues ?? []).map((i) => shapeIssueSummary(i, host)), hasMore: more, ...(more && r.nextPageToken ? { nextPageToken: r.nextPageToken } : {}) };
  },
});

const ISSUE_FIELDS = `${ISSUE_LIST_FIELDS},description,issuelinks,subtasks,resolution,components,fixVersions`;

export const jiraIssue = readTool({
  name: "atlassian_jira_issue",
  title: "One Jira issue",
  description:
    "One issue: description as text, status, assignee, priority, labels, links, subtasks, the newest comments (oldest first) and the transitions available now (for atlassian_jira_transition).",
  input: {
    key: issueKeyArg,
    comments: z.number().int().min(0).max(50).default(10).describe("How many of the newest comments to include"),
    maxChars: z.number().int().min(200).max(50_000).default(20_000).describe("Cap for the description and for each comment"),
  },
  pagingHint: "Use a smaller maxChars or fewer comments.",
  async run({ api, config }, a) {
    const host = siteHost(config);
    const [i, c, t] = await Promise.all([
      get(api, issuePath(a.key), { fields: ISSUE_FIELDS }),
      a.comments ? get<{ comments?: Obj[]; total?: number }>(api, `${issuePath(a.key)}/comment`, { orderBy: "-created", maxResults: a.comments }) : Promise.resolve({ comments: [], total: undefined }),
      get<{ transitions?: Obj[] }>(api, `${issuePath(a.key)}/transitions`),
    ]);
    const f = (i.fields ?? {}) as Obj;
    const description = adfToText(f.description);
    const comments = (c.comments ?? []).map((x) => shapeComment(x, a.maxChars)).reverse();
    return {
      ...shapeIssueSummary(i, host),
      resolution: ((f.resolution ?? null) as Obj | null)?.name ?? null,
      components: Array.isArray(f.components) ? (f.components as Obj[]).map((x) => x.name) : [],
      fixVersions: Array.isArray(f.fixVersions) ? (f.fixVersions as Obj[]).map((x) => x.name) : [],
      description: description.slice(0, a.maxChars),
      ...(description.length > a.maxChars ? { descriptionTruncated: true, descriptionChars: description.length } : {}),
      links: shapeLinks(f.issuelinks),
      subtasks: Array.isArray(f.subtasks) ? (f.subtasks as Obj[]).map((s) => ({ key: s.key, summary: ((s.fields ?? {}) as Obj).summary ?? null, status: (((s.fields ?? {}) as Obj).status as Obj | undefined)?.name ?? null })) : [],
      commentsTotal: c.total ?? comments.length,
      comments,
      transitions: (t.transitions ?? []).map(shapeTransition),
    };
  },
});

export const jiraUsers = readTool({
  name: "atlassian_jira_users",
  title: "Find Jira users",
  description: "Find people by name or e-mail to get their accountId (for assignee). With issueKey or project, only people who can be assigned there.",
  input: {
    query: z.string().min(1).max(200),
    issueKey: issueKeyArg.optional().describe("Only users assignable to this issue"),
    project: projectKeyArg.optional().describe("Only users assignable in this project"),
    limit: limit(50, 20),
  },
  async run({ api }, a) {
    const assignable = a.issueKey || a.project;
    const users = await get<Obj[]>(
      api,
      assignable ? "/rest/api/3/user/assignable/search" : "/rest/api/3/user/search",
      assignable ? { query: a.query, issueKey: a.issueKey, project: a.issueKey ? undefined : a.project, maxResults: a.limit } : { query: a.query, maxResults: a.limit },
    );
    return {
      users: (Array.isArray(users) ? users : [])
        .filter((u) => u.accountType !== "app" || assignable)
        .map((u) => ({ accountId: u.accountId, name: u.displayName ?? null, email: u.emailAddress ?? null, active: u.active ?? null, type: u.accountType ?? null })),
      ...(assignable ? { assignableIn: a.issueKey ?? a.project } : {}),
    };
  },
});

// --- Confluence -------------------------------------------------------------------------------------------------

export const confluenceSpaces = readTool({
  name: "atlassian_confluence_spaces",
  title: "Confluence spaces",
  description: "Confluence spaces the account can see: id, key, name, type, homepage. Page with cursor.",
  input: {
    keys: z.array(z.string().regex(/^[A-Za-z0-9~_-]{1,255}$/)).max(50).optional().describe("Only these space keys"),
    type: z.enum(["global", "personal", "collaboration", "knowledge_base"]).optional(),
    limit: limit(250, 25),
    cursor: cursorArg.optional(),
  },
  pagingHint: "Use a smaller limit and follow cursor.",
  async run({ api, config }, a) {
    const host = siteHost(config);
    const r = await get<{ results?: Obj[]; _links?: Obj }>(api, "/wiki/api/v2/spaces", { keys: a.keys?.join(","), type: a.type, status: "current", limit: a.limit, cursor: a.cursor });
    const cursor = nextCursor(r._links);
    return {
      spaces: (r.results ?? []).map((s) => ({ id: s.id, key: s.key, name: s.name, type: s.type, status: s.status, homepageId: s.homepageId ?? null, url: webUrl(host, s._links) })),
      hasMore: !!cursor,
      ...(cursor ? { cursor } : {}),
    };
  },
});

export const confluenceSearch = readTool({
  name: "atlassian_confluence_search",
  title: "Search Confluence (CQL)",
  description: "Search with CQL, e.g. 'type = page AND space = ENG AND text ~ \"onboarding\"' or 'title ~ \"roadmap\" ORDER BY lastmodified DESC'. Returns ids, titles, spaces and excerpts; follow cursor while hasMore.",
  input: { cql: z.string().min(1).max(4000), limit: limit(50, 25), cursor: cursorArg.optional() },
  pagingHint: "Use a smaller limit and follow cursor.",
  async run({ api, config }, a) {
    const host = siteHost(config);
    const r = await get<{ results?: Obj[]; totalSize?: number; _links?: Obj }>(api, "/wiki/rest/api/search", { cql: a.cql, limit: a.limit, cursor: a.cursor, excerpt: "highlight_unescaped" });
    const cursor = nextCursor(r._links);
    return {
      cql: a.cql,
      total: r.totalSize ?? null,
      results: (r.results ?? []).map((x) => {
        const content = (x.content ?? {}) as Obj;
        const space = (x.resultGlobalContainer ?? {}) as Obj;
        return {
          type: content.type ?? x.entityType ?? null,
          id: content.id ?? null,
          title: decode(String(x.title ?? content.title ?? "")),
          space: space.title ?? null,
          excerpt: decode(String(x.excerpt ?? "")).slice(0, 500),
          lastModified: x.lastModified ?? null,
          url: typeof x.url === "string" && x.url.startsWith("/") ? `https://${host}/wiki${x.url}` : null,
        };
      }),
      hasMore: !!cursor,
      ...(cursor ? { cursor } : {}),
    };
  },
});

/** Search titles and excerpts carry @@@hl@@@ highlight markers and sometimes HTML. */
function decode(s: string): string {
  return storageToText(s.replace(/@@@(end)?hl@@@/g, "")).replace(/\s*\n\s*/g, " ");
}

export const confluencePage = readTool({
  name: "atlassian_confluence_page",
  title: "One Confluence page",
  description:
    "One page: title, space, version number (atlassian_confluence_page_update needs it), ancestors and the body as text (format=storage returns the raw storage XHTML instead). Long bodies page with offset and maxChars.",
  input: {
    pageId: idArg,
    format: z.enum(["text", "storage"]).default("text"),
    offset: z.number().int().min(0).default(0),
    maxChars: z.number().int().min(200).max(50_000).default(30_000),
  },
  pagingHint: "Call again with a smaller maxChars and page with offset (nextOffset).",
  async run({ api, config }, a) {
    const host = siteHost(config);
    const [p, anc] = await Promise.all([get(api, pagePath(a.pageId), { "body-format": "storage" }), get<{ results?: Obj[] }>(api, `${pagePath(a.pageId)}/ancestors`, { limit: 25 })]);
    const ancestorIds = (anc.results ?? []).filter((x) => x.type === undefined || x.type === "page").map((x) => String(x.id));
    const titles = new Map<string, string>();
    if (ancestorIds.length) {
      const r = await get<{ results?: Obj[] }>(api, "/wiki/api/v2/pages", { id: ancestorIds.join(","), limit: ancestorIds.length });
      for (const x of r.results ?? []) titles.set(String(x.id), String(x.title ?? ""));
    }
    const storage = String((((p.body ?? {}) as Obj).storage as Obj | undefined)?.value ?? "");
    const text = a.format === "storage" ? storage : storageToText(storage);
    const slice = text.slice(a.offset, a.offset + a.maxChars);
    const end = a.offset + slice.length;
    const v = (p.version ?? {}) as Obj;
    return {
      id: p.id,
      title: p.title,
      status: p.status,
      spaceId: p.spaceId,
      parentId: p.parentId ?? null,
      version: { number: v.number, createdAt: v.createdAt ?? null, authorId: v.authorId ?? null, message: v.message ?? null },
      ancestors: (anc.results ?? []).map((x) => ({ id: x.id, type: x.type ?? "page", title: titles.get(String(x.id)) ?? null })),
      url: webUrl(host, p._links),
      format: a.format,
      totalChars: text.length,
      offset: a.offset,
      body: slice,
      ...(end < text.length ? { nextOffset: end } : {}),
    };
  },
});

export const confluenceChildren = readTool({
  name: "atlassian_confluence_children",
  title: "Child pages",
  description: "The direct children of a page (pages, folders, whiteboards, databases), in tree order. Page with cursor.",
  input: { pageId: idArg, limit: limit(250, 50), cursor: cursorArg.optional() },
  pagingHint: "Use a smaller limit and follow cursor.",
  async run({ api }, a) {
    const r = await get<{ results?: Obj[]; _links?: Obj }>(api, `${pagePath(a.pageId)}/direct-children`, { limit: a.limit, cursor: a.cursor });
    const cursor = nextCursor(r._links);
    return { pageId: a.pageId, children: (r.results ?? []).map((c) => ({ id: c.id, title: c.title, type: c.type ?? "page", status: c.status ?? null })), hasMore: !!cursor, ...(cursor ? { cursor } : {}) };
  },
});

export const confluenceComments = readTool({
  name: "atlassian_confluence_comments",
  title: "Page comments",
  description: "Footer comments of a page as text, oldest first. Page with cursor.",
  input: { pageId: idArg, limit: limit(100, 25), cursor: cursorArg.optional(), maxChars: z.number().int().min(200).max(20_000).default(5000).describe("Cap per comment") },
  pagingHint: "Use a smaller limit or maxChars and follow cursor.",
  async run({ api }, a) {
    const r = await get<{ results?: Obj[]; _links?: Obj }>(api, `${pagePath(a.pageId)}/footer-comments`, { "body-format": "storage", limit: a.limit, cursor: a.cursor, sort: "created-date" });
    const cursor = nextCursor(r._links);
    return {
      pageId: a.pageId,
      comments: (r.results ?? []).map((c) => {
        const v = (c.version ?? {}) as Obj;
        const text = storageToText(String((((c.body ?? {}) as Obj).storage as Obj | undefined)?.value ?? ""));
        return { id: c.id, authorId: v.authorId ?? null, createdAt: v.createdAt ?? null, text: text.slice(0, a.maxChars), ...(text.length > a.maxChars ? { truncated: true } : {}) };
      }),
      hasMore: !!cursor,
      ...(cursor ? { cursor } : {}),
    };
  },
});

export const ATLASSIAN_READ_TOOLS = [jiraProjects, jiraSearch, jiraIssue, jiraUsers, confluenceSpaces, confluenceSearch, confluencePage, confluenceChildren, confluenceComments];
