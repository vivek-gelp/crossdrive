/**
 * Write tools of the Notion service. Deliberately absent: permanent deletion, editing or removing existing blocks,
 * file uploads, database schema changes (no new select options either), sharing and permissions, workspace settings.
 * Page updates send `properties` only (never `erase_content`, `template` or lock changes). Trash is Notion's own,
 * restorable trash (`in_trash` over PATCH; no HTTP DELETE is used).
 */
import { z } from "zod";
import type { ServiceApi } from "../http";
import { writeTool } from "../types";
import {
  buildProperties,
  idArg,
  markdownToBlocks,
  MAX_BLOCKS_PER_CALL,
  MAX_CONTENT_CHARS,
  nget,
  nid,
  npatch,
  npost,
  pageTitle,
  plain,
  propsArg,
  resolveDataSource,
  richInline,
  richPlain,
  schemaOf,
  type Obj,
} from "./api";

export const TRASH_RESTORE = "Trash in Notion's sidebar (Restore), within 30 days; or notion_page_restore";

const titleArg = z.string().min(1).max(2000);
const contentArg = z
  .string()
  .max(MAX_CONTENT_CHARS)
  .describe(`Markdown-ish text: # headings, paragraphs, - bullets, 1. numbers, - [ ] to-dos, > quotes, \`\`\` code, ---, **bold**, _italic_, \`code\`, [links](https://...). At most ${MAX_BLOCKS_PER_CALL} blocks per call`);

const quoted = (t: string) => `"${t.length > 80 ? `${t.slice(0, 77)}...` : t}"`;

async function livePage(api: ServiceApi, raw: string): Promise<Obj> {
  const p = await nget(api, `/pages/${nid(raw)}`, undefined, { what: "page" });
  return p;
}

function notTrashed(p: Obj): void {
  if (p.in_trash === true || p.archived === true) throw new Error(`Page ${quoted(pageTitle(p))} (${String(p.id)}) is in Notion's trash; restore it first (notion_page_restore). Nothing was changed.`);
}

// ---------- create ----------

const createInput = {
  parentPage: idArg.optional().describe("Create the page under this page (id or link)"),
  database: idArg.optional().describe("Or: create a row in this database (database or data source id or link)"),
  dataSource: idArg.optional().describe("Data source id, when the database has several"),
  title: titleArg,
  properties: propsArg.optional().describe("Database rows only: other columns as simple values, checked against the schema"),
  content: contentArg.optional(),
};
type CreateArgs = z.infer<z.ZodObject<typeof createInput>>;

async function prepareCreate(api: ServiceApi, a: CreateArgs) {
  if ((a.parentPage === undefined) === (a.database === undefined)) throw new Error("Give exactly one of parentPage (a page under a page) or database (a row in a database).");
  const children = a.content ? markdownToBlocks(a.content) : [];
  if (a.parentPage) {
    if (a.properties && Object.keys(a.properties).length) throw new Error("A page under a page has only a title; properties apply to database rows (use database).");
    const parent = await livePage(api, a.parentPage);
    notTrashed(parent);
    return {
      body: { parent: { page_id: parent.id }, properties: { title: { title: richPlain(a.title) } }, ...(children.length ? { children } : {}) },
      summary: `Create page ${quoted(a.title)} under page ${quoted(pageTitle(parent))} (${String(parent.id)})${children.length ? ` with ${children.length} blocks` : ""}.`,
      parent: `page ${String(parent.id)}`,
    };
  }
  const ds = await resolveDataSource(api, a.database!, a.dataSource);
  if (ds.in_trash === true) throw new Error(`The database ${quoted(plain(ds.title))} is in Notion's trash. Nothing was changed.`);
  const { properties, names } = buildProperties(schemaOf(ds), a.properties ?? {}, a.title);
  return {
    body: { parent: { type: "data_source_id", data_source_id: ds.id }, properties, ...(children.length ? { children } : {}) },
    summary: `Create row ${quoted(a.title)} in database ${quoted(plain(ds.title))} (${String(ds.id)}), setting ${names.join(", ")}${children.length ? `, with ${children.length} blocks` : ""}.`,
    parent: `database ${String(ds.id)}`,
  };
}

export const notionPageCreate = writeTool({
  name: "notion_page_create",
  title: "Create a page or database row",
  description:
    "Create a page under a parent page, or a row in a database (properties checked against its schema; select and status values must be existing options). Optional body from markdown-ish text. Needs the integration's Insert content capability.",
  input: createInput,
  async plan({ api }, a) {
    return (await prepareCreate(api, a)).summary;
  },
  async run({ api }, a) {
    const p = await prepareCreate(api, a);
    const r = await npost(api, "/pages", p.body, { what: "parent page or database", need: "Insert content" });
    return { id: String(r.id), url: r.url ?? null, title: a.title, parent: p.parent };
  },
  audit: (a, r) => ({ target: `page ${r.id} ${quoted(a.title)}`, summary: `created page ${quoted(a.title)} in ${r.parent}` }),
});

// ---------- append ----------

const appendInput = { page: idArg.describe("Page id or link"), content: contentArg.min(1), at: z.enum(["end", "start"]).default("end").describe("Add at the end (default) or the start of the page") };
type AppendArgs = z.infer<z.ZodObject<typeof appendInput>>;

async function prepareAppend(api: ServiceApi, a: AppendArgs) {
  const children = markdownToBlocks(a.content);
  if (!children.length) throw new Error("content has no text to add.");
  const p = await livePage(api, a.page);
  notTrashed(p);
  return { id: String(p.id), title: pageTitle(p), children, summary: `Add ${children.length} blocks at the ${a.at} of page ${quoted(pageTitle(p))} (${String(p.id)}); existing blocks stay as they are.` };
}

export const notionBlocksAppend = writeTool({
  name: "notion_blocks_append",
  title: "Add text to a page",
  description: `Add blocks from markdown-ish text at the end (or start) of a page, at most ${MAX_BLOCKS_PER_CALL} blocks per call. Existing blocks are never edited or removed. Needs Insert content.`,
  input: appendInput,
  async plan({ api }, a) {
    return (await prepareAppend(api, a)).summary;
  },
  async run({ api }, a) {
    const p = await prepareAppend(api, a);
    const r = await npatch<{ results?: Obj[] }>(api, `/blocks/${p.id}/children`, { children: p.children, position: { type: a.at } }, { what: "page", need: "Insert content" });
    return { pageId: p.id, title: p.title, added: r.results?.length ?? p.children.length };
  },
  audit: (_a, r) => ({ target: `page ${r.pageId} ${quoted(r.title)}`, summary: `added ${r.added} blocks` }),
});

// ---------- update ----------

const updateInput = { page: idArg.describe("Page id or link"), title: titleArg.optional(), properties: propsArg.optional() };
type UpdateArgs = z.infer<z.ZodObject<typeof updateInput>>;

async function prepareUpdate(api: ServiceApi, a: UpdateArgs) {
  const props = a.properties ?? {};
  if (a.title === undefined && !Object.keys(props).length) throw new Error("Nothing to change: give title or properties.");
  const p = await livePage(api, a.page);
  notTrashed(p);
  const parent = (p.parent ?? {}) as Obj;
  let built: { properties: Obj; names: string[] };
  if (parent.type === "data_source_id" || parent.type === "database_id") {
    const ds = await resolveDataSource(api, String(parent.data_source_id ?? parent.database_id));
    built = buildProperties(schemaOf(ds), props, a.title);
  } else {
    if (Object.keys(props).length) throw new Error(`Page ${quoted(pageTitle(p))} is not a database row; it has only a title.`);
    built = { properties: { title: { title: richPlain(a.title!) } }, names: ["title"] };
  }
  return { id: String(p.id), title: pageTitle(p), ...built, summary: `Update page ${quoted(pageTitle(p))} (${String(p.id)}): ${built.names.join(", ")}.` };
}

export const notionPageUpdate = writeTool({
  name: "notion_page_update",
  title: "Update page properties",
  description:
    "Change a page's title or a database row's properties (text, numbers, selects, status, dates, people, checkboxes, links, relations), checked against the schema. Only the named properties change; page content is never touched. Needs Update content.",
  input: updateInput,
  destructive: true,
  idempotent: true,
  async plan({ api }, a) {
    return (await prepareUpdate(api, a)).summary;
  },
  async run({ api }, a) {
    const p = await prepareUpdate(api, a);
    const r = await npatch(api, `/pages/${p.id}`, { properties: p.properties }, { what: "page", need: "Update content" });
    return { id: p.id, title: pageTitle(r) || p.title, changed: p.names, url: r.url ?? null };
  },
  audit: (_a, r) => ({ target: `page ${r.id} ${quoted(r.title)}`, summary: `updated ${r.changed.join(", ")}` }),
});

// ---------- comment ----------

export const notionComment = writeTool({
  name: "notion_comment",
  title: "Comment on a page",
  description: "Add a comment to a page, or reply in an existing discussion (discussionId from notion_comments). Inline **bold**, _italic_, `code` and links work. Needs Insert comments.",
  input: {
    page: idArg.describe("Page id or link"),
    text: z.string().min(1).max(10_000),
    discussionId: idArg.optional().describe("Reply in this discussion instead of starting a new one"),
  },
  async plan({ api }, a) {
    richInline(a.text);
    const p = await livePage(api, a.page);
    notTrashed(p);
    return `${a.discussionId ? `Reply in discussion ${nid(a.discussionId)} on` : "Comment on"} page ${quoted(pageTitle(p))} (${String(p.id)}), ${a.text.length} characters.`;
  },
  async run({ api }, a) {
    const pageId = nid(a.page);
    const target = a.discussionId ? { discussion_id: nid(a.discussionId) } : { parent: { page_id: pageId } };
    const c = await npost(api, "/comments", { ...target, rich_text: richInline(a.text) }, { what: "page or discussion", need: "Insert comments" });
    return { id: String(c.id), discussionId: c.discussion_id ?? null, pageId };
  },
  audit: (_a, r) => ({ target: `page ${r.pageId}`, summary: `commented (comment ${r.id})` }),
});

// ---------- trash / restore ----------

export const notionPageTrash = writeTool({
  name: "notion_page_trash",
  title: "Move a page to Notion's trash",
  description: `Move a page (and the pages below it) to Notion's trash. Not a permanent delete: restore from ${TRASH_RESTORE}. Needs Update content.`,
  input: { page: idArg.describe("Page id or link") },
  destructive: true,
  idempotent: true,
  async plan({ api }, a) {
    const p = await livePage(api, a.page);
    notTrashed(p);
    return `Move page ${quoted(pageTitle(p))} (${String(p.id)}) and everything below it to Notion's trash. Restore: ${TRASH_RESTORE}.`;
  },
  async run({ api }, a) {
    const p = await livePage(api, a.page);
    notTrashed(p);
    const r = await npatch(api, `/pages/${String(p.id)}`, { in_trash: true }, { what: "page", need: "Update content" });
    return { id: String(p.id), title: pageTitle(p), inTrash: r.in_trash === true, restore: TRASH_RESTORE };
  },
  audit: (_a, r) => ({ target: `page ${r.id} ${quoted(r.title)}`, summary: "moved to Notion's trash (restorable for 30 days)" }),
});

export const notionPageRestore = writeTool({
  name: "notion_page_restore",
  title: "Restore a page from Notion's trash",
  description: "Take a page out of Notion's trash (it returns to where it was). Needs Update content.",
  input: { page: idArg.describe("Page id or link") },
  idempotent: true,
  async plan({ api }, a) {
    const p = await livePage(api, a.page);
    if (p.in_trash !== true && p.archived !== true) throw new Error(`Page ${quoted(pageTitle(p))} (${String(p.id)}) is not in the trash. Nothing was changed.`);
    return `Restore page ${quoted(pageTitle(p))} (${String(p.id)}) from Notion's trash.`;
  },
  async run({ api }, a) {
    const id = nid(a.page);
    const r = await npatch(api, `/pages/${id}`, { in_trash: false }, { what: "page", need: "Update content" });
    return { id, title: pageTitle(r), inTrash: r.in_trash === true };
  },
  audit: (_a, r) => ({ target: `page ${r.id} ${quoted(r.title)}`, summary: "restored from Notion's trash" }),
});

export const NOTION_WRITE_TOOLS = [notionPageCreate, notionBlocksAppend, notionPageUpdate, notionComment, notionPageTrash, notionPageRestore];
