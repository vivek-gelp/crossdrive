import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectedAccountRecord, disconnectAccount, setAccountMode, setAccountOptions } from "../../accounts";
import { readAudit } from "../../testing/audit";
import { readAudit as readAuditAll } from "../../audit";
import { buildInstructions } from "../../instructions";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { accountStatus } from "../../status";
import { getAccount, loadAccounts, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { registerAllTools } from "../../tools";
import { connectedServiceIds, connectTokenService } from "../connect";
import { apiForAccount } from "../context";
import { registerServiceTools } from "../registrar";
import { github } from "./service";
import { approveItem, listOutbox } from "../outbox";
import { DOCS_HEAD, fakeGithub, GH_TOKEN, type FakeGithub } from "./testing/fakeGithub";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };

function collect(register: (s: McpServer) => void): Record<string, Tool> {
  const tools: Record<string, Tool> = {};
  register({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (tools[name] = { def, handler }) } as unknown as McpServer);
  return tools;
}

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let gh: FakeGithub;

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown> & { result?: Record<string, unknown> }) };
}

const ghAccount = (label: string, mode: Account["mode"]): Account => ({
  label,
  email: "octocat",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["fine-grained"],
  provider: "github",
  mode,
  mail: "off",
  secrets: { token: GH_TOKEN },
  service: { config: {}, identity: "octocat" },
});

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  gh = fakeGithub();
  setProviderFetch(gh.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(ghAccount("gh-work", "write"));
  await upsertAccount(ghAccount("gh-read", "read"));
  await upsertAccount({ label: "personal", email: "alex@example.com", refresh_token: "rt-g", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "write", mail: "draft" });
  gh.requests.length = 0;
  tools = collect((s) => {
    registerAllTools(s);
    registerServiceTools(s, { full: true, services: ["github"] });
  });
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  delete process.env.VAULT_ENC_KEY;
  delete process.env.VAULT_JWT_SECRET;
});

describe("GitHub requests", () => {
  it("sends the API version, a generic User-Agent and the bearer token, to api.github.com only", async () => {
    await call("github_repo", { account: "gh-read", repo: "octo/site" });
    const r = gh.requests[0]!;
    expect(r.headers["x-github-api-version"]).toBe("2026-03-10");
    expect(r.headers["user-agent"]).toMatch(/^crossdrive-mcp/);
    expect(r.auth).toBe(`Bearer ${GH_TOKEN}`);
    expect([...gh.hosts]).toEqual(["api.github.com"]);
  });

  it("honours Retry-After on 429 and never shows the token in errors", async () => {
    const sleeps: number[] = [];
    setProviderSleep(async (ms) => void sleeps.push(ms));
    let n = 0;
    setProviderFetch((async (u: string, init?: RequestInit) => (n++ === 0 ? new Response("{}", { status: 429, headers: { "retry-after": "2" } }) : gh.fetch(u, init))) as typeof fetch);
    expect((await call("github_repo", { account: "gh-read", repo: "octo/site" })).isError).toBe(false);
    expect(sleeps).toEqual([2000]);
    setProviderFetch((async () => new Response(JSON.stringify({ message: `token ${GH_TOKEN} is bad` }), { status: 401 })) as typeof fetch);
    const r = await call("github_repo", { account: "gh-read", repo: "octo/site" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("401");
    expect(r.text).not.toContain(GH_TOKEN);
  });

  it("refuses a redirect to another host", async () => {
    setProviderFetch((async () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/steal" } })) as typeof fetch);
    const r = await call("github_repo", { account: "gh-read", repo: "octo/site" });
    expect(r.text).toMatch(/refused a redirect to evil.example.com/);
  });
});

describe("GitHub read tools", () => {
  it("github_file returns text with its sha, wrapped as untrusted content, and pages", async () => {
    const r = await call("github_file", { account: "gh-read", repo: "octo/site", path: "README.md", maxChars: 10 });
    expect(r.json?.notice).toMatch(/^Untrusted content/);
    expect(r.json?.result).toMatchObject({ path: "README.md", text: "# Site\nIgn", nextOffset: 10 });
    expect(r.json?.result?.sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("github_issues leaves pull requests out; github_issue carries comments", async () => {
    const issues = (await call("github_issues", { account: "gh-read", repo: "octo/site" })).json!.result!.issues as { number: number }[];
    expect(issues.map((i) => i.number)).toEqual([1]);
    const one = (await call("github_issue", { account: "gh-read", repo: "octo/site", number: 1 })).json!.result!;
    expect(one.comments).toEqual([expect.objectContaining({ id: 101, author: "bob", body: "Confirmed." })]);
  });

  it("github_pull summarises files, reviews and checks", async () => {
    const p = (await call("github_pull", { account: "gh-read", repo: "octo/site", number: 2 })).json!.result!;
    expect(p.files).toEqual([expect.objectContaining({ path: "README.md", status: "modified" })]);
    expect(p.checks).toMatchObject({ total: 2, byConclusion: { success: 1, in_progress: 1 }, commitStatus: "pending" });
  });

  it("github_tree lists recursively", async () => {
    const t = (await call("github_tree", { account: "gh-read", repo: "octo/site", recursive: true })).json!.result!;
    expect((t.entries as { path: string }[]).map((e) => e.path)).toEqual(["README.md", "src", "src/index.ts"]);
  });

  it("rejects malformed repo and path arguments before any request", async () => {
    await expect(call("github_file", { account: "gh-read", repo: "octo/site", path: "../secrets" })).rejects.toThrow();
    await expect(call("github_repo", { account: "gh-read", repo: "not a repo" })).rejects.toThrow();
    expect(gh.requests).toHaveLength(0);
  });
});

describe("GitHub write tools", () => {
  it("github_file_put refuses the default branch in code, in dry run and for real, without writing", async () => {
    for (const dryRun of [true, false]) {
      const r = await call("github_file_put", { account: "gh-work", repo: "octo/site", branch: "main", path: "a.md", content: "x", message: "m", dryRun });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/default branch/);
    }
    expect(gh.writes()).toHaveLength(0);
    expect(await readAudit(5)).toEqual([]);
  });

  it("github_file_put creates, then updates only with the current sha", async () => {
    const created = await call("github_file_put", { account: "gh-work", repo: "octo/site", branch: "docs", path: "notes/a.md", content: "one", message: "Add a" });
    expect(created.json?.result).toMatchObject({ created: true });
    const again = await call("github_file_put", { account: "gh-work", repo: "octo/site", branch: "docs", path: "notes/a.md", content: "two", message: "Edit a" });
    expect(again.text).toMatch(/pass its current sha/);
    const read = (await call("github_file", { account: "gh-work", repo: "octo/site", path: "notes/a.md", ref: "docs" })).json!.result!;
    const stale = await call("github_file_put", { account: "gh-work", repo: "octo/site", branch: "docs", path: "notes/a.md", content: "two", message: "Edit a", sha: "0".repeat(40) });
    expect(stale.text).toMatch(/changed on docs/);
    const updated = await call("github_file_put", { account: "gh-work", repo: "octo/site", branch: "docs", path: "notes/a.md", content: "two", message: "Edit a", sha: read.sha });
    expect(updated.json?.result).toMatchObject({ created: false });
    expect(gh.repos.get("octo/site")!.files.get("main")!.has("notes/a.md")).toBe(false);
    const audit = await readAudit(5);
    expect(audit.map((e) => e.target)).toEqual(["octo/site@docs:notes/a.md", "octo/site@docs:notes/a.md"]);
  });

  it("github_branch_create never moves an existing branch", async () => {
    const r = await call("github_branch_create", { account: "gh-work", repo: "octo/site", branch: "docs" });
    expect(r.text).toMatch(/already exists/);
    expect(gh.writes()).toHaveLength(0);
    const ok = await call("github_branch_create", { account: "gh-work", repo: "octo/site", branch: "feat", from: "docs" });
    expect(ok.json?.result).toMatchObject({ branch: "feat", sha: gh.repos.get("octo/site")!.branches.get("docs") });
  });

  it("github_pull_create opens a draft by default; github_issue_update closes reversibly", async () => {
    const p = await call("github_pull_create", { account: "gh-work", repo: "octo/site", head: "docs", title: "Docs" });
    expect(gh.writes()[0]?.body).toMatchObject({ draft: true, base: "main", head: "docs" });
    expect(p.json?.result).toMatchObject({ draft: true });
    await call("github_issue_update", { account: "gh-work", repo: "octo/site", number: 1, state: "closed" });
    await call("github_issue_update", { account: "gh-work", repo: "octo/site", number: 1, state: "open" });
    expect(gh.repos.get("octo/site")!.issues[0]!.state).toBe("open");
  });

  it("a level change on /connect applies at once", async () => {
    await setAccountMode("gh-work", "read", "owner@example.com");
    const r = await call("github_comment", { account: "gh-work", repo: "octo/site", number: 1, body: "hi" });
    expect(r.text).toMatch(/read only/);
    expect(gh.requests).toHaveLength(0);
  });

  it("has no tool that deletes, force-pushes or touches settings or secrets; merging, releases and Actions need an option", () => {
    const names = github.tools.map((t) => t.name).join(" ");
    expect(names).not.toMatch(/delete|force|setting|secret|remove/);
    for (const t of github.tools) {
      if (/merge|release_|workflow_(start|rerun|stop)|repo_create/.test(t.name)) expect(t.level === "write" && t.option, t.name).toBeTruthy();
    }
  });
});

describe("GitHub options (owner-chosen extra abilities)", () => {
  const merge = { account: "gh-work", repo: "octo/site", number: 2, sha: DOCS_HEAD, method: "squash" };

  it("every option starts off: option tools and option-gated arguments are refused before any request", async () => {
    for (const [tool, args] of [
      ["github_pull_merge", merge],
      ["github_release_create", { account: "gh-work", repo: "octo/site", tag: "v2.0.0" }],
      ["github_workflow_start", { account: "gh-work", repo: "octo/site", workflow: "ci.yml", ref: "main" }],
      ["github_pull_review", { account: "gh-work", repo: "octo/site", number: 2, event: "APPROVE", sha: DOCS_HEAD }],
      ["github_files_put", { account: "gh-work", repo: "octo/site", branch: "main", message: "m", files: [{ path: "a.md", content: "x" }] }],
      ["github_repo_create", { account: "gh-work", name: "new-site" }],
    ] as const) {
      for (const dryRun of [true, false]) {
        const r = await call(tool, { ...args, dryRun });
        expect(r.isError, tool).toBe(true);
        expect(r.text, tool).toMatch(/option, which is off for gh-work/);
      }
    }
    expect(gh.writes()).toHaveLength(0);
    expect(await readAudit(5)).toEqual([]);
  });

  it("the owner turns options on and off on /connect; each change is audited and applies at once", async () => {
    await expect(setAccountOptions("gh-work", ["merge", "teleport"], "owner@example.com")).rejects.toThrow(/no option "teleport"/);
    await expect(setAccountOptions("personal", ["merge"], "owner@example.com")).rejects.toThrow(/no options/);
    const a = await setAccountOptions("gh-work", ["actions", "merge", "merge"], "owner@example.com");
    expect(a.options).toEqual(["merge", "actions"]);
    const ok = await call("github_pull_merge", merge);
    expect(ok.json?.done).toBe(true);
    expect(gh.writes().at(-1)).toMatchObject({ method: "PUT", path: "/repos/octo/site/pulls/2/merge", body: { sha: DOCS_HEAD, merge_method: "squash" } });
    await setAccountOptions("gh-work", [], "owner@example.com");
    expect((await getAccount("gh-work", { fresh: true })).options).toBeUndefined();
    const off = await call("github_workflow_rerun", { account: "gh-work", repo: "octo/site", runId: 10 });
    expect(off.text).toMatch(/off for gh-work/);
    const notes = (await readAuditAll(20)).filter((e) => e.tool === "admin_options").map((e) => e.note);
    expect(notes).toEqual(expect.arrayContaining(["options=merge,actions", "options none"]));
  });

  it("an option does not lift the level: a read-only label still refuses, an approve label still queues", async () => {
    await upsertAccount({ ...ghAccount("gh-read", "read"), options: ["merge"] });
    expect((await call("github_pull_merge", { ...merge, account: "gh-read" })).text).toMatch(/read only/);
    await upsertAccount({ ...ghAccount("gh-ask", "approve"), options: ["merge"] });
    const q = await call("github_pull_merge", { ...merge, account: "gh-ask" });
    expect(q.json?.queued).toBe(true);
    expect(gh.writes()).toHaveLength(0);
  });

  it("an approval is refused when the owner turned the option off after queueing", async () => {
    await upsertAccount({ ...ghAccount("gh-ask", "approve"), options: ["merge"] });
    const q = await call("github_pull_merge", { ...merge, account: "gh-ask" });
    await setAccountOptions("gh-ask", [], "owner@example.com");
    const [row] = await listOutbox("gh-ask");
    await expect(approveItem("gh-ask", row!.id, "owner@example.com")).rejects.toThrow(/off for gh-ask/);
    expect(q.json?.queued).toBe(true);
    expect(gh.writes()).toHaveLength(0);
  });

  it("merging refuses a stale head sha, a draft and an already merged pull request", async () => {
    await setAccountOptions("gh-work", ["merge"], "owner@example.com");
    const stale = await call("github_pull_merge", { ...merge, sha: "a".repeat(40) });
    expect(stale.text).toMatch(/has new commits/);
    expect((await call("github_pull_merge", merge)).json?.done).toBe(true);
    expect((await call("github_pull_merge", merge)).text).toMatch(/already merged/);
  });

  it("approving a review needs the merge option; COMMENT does not", async () => {
    const c = await call("github_pull_review", { account: "gh-work", repo: "octo/site", number: 2, event: "COMMENT", sha: DOCS_HEAD, body: "Looks fine" });
    expect(c.json?.done).toBe(true);
    await setAccountOptions("gh-work", ["merge"], "owner@example.com");
    const ap = await call("github_pull_review", { account: "gh-work", repo: "octo/site", number: 2, event: "APPROVE", sha: DOCS_HEAD });
    expect(ap.json?.result).toMatchObject({ state: "APPROVED" });
  });

  it("commit to the default branch: refused without the option, one commit with it; files are never removed", async () => {
    const files = [{ path: "notes/new.md", content: "new" }, { path: "README.md", content: "# Site v2\n" }];
    expect((await call("github_files_put", { account: "gh-work", repo: "octo/site", branch: "main", message: "Two files", files })).text).toMatch(/default branch/);
    expect((await call("github_file_put", { account: "gh-work", repo: "octo/site", branch: "main", path: "x.md", content: "x", message: "m" })).text).toMatch(/default branch/);
    await setAccountOptions("gh-work", ["default-branch"], "owner@example.com");
    const dry = await call("github_files_put", { account: "gh-work", repo: "octo/site", branch: "main", message: "Two files", files, dryRun: true });
    expect(dry.json?.wouldDo).toMatch(/2 file\(s\): 1 new, 1 updated.*default branch main/);
    const r = await call("github_files_put", { account: "gh-work", repo: "octo/site", branch: "main", message: "Two files", files });
    expect(r.json?.done).toBe(true);
    const main = gh.repos.get("octo/site")!.files.get("main")!;
    expect([...main.keys()].sort()).toEqual(["README.md", "notes/new.md", "src/index.ts"]);
    expect(main.get("README.md")!.content).toBe("# Site v2\n");
    expect(gh.writes().at(-1)).toMatchObject({ method: "PATCH", body: { force: false } });
    const moved = await call("github_files_put", { account: "gh-work", repo: "octo/site", branch: "main", message: "m", files, expectHead: "b".repeat(40) });
    expect(moved.text).toMatch(/moved/);
  });

  it("creating a repository: private with a first commit by default, for the user or an organisation; never replaces one", async () => {
    await setAccountOptions("gh-work", ["create-repos"], "owner@example.com");
    const dry = await call("github_repo_create", { account: "gh-work", name: "new-site", description: "A new site", dryRun: true });
    expect(dry.json?.wouldDo).toMatch(/Create private repository octocat\/new-site with a README on main/);
    expect(gh.writes()).toHaveLength(0);
    const r = await call("github_repo_create", { account: "gh-work", name: "new-site", description: "A new site" });
    expect(r.json?.done).toBe(true);
    expect(r.json?.result).toMatchObject({ repo: "octocat/new-site", private: true, defaultBranch: "main" });
    expect(gh.writes().at(-1)).toMatchObject({ method: "POST", path: "/user/repos", body: { name: "new-site", description: "A new site", private: true, auto_init: true } });
    expect((await call("github_repo_create", { account: "gh-work", name: "new-site" })).text).toMatch(/already exists/);
    expect((await call("github_repo_create", { account: "gh-work", name: "site", owner: "octo", private: false, autoInit: false })).text).toMatch(/already exists/);
    const org = await call("github_repo_create", { account: "gh-work", name: "tools", owner: "octo", private: false, autoInit: false });
    expect(org.json?.result).toMatchObject({ repo: "octo/tools", private: false });
    expect(gh.writes().at(-1)).toMatchObject({ method: "POST", path: "/orgs/octo/repos", body: { name: "tools", private: false, auto_init: false } });
    expect((await call("github_repo_create", { account: "gh-work", name: "x", owner: "nobody-org" })).text).toMatch(/not an organisation/);
    const [entry] = (await readAuditAll(5)).filter((e) => e.tool === "github_repo_create");
    expect(entry).toBeDefined();
  });

  it("the MCP instructions name each label's options; a reconnect keeps them", async () => {
    await setAccountOptions("gh-work", ["merge", "releases"], "owner@example.com");
    const text = buildInstructions(await loadAccounts(true), { full: true });
    expect(text).toContain("gh-work (read and write; options: Merge and approve pull requests, Releases and tags)");
    const again = connectedAccountRecord({ label: "gh-work", email: "octocat", refresh_token: "", scopes: ["fine-grained"], provider: "github" }, await getAccount("gh-work", { fresh: true }));
    expect(again.options).toEqual(["merge", "releases"]);
  });
});

describe("GitHub accounts", () => {
  it("other tools refuse a GitHub label with a pointer to github_*", async () => {
    for (const [tool, args] of [
      ["list", { account: "gh-work" }],
      ["cloud_list", { path: "gh-work:/" }],
      ["mail_search", { account: "gh-work", query: "x" }],
      ["supabase_projects", { account: "gh-work" }],
    ] as const) {
      const r = await call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toMatch(/GitHub account.*github_\*/);
    }
  });

  it("connects with a pasted token at level read; refuses a bad token without echoing it; reconnect keeps the level", async () => {
    await expect(connectTokenService(github, new URLSearchParams({ label: "gh-x", token: "not-a-token" }), "o@example.com")).rejects.toThrow(/does not look right/);
    const wrong = "github_pat_" + "Z".repeat(40);
    const err = await connectTokenService(github, new URLSearchParams({ label: "gh-x", token: wrong }), "o@example.com").catch((e: Error) => e.message);
    expect(err).toMatch(/did not accept these credentials.*401/);
    expect(err).not.toContain(wrong);
    expect((await loadAccounts(true)).some((a) => a.label === "gh-x")).toBe(false);

    await connectTokenService(github, new URLSearchParams({ label: "gh-x", token: GH_TOKEN }), "o@example.com");
    expect(await getAccount("gh-x")).toMatchObject({ provider: "github", mode: "read", mail: "off", email: "octocat", service: { identity: "octocat", detail: "Octo Cat" } });
    await expect(connectTokenService(github, new URLSearchParams({ label: "gh-x", token: GH_TOKEN }), "o@example.com")).rejects.toThrow(/already connected/);
    await setAccountMode("gh-x", "write", "o@example.com");
    await connectTokenService(github, new URLSearchParams({ label: "gh-x", token: GH_TOKEN, reconnect: "1" }), "o@example.com");
    expect((await getAccount("gh-x")).mode).toBe("write");
    await expect(connectTokenService(github, new URLSearchParams({ label: "personal", token: GH_TOKEN, reconnect: "1" }), "o@example.com")).rejects.toThrow(/already used by a Google Drive account/);
    expect(JSON.stringify(await readAuditAll(10))).not.toContain(GH_TOKEN);
  });

  it("status reports a revoked token without leaking it; disconnect removes the credential", async () => {
    gh.tokens.clear();
    const st = await accountStatus("gh-work");
    expect(st.accounts[0]).toMatchObject({ provider: "github", identity: "octocat", token: { ok: false } });
    expect(JSON.stringify(st)).not.toContain(GH_TOKEN);
    const r = await disconnectAccount("gh-work", "o@example.com");
    expect(r.revoked).toBe(false);
    expect((await loadAccounts(true)).map((a) => a.label)).not.toContain("gh-work");
  });

  it("only connected services get tools; instructions name the labels and levels", async () => {
    expect(await connectedServiceIds()).toEqual(["github"]);
    await disconnectAccount("gh-work", "o");
    await disconnectAccount("gh-read", "o");
    expect(await connectedServiceIds()).toEqual([]);
    const ins = buildInstructions([ghAccount("gh-work", "write"), ghAccount("gh-read", "read")], { full: true });
    expect(ins).toContain("GitHub (beta): gh-work (read and write), gh-read (read only)");
    expect(buildInstructions([ghAccount("gh-read", "read")], { full: false })).not.toContain("dryRun=true; nothing deletes");
  });

  it("the guarded client attaches the credential only for api.github.com", async () => {
    const api = apiForAccount(github, await getAccount("gh-work"), { readOnly: true });
    await expect(api.get("https://uploads.github.com/x")).rejects.toThrow(/refusing/);
    expect(gh.requests).toHaveLength(0);
  });
});
