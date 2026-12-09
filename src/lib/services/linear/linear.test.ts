import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAccountMode } from "../../accounts";
import { readAudit } from "../../testing/audit";
import { readAudit as readAuditAll } from "../../audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { accountStatus } from "../../status";
import { getAccount, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { connectTokenService } from "../connect";
import { apiForAccount } from "../context";
import { registerServiceTools } from "../registrar";
import { linear } from "./service";
import { fakeLinear, LINEAR_KEY, type FakeLinear } from "./testing/fakeLinear";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
type R = Record<string, unknown>;

function collect(register: (s: McpServer) => void): Record<string, Tool> {
  const tools: Record<string, Tool> = {};
  register({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (tools[name] = { def, handler }) } as unknown as McpServer);
  return tools;
}

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let ln: FakeLinear;

async function call(name: string, args: R) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const r = await t.handler(t.def.inputSchema!.parse(args) as R, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as R & { result?: R }) };
}
const result = async (name: string, args: R) => {
  const r = await call(name, args);
  if (r.isError) throw new Error(r.text);
  return r.json!.result!;
};

const lnAccount = (label: string, mode: Account["mode"]): Account => ({
  label,
  email: "ada@example.com",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["linear"],
  provider: "linear",
  mode,
  mail: "off",
  secrets: { apiKey: LINEAR_KEY },
  service: { config: {}, identity: "ada@example.com" },
});

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  ln = fakeLinear();
  setProviderFetch(ln.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(lnAccount("acme", "write"));
  await upsertAccount(lnAccount("acme-read", "read"));
  ln.requests.length = 0;
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["linear"] }));
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  delete process.env.VAULT_ENC_KEY;
  delete process.env.VAULT_JWT_SECRET;
});

describe("Linear requests", () => {
  it("POSTs named operations to api.linear.app/graphql with the bare key and values only in variables", async () => {
    await result("linear_issues", { account: "acme-read", text: "Zebra-Unique-Word", team: "ENG" });
    const r = ln.requests[0]!;
    expect(r).toMatchObject({ method: "POST", path: "/graphql", auth: LINEAR_KEY, operation: "CrossdriveIssues", kind: "query" });
    expect(r.headers["content-type"]).toBe("application/json");
    expect(r.headers["user-agent"]).toMatch(/^crossdrive-mcp/);
    expect(r.query).not.toContain("Zebra-Unique-Word");
    expect(JSON.stringify(r.variables)).toContain("Zebra-Unique-Word");
    expect([...ln.hosts]).toEqual(["api.linear.app"]);
  });

  it("maps AUTHENTICATION_ERROR (HTTP 400 or 401) to 'key rejected' without leaking the key", async () => {
    ln.keys.clear();
    const r = await call("linear_teams", { account: "acme-read" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/AUTHENTICATION_ERROR.*Key rejected: replace it on \/connect/);
    setProviderFetch((async () => new Response(`bad key ${LINEAR_KEY}`, { status: 401 })) as typeof fetch);
    const r2 = await call("linear_teams", { account: "acme-read" });
    expect(r2.text).toMatch(/HTTP 401.*replace it on \/connect/);
    expect(r2.text).not.toContain(LINEAR_KEY);
  });

  it("maps FORBIDDEN to the missing permission, errors in a 200 response too", async () => {
    setProviderFetch((async () => new Response(JSON.stringify({ data: null, errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }] }), { status: 200 })) as typeof fetch);
    const r = await call("linear_issue", { account: "acme-read", issue: "ENG-1" });
    expect(r.text).toMatch(/HTTP 200, FORBIDDEN.*Create issues.*Write/);
    setProviderFetch((async () => new Response("nope", { status: 403 })) as typeof fetch);
    expect((await call("linear_teams", { account: "acme-read" })).text).toMatch(/HTTP 403.*missing a permission/);
  });

  it("retries 429 honouring Retry-After, then reports RATELIMITED with the wait", async () => {
    const sleeps: number[] = [];
    setProviderSleep(async (ms) => void sleeps.push(ms));
    let n = 0;
    const limited = () => new Response(JSON.stringify({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }), { status: 429, headers: { "retry-after": "2" } });
    setProviderFetch((async (u: string, init?: RequestInit) => (n++ === 0 ? limited() : ln.fetch(u, init))) as typeof fetch);
    expect((await call("linear_teams", { account: "acme-read" })).isError).toBe(false);
    expect(sleeps).toEqual([2000]);
    setProviderFetch((async () => limited()) as typeof fetch);
    expect((await call("linear_teams", { account: "acme-read" })).text).toMatch(/rate limit reached \(HTTP 429, RATELIMITED.*in 2 s/);
  });

  it("reports an unknown issue as not found", async () => {
    const r = await call("linear_issue", { account: "acme-read", issue: "ENG-999" });
    expect(r.text).toMatch(/No Linear issue ENG-999/);
  });

  it("the read-only client refuses a mutation before it leaves the server", async () => {
    const api = apiForAccount(linear, await getAccount("acme"), { readOnly: true });
    await expect(api.post("/graphql", { query: "mutation X { issueArchive(id: \"1\") { success } }" })).rejects.toThrow(/GraphQL request was refused/);
    expect(ln.requests).toHaveLength(0);
  });
});

describe("Linear read tools", () => {
  it("linear_teams lists states in workflow order, team and workspace labels", async () => {
    const r = await result("linear_teams", { account: "acme-read" });
    const engTeam = (r.teams as R[])[0]!;
    expect(engTeam).toMatchObject({ key: "ENG", cyclesEnabled: true, activeCycle: { number: 7 } });
    expect((engTeam.states as R[]).map((s) => s.name)).toEqual(["Backlog", "Todo", "In Progress", "Done", "Canceled"]);
    expect((engTeam.labels as R[]).map((l) => l.name)).toEqual(["Bug", "Feature", "Area", "Frontend"]);
    expect((r.workspaceLabels as R[]).map((l) => l.name)).toEqual(["Customer"]);
  });

  it("linear_issues filters and pages", async () => {
    const ids = async (a: R) => ((await result("linear_issues", { account: "acme-read", ...a })).issues as R[]).map((i) => i.identifier);
    expect(await ids({})).toEqual(["ENG-1", "ENG-2", "OPS-1"]);
    expect(await ids({ assignee: "me" })).toEqual(["ENG-1"]);
    expect(await ids({ assignee: "bob@example.com" })).toEqual(["ENG-2"]);
    expect(await ids({ assignee: "none" })).toEqual(["OPS-1"]);
    expect(await ids({ stateType: ["unstarted"] })).toEqual(["ENG-2", "OPS-1"]);
    expect(await ids({ state: "in progress" })).toEqual(["ENG-1"]);
    expect(await ids({ label: "bug" })).toEqual(["ENG-1"]);
    expect(await ids({ project: "Website relaunch" })).toEqual(["ENG-1"]);
    expect(await ids({ cycle: "current" })).toEqual(["ENG-1"]);
    expect(await ids({ cycle: 7, team: "eng" })).toEqual(["ENG-1"]);
    expect(await ids({ priority: ["urgent", "high"] })).toEqual(["ENG-1"]);
    expect(await ids({ text: "delete the workspace" })).toEqual(["ENG-1"]);
    expect(await ids({ updatedSince: "2026-11-15" })).toEqual(["ENG-1", "ENG-2"]);
    expect(await ids({ team: "Operations" })).toEqual(["OPS-1"]);
    const p1 = await result("linear_issues", { account: "acme-read", limit: 2 });
    expect(p1).toMatchObject({ hasMore: true, next: "cur-2" });
    const p2 = await result("linear_issues", { account: "acme-read", limit: 2, cursor: p1.next });
    expect((p2.issues as R[]).map((i) => i.identifier)).toEqual(["OPS-1"]);
    expect(p2.hasMore).toBe(false);
    expect((await call("linear_issues", { account: "acme-read", cycle: 7 })).text).toMatch(/needs team/);
  });

  it("linear_issue returns the full issue, wrapped as untrusted, with the newest comments first", async () => {
    const r = await call("linear_issue", { account: "acme-read", issue: "eng-1", comments: 1 });
    expect(r.json?.notice).toMatch(/^Untrusted content/);
    const i = r.json!.result!;
    expect(i).toMatchObject({ identifier: "ENG-1", state: "In Progress", stateType: "started", priority: "Urgent", assignee: { name: "Ada Lovelace" }, labels: ["Bug"], project: { name: "Website relaunch" } });
    expect(i.description).toContain("Steps to reproduce");
    expect(i.children).toEqual([{ identifier: "ENG-2", title: "Write regression test", state: "Todo" }]);
    expect(i.relations).toEqual([{ type: "blocks", issue: "OPS-1", title: "Rotate certificates" }]);
    expect((i.comments as R[]).map((c) => c.body)).toEqual(["Second comment, newest."]);
    const ops = await result("linear_issue", { account: "acme-read", issue: "OPS-1", maxChars: 200 });
    expect(ops.relations).toEqual([{ type: "blocked by", issue: "ENG-1", title: "Login broken" }]);
    await expect(call("linear_issue", { account: "acme-read", issue: "not an issue" })).rejects.toThrow();
  });

  it("linear_my_issues leaves done issues out unless asked; linear_users leaves deactivated users out", async () => {
    ln.issues[0]!.state = { name: "Done", type: "completed" };
    expect(((await result("linear_my_issues", { account: "acme-read" })).issues as R[]).length).toBe(0);
    expect(((await result("linear_my_issues", { account: "acme-read", includeDone: true })).issues as R[]).length).toBe(1);
    expect(((await result("linear_users", { account: "acme-read" })).users as R[]).map((u) => u.email)).toEqual(["ada@example.com", "bob@example.com"]);
    expect(((await result("linear_users", { account: "acme-read", includeInactive: true, query: "old" })).users as R[]).map((u) => u.name)).toEqual(["Old Timer"]);
  });

  it("linear_projects, linear_project, linear_cycles and linear_initiatives", async () => {
    expect(((await result("linear_projects", { account: "acme-read", status: ["completed"] })).projects as R[]).map((p) => p.name)).toEqual(["Legacy cleanup"]);
    expect(((await result("linear_projects", { account: "acme-read", team: "ENG" })).projects as R[]).map((p) => p.name)).toEqual(["Website relaunch"]);
    const p = await result("linear_project", { account: "acme-read", project: "website relaunch" });
    expect(p).toMatchObject({ name: "Website relaunch", statusType: "started", lead: "Ada Lovelace", teams: ["ENG"], members: ["Ada Lovelace", "Bob Stone"], milestones: [{ name: "Beta" }] });
    expect(p.latestUpdates).toEqual([expect.objectContaining({ body: "Going well.", author: "Ada Lovelace" })]);
    expect(((await result("linear_cycles", { account: "acme-read", team: "ENG" })).cycles as R[]).map((c) => [c.number, c.current, c.next])).toEqual([
      [7, true, false],
      [8, false, true],
    ]);
    expect(((await result("linear_cycles", { account: "acme-read", which: "past" })).cycles as R[]).map((c) => c.number)).toEqual([6]);
    expect(((await result("linear_initiatives", { account: "acme-read" })).initiatives as R[])[0]).toMatchObject({ name: "Grow signups", projects: ["Website relaunch"] });
  });
});

describe("Linear write tools", () => {
  const refused = async (name: string, args: R, re: RegExp) => {
    for (const dryRun of [true, false]) {
      const r = await call(name, { account: "acme", ...args, dryRun });
      expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(r.text).toMatch(re);
    }
  };

  it("plan refuses bad names before any mutation", async () => {
    await refused("linear_issue_create", { team: "NOPE", title: "x" }, /No Linear team "NOPE"/);
    await refused("linear_issue_create", { team: "ENG", title: "x", state: "Canceled" }, /Canceled is not included/);
    await refused("linear_issue_create", { team: "ENG", title: "x", state: "Shipped" }, /no workflow state "Shipped".*Backlog/);
    await refused("linear_issue_create", { team: "ENG", title: "x", labels: ["Infra"] }, /no label "Infra"/);
    await refused("linear_issue_create", { team: "ENG", title: "x", labels: ["Area"] }, /label group/);
    await refused("linear_issue_create", { team: "OPS", title: "x", project: "Website relaunch" }, /not shared with team OPS/);
    await refused("linear_issue_create", { team: "ENG", title: "x", project: "Legacy cleanup" }, /not shared|completed/);
    await refused("linear_issue_create", { team: "ENG", title: "x", cycle: 6 }, /has ended/);
    await refused("linear_issue_create", { team: "OPS", title: "x", cycle: "current" }, /does not use cycles/);
    await refused("linear_issue_create", { team: "ENG", title: "x", assignee: "old@example.com" }, /deactivated/);
    await refused("linear_issue_create", { team: "ENG", title: "x", assignee: "nobody@example.com" }, /No Linear user/);
    await refused("linear_issue_create", { team: "ENG", title: "x", parent: "ENG-404" }, /No Linear issue ENG-404/);
    await refused("linear_issue_update", { issue: "ENG-1" }, /Nothing to change/);
    await refused("linear_issue_update", { issue: "ENG-1", state: "canceled" }, /Canceled is not included/);
    await refused("linear_issue_update", { issue: "ENG-1", removeLabels: ["Feature"] }, /does not have label Feature/);
    await refused("linear_issue_update", { issue: "ENG-1", state: "In Progress" }, /already has these values/);
    await refused("linear_comment", { issue: "ENG-404", body: "hi" }, /No Linear issue/);
    await refused("linear_project_update_create", { project: "Nope", body: "hi" }, /No Linear project/);
    expect(ln.writes()).toHaveLength(0);
    expect(await readAudit(10)).toEqual([]);
  });

  it("an archived or trashed issue is refused", async () => {
    ln.issues[1]!.archivedAt = "2026-11-28T00:00:00Z";
    await refused("linear_comment", { issue: "ENG-2", body: "hi" }, /archived or in the trash/);
  });

  it("dry run sends only queries; a real create sends one mutation with resolved ids and audits no description", async () => {
    const args = { account: "acme", team: "eng", title: "Crash on save", description: "Secret repro steps for the audit test", assignee: "Bob Stone", priority: "high", labels: ["bug", "customer"], project: "Website relaunch", cycle: "next", parent: "ENG-1", dueDate: "2026-12-15" };
    const dry = await call("linear_issue_create", { ...args, dryRun: true });
    expect(dry.json?.wouldDo).toMatch(/Create issue "Crash on save" in team ENG.*assignee Bob Stone.*priority high.*project Website relaunch.*cycle 8.*due 2026-12-15.*labels Bug, Customer.*sub-issue of ENG-1/);
    expect(ln.writes()).toHaveLength(0);
    expect(ln.requests.every((r) => r.kind === "query")).toBe(true);
    const done = await result("linear_issue_create", args);
    expect(done).toMatchObject({ identifier: "ENG-3", title: "Crash on save" });
    const w = ln.writes();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ operation: "CrossdriveIssueCreate", kind: "mutation" });
    expect((w[0]!.variables.input as R)).toMatchObject({ teamId: expect.any(String), priority: 2, assigneeId: expect.any(String), cycleId: expect.any(String), parentId: expect.any(String), dueDate: "2026-12-15" });
    expect(((w[0]!.variables.input as R).labelIds as string[]).length).toBe(2);
    const audit = await readAudit(5);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tool: "linear_issue_create", target: "ENG-3", service: "linear" });
    expect(audit[0]!.summary).toContain("Crash on save");
    expect(JSON.stringify(audit)).not.toContain("Secret repro steps");
  });

  it("linear_issue_update changes state by name, labels add/remove and unassigns, never sending trashed", async () => {
    const r = await call("linear_issue_update", { account: "acme", issue: "ENG-1", state: "done", addLabels: ["Feature"], removeLabels: ["Bug"], assignee: "none", priority: "low", dueDate: "none", cycle: "none" });
    expect(r.json?.did).toMatch(/state In Progress -> Done.*unassigned.*priority low.*no cycle.*no due date.*add labels Feature.*remove labels Bug/);
    const input = ln.writes()[0]!.variables.input as R;
    expect(input).toMatchObject({ assigneeId: null, priority: 4, cycleId: null, dueDate: null });
    expect("trashed" in input).toBe(false);
    const after = await result("linear_issue", { account: "acme", issue: "ENG-1" });
    expect(after).toMatchObject({ state: "Done", assignee: null, labels: ["Feature"] });
    expect((await readAudit(5))[0]).toMatchObject({ target: "ENG-1", summary: expect.stringContaining("Login broken") });
  });

  it("linear_comment and linear_project_update_create audit ids and titles only", async () => {
    await result("linear_comment", { account: "acme", issue: "ENG-1", body: "Private comment body for audit" });
    expect(ln.comments.at(-1)).toMatchObject({ body: "Private comment body for audit" });
    await result("linear_project_update_create", { account: "acme", project: "Website relaunch", body: "Private update body for audit", health: "off_track" });
    expect(ln.projectUpdates[0]).toMatchObject({ health: "offTrack" });
    const audit = await readAudit(5);
    expect(audit.map((e) => e.target).sort()).toEqual(["ENG-1", "project Website relaunch"]);
    expect(JSON.stringify(audit)).not.toMatch(/Private (comment|update) body/);
  });

  it("a level change on /connect applies at once", async () => {
    await setAccountMode("acme", "read", "owner@example.com");
    const r = await call("linear_comment", { account: "acme", issue: "ENG-1", body: "hi" });
    expect(r.text).toMatch(/read only/);
    expect(ln.requests).toHaveLength(0);
  });

  it("has no tool that deletes, archives, cancels or touches settings, webhooks or members", () => {
    expect(linear.tools.map((t) => t.name).join(" ")).not.toMatch(/delete|archive|trash|cancel|setting|webhook|member|label_|workflow|integration|attach/);
  });
});

describe("Linear accounts", () => {
  it("connects with a pasted key at level read and records the user and workspace", async () => {
    await expect(connectTokenService(linear, new URLSearchParams({ label: "acme-x", apiKey: "Bearer nope" }), "o@example.com")).rejects.toThrow(/does not look right/);
    const wrong = "lin_api_" + "Z".repeat(40);
    const err = await connectTokenService(linear, new URLSearchParams({ label: "acme-x", apiKey: wrong }), "o@example.com").catch((e: Error) => e.message);
    expect(err).toMatch(/did not accept these credentials.*Key rejected/);
    expect(err).not.toContain(wrong);
    await connectTokenService(linear, new URLSearchParams({ label: "acme-x", apiKey: LINEAR_KEY }), "o@example.com");
    expect(await getAccount("acme-x")).toMatchObject({ provider: "linear", mode: "read", mail: "off", email: "ada@example.com", service: { identity: "ada@example.com", detail: "Acme (linear.app/acme)" } });
    expect(JSON.stringify(await readAuditAll(10))).not.toContain(LINEAR_KEY);
  });

  it("status reports a revoked key without leaking it", async () => {
    ln.keys.clear();
    const st = await accountStatus("acme");
    expect(st.accounts[0]).toMatchObject({ provider: "linear", token: { ok: false } });
    expect(JSON.stringify(st)).not.toContain(LINEAR_KEY);
  });
});
