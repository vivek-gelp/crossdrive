import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../../testing/audit";
import { readAudit as readAuditAll } from "../../audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { connectTokenService } from "../connect";
import { apiForAccount } from "../context";
import { registerServiceTools } from "../registrar";
import { markdownToBlocks, parseId, richInline } from "./api";
import { notion } from "./service";
import { fakeNotion, ID, NOTION_TOKEN, type FakeNotion } from "./testing/fakeNotion";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
type Obj = Record<string, unknown>;

function collect(register: (s: McpServer) => void): Record<string, Tool> {
  const tools: Record<string, Tool> = {};
  register({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (tools[name] = { def, handler }) } as unknown as McpServer);
  return tools;
}

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let fake: FakeNotion;

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  const json = r.isError ? undefined : (JSON.parse(text) as Obj & { result?: Obj });
  return { isError: r.isError === true, text, json, result: (json?.result ?? {}) as Obj };
}

const account = (label: string, mode: Account["mode"]): Account => ({
  label,
  email: "Crossdrive",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["notion"],
  provider: "notion",
  mode,
  mail: "off",
  secrets: { token: NOTION_TOKEN },
  service: { config: {}, identity: "Crossdrive" },
});

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  fake = fakeNotion();
  setProviderFetch(fake.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(account("work", "write"));
  await upsertAccount(account("client-a", "read"));
  fake.requests.length = 0;
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["notion"] }));
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  delete process.env.VAULT_ENC_KEY;
  delete process.env.VAULT_JWT_SECRET;
});

describe("Notion requests", () => {
  it("sends the pinned Notion-Version, a generic User-Agent and the bearer secret, to api.notion.com only", async () => {
    await call("notion_page", { account: "client-a", page: ID.home });
    const r = fake.requests[0]!;
    expect(r.headers["notion-version"]).toBe("2026-03-11");
    expect(r.headers["user-agent"]).toMatch(/^crossdrive-mcp/);
    expect(r.auth).toBe(`Bearer ${NOTION_TOKEN}`);
    expect(r.path).toBe(`/v1/pages/${ID.home}`);
    expect([...fake.hosts]).toEqual(["api.notion.com"]);
  });

  it("accepts ids without dashes and Notion links", async () => {
    expect(parseId(ID.home.replace(/-/g, ""))).toBe(ID.home);
    expect(parseId(`https://www.notion.so/acme/Team-home-${ID.home.replace(/-/g, "")}?pvs=4`)).toBe(ID.home);
    expect(parseId(`https://app.notion.com/p/${ID.home.replace(/-/g, "")}`)).toBe(ID.home);
    expect(parseId(`https://evil.example.com/${ID.home.replace(/-/g, "")}`)).toBeUndefined();
    expect(parseId("not-an-id")).toBeUndefined();
    await expect(call("notion_page", { account: "client-a", page: "../../users" })).rejects.toThrow();
    expect(fake.requests).toHaveLength(0);
  });

  it("honours Retry-After on 429 and explains a lasting 429", async () => {
    const sleeps: number[] = [];
    setProviderSleep(async (ms) => void sleeps.push(ms));
    let n = 0;
    setProviderFetch((async (u: string, init?: RequestInit) =>
      n++ === 0 ? new Response(JSON.stringify({ object: "error", status: 429, code: "rate_limited", message: "Slow down" }), { status: 429, headers: { "retry-after": "2" } }) : fake.fetch(u, init)) as typeof fetch);
    expect((await call("notion_page", { account: "client-a", page: ID.home })).isError).toBe(false);
    expect(sleeps).toEqual([2000]);
    setProviderFetch((async () => new Response(JSON.stringify({ object: "error", status: 429, code: "rate_limited", message: "Slow down" }), { status: 429, headers: { "retry-after": "1" } })) as typeof fetch);
    const r = await call("notion_page", { account: "client-a", page: ID.home });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/rate limiting.*429/);
  });

  it("maps 401, 403 and 404 to plain words without the secret", async () => {
    fake.tokens.clear();
    const r401 = await call("notion_page", { account: "client-a", page: ID.home });
    expect(r401.text).toMatch(/token rejected.*replace it on \/connect/);
    expect(r401.text).toContain("401");
    expect(r401.text).not.toContain(NOTION_TOKEN);

    setProviderFetch((async () => new Response(JSON.stringify({ object: "error", status: 403, code: "restricted_resource", message: `Insufficient permissions ${NOTION_TOKEN}` }), { status: 403 })) as typeof fetch);
    const r403 = await call("notion_comments", { account: "client-a", page: ID.home });
    expect(r403.text).toMatch(/403.*"Read comments" capability/);
    expect(r403.text).not.toContain(NOTION_TOKEN);

    setProviderFetch(fake.fetch);
    fake.tokens.add(NOTION_TOKEN);
    const r404 = await call("notion_page", { account: "client-a", page: ID.unshared });
    expect(r404.text).toMatch(/404.*not shared with the integration.*Connections, \+ Add connection/);
  });

  it("the read-only client may POST only to search and data source queries", async () => {
    const api = apiForAccount(notion, await getAccount("client-a"), { readOnly: true });
    await expect(api.post("/pages", { parent: { page_id: ID.home } })).rejects.toThrow(/may only read/);
    await expect(api.post(`/data_sources/${ID.ds}/query/../../pages`, {})).rejects.toThrow(/may only read/);
    await expect(api.post(`/databases/${ID.db}/query`, {})).rejects.toThrow(/may only read/);
    await expect(api.patch(`/pages/${ID.home}`, { in_trash: true })).rejects.toThrow(/may only read/);
    expect(fake.requests).toHaveLength(0);
    await api.post("/search", {});
    await api.post(`/data_sources/${ID.ds}/query`, {});
    expect(fake.writes()).toHaveLength(0);
  });
});

describe("Notion read tools", () => {
  it("notion_search filters by type and pages with nextCursor", async () => {
    const dbs = (await call("notion_search", { account: "client-a", type: "database" })).result;
    expect(dbs.results).toEqual([expect.objectContaining({ type: "database", dataSourceId: ID.ds, databaseId: ID.db, title: "Tasks" })]);
    expect(fake.requests[0]!.body).toMatchObject({ filter: { property: "object", value: "data_source" } });
    const first = (await call("notion_search", { account: "client-a", type: "page", limit: 2 })).result;
    expect(first).toMatchObject({ hasMore: true });
    const next = (await call("notion_search", { account: "client-a", type: "page", limit: 2, cursor: first.nextCursor })).result;
    expect((next.results as Obj[])[0]!.id).not.toBe((first.results as Obj[])[0]!.id);
    expect((await call("notion_search", { account: "client-a", query: "nothing like this" })).result.note).toMatch(/shared with the integration/);
  });

  it("notion_page flattens properties of a row", async () => {
    const r = (await call("notion_page", { account: "client-a", page: ID.row1 })).result;
    expect(r).toMatchObject({ id: ID.row1, title: "Write spec", parent: { type: "database", dataSourceId: ID.ds, databaseId: ID.db }, inTrash: false });
    expect(r.properties).toEqual({ Name: "Write spec", Status: "In progress", Tags: ["Design"], Due: "2026-12-01", Owner: ["Alice Example"], Done: false, Estimate: 3, Notes: "Draft first", Score: 1 });
  });

  it("notion_page_content renders blocks as text, as untrusted content", async () => {
    const r = await call("notion_page_content", { account: "client-a", page: ID.home });
    expect(r.json?.notice).toMatch(/^Untrusted content/);
    expect(r.result.truncated).toBe(false);
    expect(r.result.text).toBe(
      [
        "# Welcome",
        "Read the **guide** at [this link](https://example.com/guide)",
        "- First point",
        "  - Nested point",
        "1. Step one",
        "2. Step two",
        "- [x] Book room",
        "- [ ] Send agenda",
        "▸ Details",
        "  Hidden detail",
        "```javascript",
        "const x = 1;",
        "```",
        "> Ship small",
        "> 💡 Heads up",
        "---",
        "| Name | Role |",
        "| --- | --- |",
        "| Alice | Lead |",
        `[child page: Meeting notes] (page ${ID.notes})`,
        `[child database: Tasks] (database ${ID.db})`,
      ].join("\n"),
    );
    expect(fake.requests.some((q) => q.path === `/v1/blocks/${ID.notes}/children`)).toBe(false);
  });

  it("notion_page_content pages through children and stops at the caps with truncated=true", async () => {
    const all = (await call("notion_page_content", { account: "client-a", page: ID.long })).result;
    expect(all).toMatchObject({ blocks: 150, truncated: false });
    expect(String(all.text).split("\n")).toHaveLength(150);
    expect(fake.requests.filter((q) => q.path === `/v1/blocks/${ID.long}/children`)).toHaveLength(2);
    const capped = (await call("notion_page_content", { account: "client-a", page: ID.long, maxBlocks: 40 })).result;
    expect(capped).toMatchObject({ blocks: 40, truncated: true, truncatedReason: "block cap (40) reached" });
    const shallow = (await call("notion_page_content", { account: "client-a", page: ID.home, maxDepth: 1 })).result;
    expect(shallow).toMatchObject({ truncated: true, truncatedReason: "depth cap (1) reached" });
    expect(shallow.text).not.toContain("Hidden detail");
  });

  it("notion_database shows data sources with property types and options", async () => {
    const r = (await call("notion_database", { account: "client-a", database: ID.db })).result;
    const ds = (r.dataSources as Obj[])[0]!;
    expect(r).toMatchObject({ databaseId: ID.db, title: "Tasks" });
    expect(ds.properties).toContainEqual({ id: "st", name: "Status", type: "status", options: ["Not started", "In progress", "Done"] });
    const byDs = (await call("notion_database", { account: "client-a", database: ID.ds })).result;
    expect(byDs).toMatchObject({ dataSourceId: ID.ds, databaseId: ID.db });
  });

  it("notion_query resolves a database id to its data source, applies where and filter, and pages", async () => {
    const r = (await call("notion_query", { account: "client-a", database: ID.db, where: { Tags: "eng" } })).result;
    expect((r.rows as Obj[]).map((x) => x.title)).toEqual(["Ship it"]);
    const q = fake.requests.find((x) => x.method === "POST")!;
    expect(q.path).toBe(`/v1/data_sources/${ID.ds}/query`);
    expect(q.body).toMatchObject({ filter: { property: "Tags", multi_select: { contains: "Eng" } } });
    const both = await call("notion_query", { account: "client-a", database: ID.ds, where: { Status: "In progress" }, filter: { property: "Done", checkbox: { equals: false } }, sorts: [{ property: "Due", direction: "ascending" }] });
    expect(fake.requests.at(-1)!.body).toMatchObject({ filter: { and: [{ property: "Status" }, { property: "Done" }] }, sorts: [{ property: "Due", direction: "ascending" }] });
    expect((both.result.rows as Obj[]).map((x) => x.title)).toEqual(["Write spec"]);
    const p1 = (await call("notion_query", { account: "client-a", database: ID.ds, limit: 1 })).result;
    expect(p1).toMatchObject({ hasMore: true, nextCursor: ID.row2 });
    expect(fake.writes()).toHaveLength(0);
  });

  it("notion_query refuses unknown properties, options and over-deep filters before querying", async () => {
    for (const args of [
      { where: { Nope: "x" } },
      { where: { Status: "Archived" } },
      { filter: { property: "Nope", checkbox: { equals: true } } },
      { filter: { and: [{ or: [{ and: [{ property: "Done", checkbox: { equals: true } }] }] }] } },
      { sorts: [{ property: "Nope", direction: "ascending" }] },
    ]) {
      const r = await call("notion_query", { account: "client-a", database: ID.ds, ...args });
      expect(r.isError, JSON.stringify(args)).toBe(true);
    }
    expect(fake.requests.filter((x) => x.method === "POST")).toHaveLength(0);
  });

  it("notion_comments and notion_users", async () => {
    const c = (await call("notion_comments", { account: "client-a", page: ID.home })).result;
    expect(c.comments).toEqual([expect.objectContaining({ discussionId: ID.discussion, author: "Alice Example", text: "Looks good" })]);
    const u = (await call("notion_users", { account: "client-a" })).result;
    expect(u.users).toContainEqual({ id: ID.alice, type: "person", name: "Alice Example", email: "alice@example.com" });
  });
});

describe("Notion write tools", () => {
  it("creates a row with properties validated against the schema and a body from markdown", async () => {
    const r = await call("notion_page_create", {
      account: "work",
      database: ID.db,
      title: "Plan launch",
      properties: { status: "In progress", Tags: ["Eng"], Due: { start: "2026-12-01", end: "2026-12-05" }, Owner: [ID.bob], Done: true, Estimate: 8, Notes: "Plain note" },
      content: "# Goals\n\nShip **v1**.\n\n- one\n  - nested\n- [x] done item\n\n```ts\nconst a = 1;\n```",
    });
    expect(r.isError, r.text).toBe(false);
    const w = fake.writes()[0]!;
    expect(w.path).toBe("/v1/pages");
    expect(w.body).toMatchObject({ parent: { type: "data_source_id", data_source_id: ID.ds } });
    const props = w.body!.properties as Obj;
    expect(props).toMatchObject({
      Name: { title: [{ text: { content: "Plan launch" } }] },
      Status: { status: { name: "In progress" } },
      Tags: { multi_select: [{ name: "Eng" }] },
      Due: { date: { start: "2026-12-01", end: "2026-12-05" } },
      Owner: { people: [{ object: "user", id: ID.bob }] },
      Done: { checkbox: true },
      Estimate: { number: 8 },
    });
    expect((w.body!.children as Obj[]).map((b) => b.type)).toEqual(["heading_1", "paragraph", "bulleted_list_item", "to_do", "code"]);
    const id = String(r.result.id);
    const back = (await call("notion_page", { account: "work", page: id })).result;
    expect(back.properties).toMatchObject({ Name: "Plan launch", Status: "In progress", Done: true });
    expect(String((await call("notion_page_content", { account: "work", page: id })).result.text)).toContain("  - nested");
    const audit = await readAudit(5);
    expect(audit[0]).toMatchObject({ tool: "notion_page_create", target: `page ${id} "Plan launch"` });
    expect(JSON.stringify(audit)).not.toMatch(/Goals|Plain note/);
  });

  it("refuses bad property values in plan, without writing", async () => {
    for (const [properties, why] of [
      [{ Status: "Archived" }, /not an option of Status/],
      [{ Tags: ["Marketing"] }, /does not add options/],
      [{ Nope: 1 }, /No property "Nope"/],
      [{ Score: 2 }, /formula property, which Crossdrive does not write/],
      [{ Estimate: "three" }, /takes a number/],
      [{ Due: "next week" }, /not a date/],
      [{ Owner: ["alice@example.com"] }, /not a user id/],
      [{ Name: "Other" }, /given twice/],
    ] as const) {
      for (const dryRun of [true, false]) {
        const r = await call("notion_page_create", { account: "work", database: ID.ds, title: "x", properties, dryRun });
        expect(r.isError, JSON.stringify(properties)).toBe(true);
        expect(r.text).toMatch(why);
      }
    }
    const both = await call("notion_page_create", { account: "work", database: ID.ds, parentPage: ID.home, title: "x" });
    expect(both.text).toMatch(/exactly one of parentPage/);
    const sub = await call("notion_page_create", { account: "work", parentPage: ID.home, title: "x", properties: { Status: "Done" } });
    expect(sub.text).toMatch(/only a title/);
    expect(fake.writes()).toHaveLength(0);
    expect(await readAudit(5)).toEqual([]);
  });

  it("creates a sub-page; a dry run says what would happen and writes nothing", async () => {
    const dry = await call("notion_page_create", { account: "work", parentPage: ID.home, title: "Retro", content: "Notes", dryRun: true });
    expect(dry.json?.wouldDo).toBe(`Create page "Retro" under page "Team home" (${ID.home}) with 1 blocks.`);
    expect(fake.writes()).toHaveLength(0);
    const r = await call("notion_page_create", { account: "work", parentPage: ID.home, title: "Retro" });
    expect(fake.writes()[0]!.body).toEqual({ parent: { page_id: ID.home }, properties: { title: { title: [{ type: "text", text: { content: "Retro" } }] } } });
    expect(r.result).toMatchObject({ title: "Retro", parent: `page ${ID.home}` });
  });

  it("caps blocks per call and points to notion_blocks_append", async () => {
    const many = Array.from({ length: 101 }, (_, i) => `para ${i}`).join("\n\n");
    const r = await call("notion_page_create", { account: "work", parentPage: ID.home, title: "Big", content: many });
    expect(r.text).toMatch(/101 blocks; one call sends at most 100.*notion_blocks_append/);
    expect(fake.writes()).toHaveLength(0);
  });

  it("notion_blocks_append adds at the end or start and never edits existing blocks", async () => {
    const before = fake.blocks.get(ID.home)!.length;
    await call("notion_blocks_append", { account: "work", page: ID.home, content: "Added at end" });
    await call("notion_blocks_append", { account: "work", page: ID.home, content: "Added at start", at: "start" });
    const w = fake.writes();
    expect(w.map((x) => [x.method, x.path])).toEqual([
      ["PATCH", `/v1/blocks/${ID.home}/children`],
      ["PATCH", `/v1/blocks/${ID.home}/children`],
    ]);
    expect(w[1]!.body).toMatchObject({ position: { type: "start" } });
    const list = fake.blocks.get(ID.home)!;
    expect(list).toHaveLength(before + 2);
    expect(((list[0]!.paragraph as Obj).rich_text as Obj[])[0]!.plain_text).toBe("Added at start");
    expect((await readAudit(5)).map((e) => e.summary)).toEqual(["added 1 blocks", "added 1 blocks"]);
  });

  it("notion_page_update sends only properties, validated; sub-pages only take a title", async () => {
    const r = await call("notion_page_update", { account: "work", page: ID.row1, title: "Write the spec", properties: { Status: "Done", Notes: null, Estimate: 5 } });
    expect(r.isError, r.text).toBe(false);
    const w = fake.writes()[0]!;
    expect(Object.keys(w.body!)).toEqual(["properties"]);
    expect(w.body!.properties).toMatchObject({ Name: { title: [{ text: { content: "Write the spec" } }] }, Status: { status: { name: "Done" } }, Notes: { rich_text: [] }, Estimate: { number: 5 } });
    expect((await call("notion_page", { account: "work", page: ID.row1 })).result.properties).toMatchObject({ Name: "Write the spec", Status: "Done", Notes: "", Estimate: 5 });
    expect((await readAudit(5))[0]).toMatchObject({ target: `page ${ID.row1} "Write the spec"`, summary: "updated Name, Status, Notes, Estimate" });

    expect((await call("notion_page_update", { account: "work", page: ID.notes, properties: { Status: "Done" } })).text).toMatch(/not a database row/);
    expect((await call("notion_page_update", { account: "work", page: ID.notes })).text).toMatch(/Nothing to change/);
    expect((await call("notion_page_update", { account: "work", page: ID.row1, properties: { Status: null } })).text).toMatch(/cannot be cleared/);
    expect((await call("notion_page_update", { account: "work", page: ID.trashed, title: "x" })).text).toMatch(/in Notion's trash; restore it first/);
    expect(fake.writes()).toHaveLength(1);
  });

  it("notion_comment starts a discussion or replies in one; audit holds no text", async () => {
    await call("notion_comment", { account: "work", page: ID.home, text: "A **new** comment here" });
    await call("notion_comment", { account: "work", page: ID.home, text: "A reply in the thread", discussionId: ID.discussion });
    const w = fake.writes();
    expect(w[0]!.body).toMatchObject({ parent: { page_id: ID.home } });
    expect(w[1]!.body).toEqual({ discussion_id: ID.discussion, rich_text: [{ type: "text", text: { content: "A reply in the thread" } }] });
    expect(JSON.stringify(await readAuditAll(5))).not.toMatch(/comment here|reply in the thread/);
  });

  it("trash is Notion's restorable trash over PATCH, with the restore path named; restore undoes it", async () => {
    const dry = await call("notion_page_trash", { account: "work", page: ID.notes, dryRun: true });
    expect(dry.json?.wouldDo).toMatch(/Restore: Trash in Notion's sidebar \(Restore\), within 30 days; or notion_page_restore/);
    const r = await call("notion_page_trash", { account: "work", page: ID.notes });
    expect(r.result).toMatchObject({ id: ID.notes, inTrash: true });
    expect(fake.writes().map((x) => [x.method, x.path, x.body])).toEqual([["PATCH", `/v1/pages/${ID.notes}`, { in_trash: true }]]);
    expect(fake.requests.some((x) => x.method === "DELETE")).toBe(false);
    expect((await call("notion_page_trash", { account: "work", page: ID.notes })).text).toMatch(/already|in Notion's trash/);
    const back = await call("notion_page_restore", { account: "work", page: ID.notes });
    expect(back.result).toMatchObject({ inTrash: false, title: "Meeting notes" });
    expect((await call("notion_page_restore", { account: "work", page: ID.notes })).text).toMatch(/not in the trash/);
    const summaries = (await readAudit(5)).map((e) => e.summary);
    expect(summaries.sort()).toEqual(["moved to Notion's trash (restorable for 30 days)", "restored from Notion's trash"]);
    expect(notion.tools.find((t) => t.name === "notion_page_trash")).toMatchObject({ destructive: true });
  });

  it("write tools are refused on a read-level label before any request", async () => {
    const r = await call("notion_page_trash", { account: "client-a", page: ID.notes });
    expect(r.text).toMatch(/read only/);
    expect(fake.requests).toHaveLength(0);
  });

  it("has no tool that deletes permanently, edits blocks, uploads, shares or changes schemas", () => {
    const names = notion.tools.map((t) => t.name).join(" ");
    expect(names).not.toMatch(/delete|purge|upload|share|permission|schema|setting|block_update/);
  });
});

describe("Notion markdown-ish text", () => {
  it("converts inline marks and splits long text at 2000 characters", () => {
    expect(richInline("a **b** _c_ ~~d~~ `e` [f](https://x.example/y)")).toEqual([
      { type: "text", text: { content: "a " } },
      { type: "text", text: { content: "b" }, annotations: { bold: true } },
      { type: "text", text: { content: " " } },
      { type: "text", text: { content: "c" }, annotations: { italic: true } },
      { type: "text", text: { content: " " } },
      { type: "text", text: { content: "d" }, annotations: { strikethrough: true } },
      { type: "text", text: { content: " " } },
      { type: "text", text: { content: "e" }, annotations: { code: true } },
      { type: "text", text: { content: " " } },
      { type: "text", text: { content: "f", link: { url: "https://x.example/y" } } },
    ]);
    expect(richInline("snake_case_name stays")).toEqual([{ type: "text", text: { content: "snake_case_name stays" } }]);
    expect(richInline("x".repeat(4500)).map((r) => ((r.text as Obj).content as string).length)).toEqual([2000, 2000, 500]);
  });

  it("builds headings, quotes, dividers, numbered lists, to-dos and code", () => {
    const b = markdownToBlocks("## Two\n#### Four\n> q1\n> q2\n---\n1. a\n2. b\n- [ ] t\n```python\nprint(1)\n```\nline one\nline two");
    expect(b.map((x) => x.type)).toEqual(["heading_2", "heading_3", "quote", "divider", "numbered_list_item", "numbered_list_item", "to_do", "code", "paragraph"]);
    expect(b[2]).toMatchObject({ quote: { rich_text: [{ text: { content: "q1\nq2" } }] } });
    expect(b[6]).toMatchObject({ to_do: { checked: false } });
    expect(b[7]).toMatchObject({ code: { language: "python", rich_text: [{ text: { content: "print(1)" } }] } });
    expect(b[8]).toMatchObject({ paragraph: { rich_text: [{ text: { content: "line one\nline two" } }] } });
  });
});

describe("Notion connect", () => {
  it("verifies with /v1/users/me and records the bot and workspace names; a bad secret is refused without echoing it", async () => {
    await expect(connectTokenService(notion, new URLSearchParams({ label: "acme", token: "not-a-secret" }), "o@example.com")).rejects.toThrow(/does not look right/);
    const wrong = "ntn_" + "Z".repeat(40);
    const err = await connectTokenService(notion, new URLSearchParams({ label: "acme", token: wrong }), "o@example.com").catch((e: Error) => e.message);
    expect(err).toMatch(/401/);
    expect(err).not.toContain(wrong);
    await connectTokenService(notion, new URLSearchParams({ label: "acme", token: NOTION_TOKEN }), "o@example.com");
    expect(await getAccount("acme")).toMatchObject({ provider: "notion", mode: "read", mail: "off", service: { identity: "Crossdrive", detail: "Acme HQ" } });
    expect(fake.requests.at(-1)!.path).toBe("/v1/users/me");
  });
});
