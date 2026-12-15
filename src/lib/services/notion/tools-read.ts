/** Read tools of the Notion service. They run with a client that may only GET, plus POST to search and data source queries. */
import { z } from "zod";
import { ServiceHttpError } from "../http";
import { readTool } from "../types";
import {
  checkFilter,
  explain,
  checkSorts,
  cursorArg,
  flatProperties,
  idArg,
  limitArg,
  nget,
  nid,
  npost,
  plain,
  readBlocks,
  resolveDataSource,
  schemaOf,
  shapeDataSource,
  shapePage,
  shapeRow,
  sortsArg,
  whereArg,
  whereFilter,
  type Obj,
} from "./api";

interface List {
  results: Obj[];
  has_more?: boolean;
  next_cursor?: string | null;
}

const more = (r: List) => ({ hasMore: r.has_more === true, ...(r.has_more && r.next_cursor ? { nextCursor: r.next_cursor } : {}) });

export const notionSearch = readTool({
  name: "notion_search",
  title: "Search pages and databases",
  description:
    "Search the pages and databases shared with the integration by title (not full text). type=page or type=database narrows it; without query, the most recently edited come first. Databases are listed by their data source id (use it with notion_database and notion_query).",
  input: {
    query: z.string().max(200).optional().describe("Words in the title"),
    type: z.enum(["page", "database"]).optional(),
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: "Use a smaller limit and follow nextCursor.",
  async run({ api }, a) {
    const r = await npost<List>(api, "/search", {
      ...(a.query ? { query: a.query } : { sort: { timestamp: "last_edited_time", direction: "descending" } }),
      ...(a.type ? { filter: { property: "object", value: a.type === "database" ? "data_source" : "page" } } : {}),
      page_size: a.limit,
      ...(a.cursor ? { start_cursor: a.cursor } : {}),
    });
    const results = r.results.map((o) =>
      o.object === "data_source"
        ? { type: "database", dataSourceId: o.id, databaseId: ((o.parent ?? {}) as Obj).database_id ?? null, title: plain(o.title), url: o.url ?? null, lastEditedTime: o.last_edited_time }
        : { type: "page", ...shapePage(o) },
    );
    return { results, ...more(r), ...(results.length === 0 ? { note: "Nothing found. Notion only searches what is shared with the integration (••• menu, Connections, + Add connection)." } : {}) };
  },
});

export const notionPage = readTool({
  name: "notion_page",
  title: "Page details and properties",
  description: "One page: title, parent, link, times, trash state and its properties as simple values (database rows carry their columns). notion_page_content returns the text.",
  input: { page: idArg.describe("Page id or link") },
  async run({ api }, a) {
    const p = await nget(api, `/pages/${nid(a.page)}`, undefined, { what: "page" });
    return { ...shapePage(p), properties: flatProperties(p.properties) };
  },
});

export const notionPageContent = readTool({
  name: "notion_page_content",
  title: "Page text",
  description:
    "The content of a page (or of one block's children) as markdown-ish text: headings, paragraphs, lists, to-dos, toggles, code, quotes, callouts, tables and links; child pages and databases appear as references with their ids. Nested blocks are read to maxDepth and at most maxBlocks blocks; truncated=true says something was left out.",
  input: {
    page: idArg.describe("Page id or link (or a block id)"),
    maxDepth: z.number().int().min(1).max(6).default(3).describe("How deep to follow nested blocks"),
    maxBlocks: z.number().int().min(1).max(1000).default(300),
  },
  pagingHint: "Call again with a smaller maxBlocks or maxDepth, or read a child block by its id.",
  async run({ api }, a) {
    const id = nid(a.page);
    const r = await readBlocks(api, id, { maxDepth: a.maxDepth, maxBlocks: a.maxBlocks, maxRequests: Math.min(80, Math.ceil(a.maxBlocks / 4) + 5) });
    return { id, blocks: r.blocks, truncated: r.truncated, ...(r.truncatedReason ? { truncatedReason: r.truncatedReason } : {}), text: r.text };
  },
});

export const notionDatabase = readTool({
  name: "notion_database",
  title: "Database schema",
  description: "A database's data sources with their property names and types, and the options of select, multi_select and status properties. Accepts a database id or a data source id.",
  input: { database: idArg.describe("Database or data source id or link") },
  async run({ api }, a) {
    const id = nid(a.database);
    let db: Obj | undefined;
    try {
      db = await api.get<Obj>(`/databases/${id}`);
    } catch (e) {
      if (!(e instanceof ServiceHttpError && e.status === 404)) explain(e, { what: "database" });
    }
    if (!db) return shapeDataSource(await resolveDataSource(api, id));
    const list = (Array.isArray(db.data_sources) ? (db.data_sources as Obj[]) : []).slice(0, 5);
    const sources = await Promise.all(list.map((d) => nget(api, `/data_sources/${String(d.id)}`, undefined, { what: "data source" })));
    return {
      databaseId: db.id,
      title: plain(db.title),
      url: db.url ?? null,
      inTrash: db.in_trash === true,
      dataSources: sources.map(shapeDataSource),
      ...(Array.isArray(db.data_sources) && db.data_sources.length > 5 ? { note: `Only the first 5 of ${db.data_sources.length} data sources are shown.` } : {}),
    };
  },
});

export const notionQuery = readTool({
  name: "notion_query",
  title: "Query a database",
  description:
    "Rows of a database (its data source) with properties as simple values. where is a quick filter (all must match); filter and sorts are Notion's own JSON (property names are checked against the schema). A database with several data sources needs dataSource.",
  input: {
    database: idArg.describe("Database or data source id or link"),
    dataSource: idArg.optional().describe("Data source id, when the database has several"),
    where: whereArg.optional(),
    filter: z.record(z.string(), z.unknown()).optional().describe('Notion filter object, e.g. {"property":"Status","status":{"equals":"Done"}} or {"and":[...]}'),
    sorts: sortsArg.optional(),
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: "Use a smaller limit and follow nextCursor.",
  async run({ api }, a) {
    const ds = await resolveDataSource(api, a.database, a.dataSource);
    const schema = schemaOf(ds);
    if (a.filter && JSON.stringify(a.filter).length > 20_000) throw new Error("filter is too large (over 20,000 characters)");
    if (a.filter) checkFilter(schema, a.filter);
    const parts = [...(a.where ? whereFilter(schema, a.where) : []), ...(a.filter ? [a.filter] : [])];
    const filter = parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : { and: parts };
    const r = await npost<List>(api, `/data_sources/${String(ds.id)}/query`, {
      ...(filter ? { filter } : {}),
      ...(a.sorts?.length ? { sorts: checkSorts(schema, a.sorts) } : {}),
      page_size: a.limit,
      ...(a.cursor ? { start_cursor: a.cursor } : {}),
    }, { what: "database" });
    return { dataSourceId: ds.id, title: plain(ds.title), rows: r.results.filter((o) => o.object === "page").map(shapeRow), ...more(r) };
  },
});

export const notionComments = readTool({
  name: "notion_comments",
  title: "Comments on a page",
  description: "Open (unresolved) comments on a page or block, oldest first, with discussion ids for replies. Needs the integration's Read comments capability.",
  input: { page: idArg.describe("Page or block id or link"), limit: limitArg, cursor: cursorArg },
  pagingHint: "Use a smaller limit and follow nextCursor.",
  async run({ api }, a) {
    const r = await nget<List>(api, "/comments", { block_id: nid(a.page), page_size: a.limit, start_cursor: a.cursor }, { what: "page", need: "Read comments" });
    return {
      comments: r.results.map((c) => ({
        id: c.id,
        discussionId: c.discussion_id,
        author: ((c.display_name ?? {}) as Obj).resolved_name ?? ((c.created_by ?? {}) as Obj).id ?? null,
        createdTime: c.created_time,
        text: plain(c.rich_text),
      })),
      ...more(r),
    };
  },
});

export const notionUsers = readTool({
  name: "notion_users",
  title: "Workspace members",
  description: "People and bots in the workspace (ids for people properties). E-mail addresses appear only when the integration may read them. Notion does not offer this list to a personal access token.",
  input: { limit: limitArg, cursor: cursorArg },
  pagingHint: "Use a smaller limit and follow nextCursor.",
  async run({ api }, a) {
    const r = await nget<List>(api, "/users", { page_size: a.limit, start_cursor: a.cursor }, { what: "users", need: "Read user information" });
    return {
      users: r.results.map((u) => ({ id: u.id, type: u.type, name: u.name ?? null, ...(((u.person ?? {}) as Obj).email ? { email: ((u.person ?? {}) as Obj).email } : {}) })),
      ...more(r),
    };
  },
});

export const NOTION_READ_TOOLS = [notionSearch, notionPage, notionPageContent, notionDatabase, notionQuery, notionComments, notionUsers];
