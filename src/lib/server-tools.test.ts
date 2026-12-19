/**
 * Whole-server sanity: the tool list an MCP client sees with every service registered, per connected services and
 * per token scope, and the reach of the visit-counter middleware.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { config as middlewareConfig } from "../../middleware";
import { connectedServiceIds } from "./services/connect";
import { SERVICES } from "./services/index";
import { registerServiceTools } from "./services/registrar";
import type { ServiceDef } from "./services/types";
import type { Account } from "./store";
import { registerAllTools, registerReadTools } from "./tools";

function names(register: (s: McpServer) => void): string[] {
  const out: string[] = [];
  register({ registerTool: (name: string) => void out.push(name) } as unknown as McpServer);
  return out;
}

const defs = SERVICES as readonly ServiceDef[];
const SERVICES_DIR = join(__dirname, "services");
const acct = (label: string, provider: string): Account =>
  ({ label, email: "", refresh_token: "x", connectedAt: "2026-11-29T00:00:00Z", scopes: [], provider, mode: "read", mail: "off" }) as Account;

describe("tool list with every service registered", () => {
  it("has unique names and the expected total", () => {
    const core = names(registerAllTools);
    const services = names((s) => registerServiceTools(s, { full: true }));
    const all = [...core, ...services];
    expect(new Set(all).size).toBe(all.length);
    // Every service tool, plus the one kit-level outbox tool.
    expect(services).toHaveLength(defs.reduce((n, d) => n + d.tools.length, 0) + 1);
    expect(services).toContain("outbox");
    for (const d of defs) expect(services.filter((n) => n.startsWith(`${d.id}_`))).toHaveLength(d.tools.length);
    // Service prefixes never collide with core tool names.
    for (const n of core) expect(defs.some((d) => n.startsWith(`${d.id}_`))).toBe(false);
    // Every service folder is registered exactly once (derived, so adding a service never edits this test).
    const folders = readdirSync(SERVICES_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(SERVICES_DIR, e.name, "service.ts")))
      .map((e) => e.name);
    expect([...defs.map((d) => d.id)].sort()).toEqual(folders.sort());
  });

  it("registers no service tool without service accounts, and only slack_* with one Slack account", async () => {
    const googleOnly = await connectedServiceIds([acct("personal", "google"), acct("files", "dropbox"), acct("db", "supabase")]);
    expect(googleOnly).toEqual([]);
    expect(names((s) => registerServiceTools(s, { full: true, services: googleOnly }))).toEqual([]);

    const withSlack = await connectedServiceIds([acct("personal", "google"), acct("team", "slack")]);
    expect(withSlack).toEqual(["slack"]);
    const tools = names((s) => registerServiceTools(s, { full: true, services: withSlack }));
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.filter((n) => n !== "outbox").every((n) => n.startsWith("slack_"))).toBe(true);
    expect(tools).toHaveLength(defs.find((d) => d.id === "slack")!.tools.length + 1);
  });

  it("connecting one account of any single service registers exactly that service's tools plus outbox", async () => {
    for (const d of defs) {
      const ids = await connectedServiceIds([acct("personal", "google"), acct("one", d.id)]);
      expect(ids).toEqual([d.id]);
      const tools = names((s) => registerServiceTools(s, { full: true, services: ids }));
      expect(tools.sort()).toEqual([...d.tools.map((t) => t.name), "outbox"].sort());
    }
  });

  it("no MCP tool approves, rejects or decides outbox items, or changes a level or mode", () => {
    const all = [...names(registerAllTools), ...names((s) => registerServiceTools(s, { full: true }))];
    for (const n of all) expect(n, n).not.toMatch(/(^|_)(approve|approval|reject|decide|level|mode|permission_level|outbox_)/);
    expect(all.filter((n) => n.includes("outbox"))).toEqual(["outbox"]);
  });

  it("scheduled sending gives the AI no new powers: no tool cancels, sends now, dispatches or reschedules an outbox item", () => {
    const all = [...names(registerAllTools), ...names((s) => registerServiceTools(s, { full: true }))];
    for (const n of all) expect(n, n).not.toMatch(/(^|_)(cancel|sendnow|send_now|dispatch|tick|missed|cron)(_|$)/);
    // The one kit-level tool only reads: its arguments filter the listing, nothing else.
    const schemas: Record<string, unknown> = {};
    registerServiceTools({ registerTool: (name: string, def: { inputSchema?: { shape?: Record<string, unknown> } }) => void (schemas[name] = def.inputSchema?.shape) } as unknown as McpServer, { full: true });
    expect(Object.keys(schemas.outbox as Record<string, unknown>).sort()).toEqual(["account", "recent"]);
    // sendAt exists only on publishing write tools, never on read tools.
    for (const d of defs) for (const t of d.tools) if (t.level === "read") expect(JSON.stringify(Object.keys(schemas[t.name] as object))).not.toContain("sendAt");
    expect(defs.some((d) => d.tools.some((t) => t.level === "write" && t.publishes && !t.nativeSchedule)), "at least one tool can be scheduled").toBe(true);
  });

  it("a read-only MCP token never receives a write tool of any service", () => {
    const read = new Set([...names((s) => registerReadTools(s)), ...names((s) => registerServiceTools(s, { full: false }))]);
    for (const d of defs) {
      for (const t of d.tools) expect(read.has(t.name), `${t.name} (${t.level})`).toBe(t.level === "read");
    }
  });
});

describe("visit-counter middleware", () => {
  it("records only the public pages, never the MCP endpoint, admin, OAuth or health routes", async () => {
    const { pageKey } = await import("./stats");
    const literal = middlewareConfig.matcher.filter((m) => !m.includes(":"));
    expect(literal.filter((m) => pageKey(m)).sort()).toEqual(["/", "/privacy", "/setup", "/terms"]);
    // The other entries exist only for the public-site redirect; the middleware records nothing for them.
    for (const p of ["/api/mcp", "/connect", "/connect/service/slack", "/oauth/authorize", "/oauth/token", "/health", "/stats", "/api/stats", "/.well-known/oauth-authorization-server", "/outbox", "/api/hooks/whatsapp/acme", "/connect/telegramuser"]) {
      expect(pageKey(p), p).toBeNull();
    }
  });
});
