import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { registerServiceTools } from "../registrar";
import { fakeGithub, GH_TOKEN, type FakeGithub } from "./testing/fakeGithub";
import { withInsights, type FakeInsights } from "./testing/fakeGithubInsights";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let gh: FakeGithub;
let insights: FakeInsights;

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, result: r.isError ? undefined : ((JSON.parse(text) as { result: Record<string, unknown> }).result) };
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
  insights = withInsights(gh.fetch);
  setProviderFetch(insights.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(ghAccount("gh-read", "read"));
  tools = {};
  registerServiceTools({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (tools[name] = { def, handler }) } as unknown as McpServer, { full: true, services: ["github"] });
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  delete process.env.VAULT_ENC_KEY;
  delete process.env.VAULT_JWT_SECRET;
});

describe("GitHub insight tools", () => {
  it("github_traffic returns 14 days of views, clones, referrers and pages with current counts", async () => {
    const t = (await call("github_traffic", { account: "gh-read", repo: "octo/site" })).result!;
    expect(t).toMatchObject({ window: "last 14 days", per: "day", now: { stars: 3 } });
    expect(t.views).toEqual({ total: 40, uniques: 12, series: [{ date: "2026-12-01", count: 25, uniques: 7 }, { date: "2026-12-02", count: 15, uniques: 5 }] });
    expect(t.clones).toMatchObject({ total: 6, uniques: 3 });
    expect(t.referrers).toEqual([{ referrer: "glama.ai", count: 18, uniques: 6 }, { referrer: "Google", count: 9, uniques: 4 }]);
    expect(t.paths).toEqual([expect.objectContaining({ path: "/octo/site", count: 30 })]);
    const week = (await call("github_traffic", { account: "gh-read", repo: "octo/site", per: "week" })).result!;
    expect((week.views as { series: unknown[] }).series).toHaveLength(1);
    expect(gh.writes()).toHaveLength(0);
    expect(insights.requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("github_traffic names the missing permission when GitHub refuses, without leaking the token", async () => {
    insights.traffic.allowed = false;
    const r = await call("github_traffic", { account: "gh-read", repo: "octo/site" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Administration: Read/);
    expect(r.text).not.toContain(GH_TOKEN);
  });

  it("github_stargazers lists who starred and when", async () => {
    const s = (await call("github_stargazers", { account: "gh-read", repo: "octo/site" })).result!;
    expect(s.stargazers).toEqual([
      { login: "alice", starredAt: "2026-11-12T08:00:00Z", url: "https://github.com/alice" },
      { login: "carol", starredAt: "2026-11-20T09:30:00Z", url: "https://github.com/carol" },
    ]);
    const last = insights.requests[insights.requests.length - 1];
    expect(last?.headers.accept).toBe("application/vnd.github.star+json");
  });
});
