import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminView, type AdminViewProps } from "../../app/connect/view";
import { connectedAccountRecord } from "./accounts";
import { readAudit } from "./audit";
import { jwtEnv } from "./config";
import { allServiceSetups, dashboardSummary, groupAccountsByCompany, parseGroupBy } from "./connect-dashboard";
import { csrfToken } from "./csrf";
import { byCompany, companySentence, normaliseGroup } from "./groups";
import { ADMIN_COOKIE } from "./http";
import { buildInstructions } from "./instructions";
import { issueAdminSession } from "./jwt";
import { enqueue } from "./services/outbox";
import { slack } from "./services/slack/service";
import { SLACK_USER_TOKEN } from "./services/slack/testing/fakeSlack";
import { slackMessagePost } from "./services/slack/tools-write";
import type { AccountStatus } from "./status";
import { getAccount, setStore, upsertAccount, type Account } from "./store";
import { memoryStore } from "./testing/fakeDrive";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

const { POST } = await import("../../app/connect/action/route");
const { default: OutboxPage } = await import("../../app/outbox/page");

const BASE = "http://crossdrive.test";

function status(label: string, provider: AccountStatus["provider"], group?: string): AccountStatus {
  return {
    label,
    email: `${label}@example.com`,
    provider,
    mode: provider === "google" ? "write" : "read",
    mail: provider === "google" ? "draft" : "off",
    scopes: [],
    connectedAt: "2026-11-12T10:00:00.000Z",
    ageDays: 0,
    token: { ok: true, checkedAt: "2026-11-12T10:00:00.000Z" },
    gmail: provider === "google",
    mailGranted: provider === "google",
    storage: "memory",
    ...(group ? { group } : {}),
  };
}

const ACCOUNTS = [status("acme-drive", "google", "Acme"), status("beta-li", "postiz", "Beta"), status("acme-li", "postiz", "acme"), status("misc", "github")];

describe("groups: rules and view model", () => {
  it("validates and normalises the company name", () => {
    expect(normaliseGroup("  Acme   Holdings ")).toBe("Acme Holdings");
    expect(normaliseGroup("")).toBeUndefined();
    expect(normaliseGroup("   ")).toBeUndefined();
    expect(normaliseGroup("Beta.co_2-x")).toBe("Beta.co_2-x");
    for (const bad of ["<script>", "-acme", "a".repeat(41), "Acme/Beta", "Ünïcode"]) expect(() => normaliseGroup(bad), bad).toThrow(/does not look right/);
  });

  it("groups by company case-insensitively, companies A-Z, accounts without one last", () => {
    expect(byCompany(ACCOUNTS).map((g) => [g.company, g.accounts.map((a) => a.label)])).toEqual([
      ["Acme", ["acme-drive", "acme-li"]],
      ["Beta", ["beta-li"]],
      [null, ["misc"]],
    ]);
    expect(groupAccountsByCompany(ACCOUNTS).map((g) => [g.company, g.accounts.map((a) => a.label)])).toEqual([
      ["Acme", ["acme-drive", "acme-li"]],
      ["Beta", ["beta-li"]],
      ["No company", ["misc"]],
    ]);
    const setups = allServiceSetups({});
    expect(dashboardSummary(ACCOUNTS, setups).byCompany).toEqual([
      { company: "Acme", count: 2 },
      { company: "Beta", count: 1 },
      { company: "No company", count: 1 },
    ]);
    expect(dashboardSummary([status("x", "google")], setups).byCompany).toEqual([]);
    expect(parseGroupBy("company")).toBe("company");
    expect(parseGroupBy("anything")).toBe("service");
    expect(parseGroupBy(undefined)).toBe("service");
  });

  it("names the labels per company in the MCP instructions", () => {
    expect(companySentence(ACCOUNTS)).toBe(
      "Labels by company: Acme → acme-drive, acme-li; Beta → beta-li. When the user names a company, act on its labels only (the accounts and status tools show each label's group); only the owner sets groups, on /connect.",
    );
    expect(companySentence([{ label: "x" }])).toBeNull();
    const text = buildInstructions(
      ACCOUNTS.map((a) => ({ label: a.label, provider: a.provider, mode: a.mode, mail: a.mail, ...(a.group ? { group: a.group } : {}) })),
      { full: true },
    );
    expect(text).toContain("Labels by company: Acme → acme-drive, acme-li; Beta → beta-li.");
    expect(buildInstructions([{ label: "x", provider: "google" }], { full: true })).not.toContain("Labels by company");
  });

  it("keeps the group when an account is reconnected", () => {
    const existing = { label: "acme-drive", email: "a@example.com", refresh_token: "r", connectedAt: "2026-01-01T00:00:00Z", provider: "google", mode: "read", mail: "off", group: "Acme" } as Account;
    expect(connectedAccountRecord({ label: "acme-drive", email: "a@example.com", refresh_token: "r2", scopes: ["drive"], provider: "google" }, existing).group).toBe("Acme");
    expect(connectedAccountRecord({ label: "new", email: "a@example.com", refresh_token: "r2", scopes: ["drive"], provider: "google" }, undefined).group).toBeUndefined();
  });
});

describe("/connect view", () => {
  const base: AdminViewProps = {
    email: "me@example.com",
    csrf: "t",
    accounts: ACCOUNTS,
    warnings: [],
    setups: allServiceSetups({ GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-abcdef" }),
    storage: "supabase",
    version: "1.5.0",
    mcpUrl: "https://x.example/api/mcp",
    connected: null,
    notice: null,
    error: null,
    prefill: {},
    waiting: 0,
  };
  const render = (p: Partial<AdminViewProps>) => renderToStaticMarkup(createElement(AdminView, { ...base, ...p }));

  it("has a company field on every card, a group-by toggle made of plain links, and counts per company", () => {
    const html = render({});
    for (const a of ACCOUNTS) expect(html).toContain(`id="group-${a.label}"`);
    expect(html).toContain('<input type="hidden" name="action" value="group"/>');
    expect(html).toContain('value="Acme"');
    expect(html).toContain('href="/connect?by=company"');
    expect(html).toContain('<span class="chip" aria-current="page">service</span>');
    expect(html).toMatch(/Companies<\/p><p class="tile-value">2<\/p>/);
    expect(html).toContain("Company: Acme");
  });

  it("by=company lists the accounts under each company and keeps the view after saving", () => {
    const html = render({ by: "company" });
    const order = ["Acme", "Beta", "No company"].map((c) => html.indexOf(`>${c} <span class="group-count">`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('href="/connect"');
    expect(html).toContain('<input type="hidden" name="by" value="company"/>');
  });
});

describe("/connect/action group and /outbox by company", () => {
  beforeEach(async () => {
    process.env.VAULT_ALLOWED_EMAILS = "owner@example.com,alex@example.com";
    process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 9).toString("base64");
    process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
    process.env.VAULT_BASE_URL = BASE;
    jar.clear();
    setStore(memoryStore());
    await upsertAccount({ label: "acme-chat", email: "x", refresh_token: "", connectedAt: "2026-11-01T00:00:00Z", scopes: ["slack"], provider: "slack", mode: "approve", mail: "off", secrets: { token: SLACK_USER_TOKEN }, service: { config: {}, identity: "alice" } } as Account);
  });
  afterEach(() => {
    setStore(undefined);
    delete process.env.VAULT_ALLOWED_EMAILS;
  });

  async function signIn(): Promise<string> {
    const session = await issueAdminSession(jwtEnv(), { email: "owner@example.com" });
    jar.set(ADMIN_COOKIE, session);
    return session;
  }
  const post = (session: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
    POST(
      new Request(`${BASE}/connect/action`, {
        method: "POST",
        headers: { cookie: `${ADMIN_COOKIE}=${session}`, origin: BASE, "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(form).toString(),
      }),
    );
  const csrf = (session: string) => csrfToken(session, process.env.VAULT_JWT_SECRET!);

  it("sets, changes and clears the company with the CSRF token, audited, and returns to the chosen view", async () => {
    const s = await signIn();
    const r = await post(s, { csrf: csrf(s), action: "group", label: "acme-chat", value: " Acme  Corp ", by: "company" });
    expect(r.status).toBe(303);
    // Back to the chosen view, with the changed card's group open and the page scrolled to it.
    expect(r.headers.get("location")).toBe(`${BASE}/connect?by=company&open=acme-chat&notice=${encodeURIComponent("acme-chat: company set to Acme Corp.")}#account-acme-chat`);
    expect((await getAccount("acme-chat")).group).toBe("Acme Corp");
    await post(s, { csrf: csrf(s), action: "group", label: "acme-chat", value: "" });
    expect((await getAccount("acme-chat")).group).toBeUndefined();
    expect((await readAudit(5)).map((e) => [e.tool, e.note])).toEqual([
      ["admin_group", "group removed"],
      ["admin_group", "group=Acme Corp"],
    ]);
  });

  it("refuses a bad name, a missing token, a foreign origin and a signed-out request", async () => {
    const s = await signIn();
    const bad = await post(s, { csrf: csrf(s), action: "group", label: "acme-chat", value: "<b>x</b>" });
    expect(decodeURIComponent(bad.headers.get("location")!)).toMatch(/error=The company name does not look right/);
    await post(s, { action: "group", label: "acme-chat", value: "Acme" });
    await post(s, { csrf: csrf(s), action: "group", label: "acme-chat", value: "Acme" }, { origin: "https://evil.example" });
    jar.clear();
    const out = await post("", { csrf: "x", action: "group", label: "acme-chat", value: "Acme" });
    expect(decodeURIComponent(out.headers.get("location")!)).toMatch(/Admin session expired/);
    expect((await getAccount("acme-chat")).group).toBeUndefined();
  });

  it("/outbox?by=company puts the waiting items under the account's company", async () => {
    const s = await signIn();
    await post(s, { csrf: csrf(s), action: "group", label: "acme-chat", value: "Acme" });
    await enqueue({ def: slack, tool: slackMessagePost, label: "acme-chat", args: { channel: "C1", text: "hello", format: "mrkdwn", allowBroadcast: false }, plan: { summary: "Post a message." }, requestedBy: "agent@example.com" });
    const html = renderToStaticMarkup((await OutboxPage({ searchParams: Promise.resolve({ by: "company" }) })) as ReactElement);
    expect(html).toMatch(/<h2 id="ob-c-Acme">Acme<\/h2>/);
    expect(html).toContain('<h3 id="ob-g-acme-chat">');
    const plain = renderToStaticMarkup((await OutboxPage({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect(plain).toContain('<h2 id="ob-g-acme-chat">');
    expect(plain).toContain('href="/outbox?by=company"');
  });

  it("no MCP tool can change a group", async () => {
    const { registerAllTools } = await import("./tools");
    const names: { name: string; schema: unknown }[] = [];
    registerAllTools({ registerTool: (name: string, def: { inputSchema?: unknown }) => void names.push({ name, schema: def.inputSchema }) } as never);
    for (const n of names) expect(n.name).not.toMatch(/group/);
  });
});
