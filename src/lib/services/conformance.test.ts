/**
 * Kit conformance: every service in the registry (index.ts) must pass this file unchanged. It finds each service's
 * `src/lib/services/<id>/testing/conformance.ts` by folder, so adding a service needs no edit here.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../testing/audit";
import { readAudit as readAuditAll } from "../audit";
import { buildInstructions } from "../instructions";
import { setProviderFetch, setProviderSleep } from "../providers/env";
import { accountStatus } from "../status";
import { getAccount, getStore, setStore, upsertAccount, type Account } from "../store";
import { memoryStore } from "../testing/fakeDrive";
import { registerAllTools, registerReadTools } from "../tools";
import { UNTRUSTED_SERVICE_NOTICE } from "../untrusted";
import { connectTokenService } from "./connect";
import { apiForAccount } from "./context";
import { isDeclaredReadOnlyPost, SERVICES } from "./index";
import { clearOAuthTokens } from "./oauth";
import { approveItem, dispatchDue, listOutbox, OUTBOX_TTL_MS, rejectItem } from "./outbox";
import { registerServiceTools, schedulable } from "./registrar";
import { scheduleGraceMs } from "./schedule";
import { rpcFor, setRpcOpener } from "./rpc";
import type { ConformanceFake, ServiceConformance } from "./testing/conformance";
import type { AnyToolDef, ServiceDef } from "./types";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType; annotations?: Record<string, unknown> }; handler: Handler };

function collect(register: (s: McpServer) => void): { tools: Record<string, Tool>; names: string[] } {
  const tools: Record<string, Tool> = {};
  const names: string[] = [];
  const server = { registerTool: (name: string, def: Tool["def"], handler: Handler) => void (names.push(name), (tools[name] = { def, handler })) } as unknown as McpServer;
  register(server);
  return { tools, names };
}

const CTX = { http: { authInfo: { token: "t", clientId: "test-client", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;

async function call(tools: Record<string, Tool>, name: string, args: Record<string, unknown>) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const parsed = t.def.inputSchema ? (t.def.inputSchema.parse(args) as Record<string, unknown>) : args;
  const r = await t.handler(parsed, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

const dir = import.meta.dirname;
const entries: ServiceConformance[] = [];

beforeAll(async () => {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, d.name, "testing", "conformance.ts");
    if (d.isDirectory() && existsSync(f)) entries.push(((await import(f)) as { conformance: ServiceConformance }).conformance);
  }
});

const ids = (SERVICES as readonly ServiceDef[]).map((s) => s.id);

describe("service registry", () => {
  it("every registered service ships a conformance file, and every conformance file is registered", () => {
    expect(entries.map((e) => e.service.id).sort()).toEqual([...ids].sort());
  });

  it("tool names are prefixed and unique across the whole server", () => {
    const { names } = collect((s) => {
      registerAllTools(s);
      registerServiceTools(s, { full: true });
    });
    expect(new Set(names).size).toBe(names.length);
    for (const def of SERVICES as readonly ServiceDef[]) for (const t of def.tools) expect(t.name.startsWith(`${def.id}_`), t.name).toBe(true);
  });

  it("read-only MCP tokens only ever get read-level service tools", () => {
    const { names } = collect((s) => {
      registerReadTools(s);
      registerServiceTools(s, { full: false });
    });
    for (const def of SERVICES as readonly ServiceDef[]) {
      for (const t of def.tools) expect(names.includes(t.name), t.name).toBe(t.level === "read");
    }
  });

  it("registers only the services asked for (the connected ones)", () => {
    expect(collect((s) => registerServiceTools(s, { full: true, services: [] })).names).toEqual([]);
  });
});

const ENV = { VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"), VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"), VAULT_BASE_URL: "https://crossdrive.example.com", CRON_SECRET: "conformance-cron-secret" };

describe.each(ids)("service %s", (id) => {
  let c: ServiceConformance;
  let def: ServiceDef;
  let fake: ConformanceFake;
  let requests: number;
  let sent: { method: string; url: string }[];
  let tools: Record<string, Tool>;
  let secretValues: string[];

  async function seed() {
    fake = c.fake();
    requests = 0;
    sent = [];
    setProviderFetch(((input: string | URL | Request, init?: RequestInit) => {
      requests++;
      sent.push({ method: (init?.method ?? "GET").toUpperCase(), url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url });
      return fake.fetch(input, init);
    }) as typeof fetch);
    // Transport services: every operation counts as a request; "rpc:<op>" in sent.
    const rpc = fake.rpc;
    setRpcOpener(
      rpc
        ? async (service, creds) => {
            const conn = await rpc(service, creds);
            return {
              call: (method, params) => {
                requests++;
                sent.push({ method: "RPC", url: `rpc:${method}` });
                return conn.call(method, params);
              },
              close: () => conn.close(),
            };
          }
        : undefined,
    );
    setStore(memoryStore());
    clearOAuthTokens();
    const secrets: Record<string, string> = {};
    const config: Record<string, string> = {};
    if (def.auth.kind === "token") for (const f of def.auth.fields) if (c.form[f.name] !== undefined) (f.secret ? secrets : config)[f.name] = c.form[f.name]!;
    if (c.account) {
      Object.assign(secrets, c.account.secrets);
      Object.assign(config, c.account.config);
    }
    secretValues = Object.values(secrets);
    const svc = (label: string, mode: Account["mode"]): Account => ({
      label,
      email: "someone@example.com",
      refresh_token: def.auth.kind === "oauth" ? (c.form.refresh_token ?? "") : "",
      connectedAt: "2026-11-01T00:00:00Z",
      scopes: [id],
      provider: id as Account["provider"],
      mode,
      mail: "off",
      secrets,
      service: { config, identity: "someone" },
      // Every option the service declares is on, so each option-gated tool runs here; option-off is tested below.
      ...(def.options?.length ? { options: def.options.map((o) => o.id) } : {}),
    });
    await upsertAccount(svc("svc-write", "write"));
    await upsertAccount(svc("svc-read", "read"));
    await upsertAccount(svc("svc-approve", "approve"));
    await upsertAccount({ label: "personal", email: "alex@example.com", refresh_token: "rt-g", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "write", mail: "draft" });
    await upsertAccount({ label: "db", email: "a@example.com", refresh_token: "rt-s", connectedAt: "2026-01-01T00:00:00Z", scopes: ["supabase"], provider: "supabase", mode: "write", mail: "off", supabaseOrg: { slug: "acme", name: "Acme" } });
    requests = 0;
    sent = [];
  }

  /** The kit's own OAuth refresh POSTs to the token endpoint; that is credential upkeep, not a call to the service API. */
  const isTokenRefresh = (r: { method: string; url: string }) => def.auth.kind === "oauth" && r.method === "POST" && r.url.split("?")[0] === def.auth.tokenUrl;
  /** Requests other than GET/HEAD that are not declared read-only POSTs (or the OAuth token refresh). */
  const isReadOperation = (r: { method: string; url: string }) => r.method === "RPC" && (def.transport?.read ?? []).includes(r.url.slice(4));
  const undeclaredWrites = () => sent.filter((r) => r.method !== "GET" && r.method !== "HEAD" && !isDeclaredReadOnlyPost(def, r.method, r.url) && !isTokenRefresh(r) && !isReadOperation(r));

  const noSecret = (s: string) => {
    for (const v of secretValues) expect(s.includes(v), "a credential leaked").toBe(false);
  };

  beforeEach(async () => {
    Object.assign(process.env, ENV);
    c = entries.find((e) => e.service.id === id)!;
    def = c.service;
    setProviderSleep(async () => undefined);
    await seed();
    tools = collect((s) => registerServiceTools(s, { full: true, services: [id] })).tools;
  });

  afterEach(() => {
    setProviderFetch(undefined);
    setRpcOpener(undefined);
    setProviderSleep(undefined);
    setStore(undefined);
    for (const k of Object.keys(ENV)) delete process.env[k];
  });

  it("has a valid shape, a docs file and a sample for every tool", () => {
    expect(["Files & mail", "Code", "Work tools", "Social & messaging", "Money", "Data"]).toContain(def.category);
    expect(existsSync(join(dir, "..", "..", "..", "docs", def.docs)), `docs/${def.docs}`).toBe(true);
    expect(Object.keys(c.samples).sort()).toEqual(def.tools.map((t) => t.name).sort());
    if (def.transport) expect(typeof c.fake().rpc, "a transport service's fake supplies rpc").toBe("function");
  });

  it("states honest annotations and adds dryRun to every write tool", () => {
    for (const t of def.tools) {
      const reg = tools[t.name]!;
      expect(reg.def.annotations?.readOnlyHint, t.name).toBe(t.level === "read");
      const shape = (reg.def.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
      expect("account" in shape, t.name).toBe(true);
      expect("dryRun" in shape, t.name).toBe(t.level === "write");
    }
  });

  it("refuses accounts of other providers before any request", async () => {
    for (const t of def.tools) {
      for (const other of ["personal", "db"]) {
        const r = await call(tools, t.name, { ...c.samples[t.name], account: other });
        expect(r.isError, `${t.name} on ${other}`).toBe(true);
        expect(r.text).toContain(`"${other}"`);
      }
    }
    expect(requests).toBe(0);
  });

  it("refuses every write tool on a read-level account before any request, dry run included", async () => {
    for (const t of def.tools.filter((x): x is Extract<AnyToolDef, { level: "write" }> => x.level === "write")) {
      for (const dryRun of [false, true]) {
        const r = await call(tools, t.name, { ...c.samples[t.name], account: "svc-read", dryRun });
        expect(r.isError, t.name).toBe(true);
        expect(r.text).toMatch(/read only/);
      }
    }
    expect(requests).toBe(0);
    expect(await readAudit(10)).toEqual([]);
  });

  it("refuses every option-gated write tool while its option is off, before any request, queueing nothing", async () => {
    const gated = def.tools.filter((x): x is Extract<AnyToolDef, { level: "write" }> => x.level === "write" && x.option !== undefined);
    for (const label of ["svc-write", "svc-approve"]) {
      const a = await getAccount(label, { fresh: true });
      await upsertAccount({ ...a, options: undefined });
    }
    for (const t of gated) {
      for (const [account, dryRun] of [["svc-write", false], ["svc-write", true], ["svc-approve", false]] as const) {
        const r = await call(tools, t.name, { ...c.samples[t.name], account, dryRun });
        expect(r.isError, `${t.name} on ${account}`).toBe(true);
        expect(r.text).toMatch(/option, which is off/);
      }
    }
    expect(requests).toBe(0);
    expect(await listOutbox("svc-approve")).toEqual([]);
    expect(await readAudit(10)).toEqual([]);
  });

  it("runs every read tool without writing, wraps the result as untrusted, keeps credentials out", async () => {
    for (const t of def.tools.filter((x) => x.level === "read")) {
      const r = await call(tools, t.name, { ...c.samples[t.name], account: "svc-read" });
      expect(r.isError, `${t.name}: ${r.text}`).toBe(false);
      expect(r.json?.notice).toBe(UNTRUSTED_SERVICE_NOTICE);
      noSecret(r.text);
    }
    expect(fake.writes()).toBe(0);
    expect(undeclaredWrites()).toEqual([]);
  });

  it("dry runs every write tool without writing or auditing", async () => {
    for (const t of def.tools.filter((x) => x.level === "write")) {
      const r = await call(tools, t.name, { ...c.samples[t.name], account: "svc-write", dryRun: true });
      expect(r.isError, `${t.name}: ${r.text}`).toBe(false);
      expect(r.json?.dryRun).toBe(true);
      expect(typeof r.json?.wouldDo).toBe("string");
      noSecret(r.text);
    }
    expect(fake.writes()).toBe(0);
    expect(undeclaredWrites()).toEqual([]);
    expect(await readAudit(10)).toEqual([]);
  });

  it("audits every executed write once, with service and target, and no credential or body", async () => {
    for (const t of def.tools.filter((x) => x.level === "write")) {
      await seed();
      const r = await call(tools, t.name, { ...c.samples[t.name], account: "svc-write" });
      expect(r.isError, `${t.name}: ${r.text}`).toBe(false);
      expect(r.json?.done).toBe(true);
      noSecret(r.text);
      expect(fake.writes(), t.name).toBeGreaterThan(0);
      const audit = await readAudit(10);
      expect(audit, t.name).toHaveLength(1);
      expect(audit[0]).toMatchObject({ tool: t.name, account: "svc-write", service: id, actor: "agent@example.com" });
      expect(typeof audit[0]!.target).toBe("string");
      const stored = JSON.stringify(audit[0]);
      noSecret(stored);
      for (const [k, v] of Object.entries(c.samples[t.name]!)) {
        if (["body", "content", "text", "description", "message"].includes(k) && typeof v === "string" && v.length > 12) expect(stored.includes(v), `${t.name}: ${k} in audit`).toBe(false);
      }
    }
  });

  const writeTools = () => def.tools.filter((x): x is Extract<AnyToolDef, { level: "write" }> => x.level === "write");
  const OWNER = "owner@example.com";

  /** Queue one call of `t` on the approve-level account; returns its approval id. */
  async function queue(t: AnyToolDef): Promise<string> {
    const r = await call(tools, t.name, { ...c.samples[t.name], account: "svc-approve" });
    expect(r.isError, `${t.name}: ${r.text}`).toBe(false);
    expect(r.json?.queued, t.name).toBe(true);
    expect(typeof r.json?.approvalId).toBe("string");
    expect(typeof r.json?.wouldDo).toBe("string");
    expect(typeof r.json?.expiresAt).toBe("string");
    noSecret(r.text);
    return r.json!.approvalId as string;
  }

  /** Writes a direct run of `t` on the write-level account makes against a fresh fake. */
  async function directWrites(t: AnyToolDef): Promise<number> {
    await seed();
    const r = await call(tools, t.name, { ...c.samples[t.name], account: "svc-write" });
    expect(r.isError, `${t.name}: ${r.text}`).toBe(false);
    const n = fake.writes();
    await seed();
    return n;
  }

  it("approve level: every write tool is checked and queued, nothing reaches the service, nothing is audited as done", async () => {
    for (const t of writeTools()) {
      await seed();
      const id = await queue(t);
      expect(fake.writes(), t.name).toBe(0);
      expect(undeclaredWrites()).toEqual([]);
      const rows = await listOutbox("svc-approve");
      expect(rows.map((r) => r.id)).toEqual([id]);
      expect(rows[0]).toMatchObject({ service: def.id, tool: t.name, state: "pending" });
      expect((await readAudit(10)).filter((e) => e.tool === t.name)).toEqual([]);
      const dry = await call(tools, t.name, { ...c.samples[t.name], account: "svc-approve", dryRun: true });
      expect(dry.json?.dryRun, t.name).toBe(true);
      expect(await listOutbox("svc-approve")).toHaveLength(1);
    }
  });

  it("approve level: stored items are encrypted (no argument text, no credential in the store)", async () => {
    for (const t of writeTools()) {
      await seed();
      await queue(t);
      const [row] = await listOutbox("svc-approve");
      const stored = (await getStore().read(row!.path)) ?? "";
      expect(stored.length).toBeGreaterThan(0);
      expect(() => JSON.parse(stored), "stored as plain JSON").toThrow();
      for (const v of Object.values(c.samples[t.name]!)) if (typeof v === "string" && v.length >= 8) expect(stored.includes(v), `${t.name}: argument in clear`).toBe(false);
      expect(stored.includes(t.name)).toBe(false);
      noSecret(stored);
    }
  });

  it("approve level: approving runs the call exactly once and audits it with the admin, the requester and the approval id", async () => {
    for (const t of writeTools()) {
      const expected = await directWrites(t);
      const id = await queue(t);
      const done = await approveItem("svc-approve", id, OWNER);
      expect(done.auditId).toBeTruthy();
      expect(fake.writes(), t.name).toBe(expected);
      const audit = (await readAudit(10)).filter((e) => e.tool === t.name);
      expect(audit, t.name).toHaveLength(1);
      expect(audit[0]).toMatchObject({ account: "svc-approve", service: def.id, actor: OWNER, requestedBy: "agent@example.com", approvalId: id });
      noSecret(JSON.stringify(audit[0]));
      expect(await listOutbox("svc-approve")).toEqual([]);
      await expect(approveItem("svc-approve", id, OWNER)).rejects.toThrow(/no longer waiting/);
      expect(fake.writes(), `${t.name} sent twice`).toBe(expected);
    }
  });

  it("approve level: rejecting sends nothing, and a rejected item cannot be approved", async () => {
    for (const t of writeTools()) {
      await seed();
      const id = await queue(t);
      await rejectItem("svc-approve", id, OWNER);
      await expect(approveItem("svc-approve", id, OWNER)).rejects.toThrow(/no longer waiting/);
      expect(fake.writes(), t.name).toBe(0);
      expect(undeclaredWrites()).toEqual([]);
      expect(await listOutbox("svc-approve")).toEqual([]);
      expect((await readAudit(10)).map((e) => e.tool)).toEqual(["outbox_reject"]);
    }
  });

  it("approve level: an expired item cannot be approved", async () => {
    for (const t of writeTools()) {
      await seed();
      const id = await queue(t);
      const later = new Date(Date.now() + OUTBOX_TTL_MS + 60_000);
      await expect(approveItem("svc-approve", id, OWNER, { now: later })).rejects.toThrow(/expired/);
      expect(fake.writes(), t.name).toBe(0);
      expect(await listOutbox("svc-approve")).toEqual([]);
      expect((await readAudit(10)).map((e) => e.tool)).toEqual(["outbox_expired"]);
    }
  });

  // ---- scheduled sending (schedule.ts): every publishing tool without nativeSchedule ----
  const schedTools = () => writeTools().filter((t) => schedulable(t));
  const inMinutes = (m: number) => new Date(Math.floor((Date.now() + m * 60_000) / 1000) * 1000).toISOString();
  const after = (iso: string, ms: number) => new Date(Date.parse(iso) + ms);

  async function schedule(t: AnyToolDef, account: "svc-approve" | "svc-write", sendAt: string): Promise<string> {
    const r = await call(tools, t.name, { ...c.samples[t.name], account, sendAt });
    expect(r.isError, `${t.name}: ${r.text}`).toBe(false);
    expect(r.json?.queued, t.name).toBe(true);
    expect(r.json?.scheduledFor).toBe(sendAt);
    noSecret(r.text);
    return r.json!.approvalId as string;
  }

  it("scheduled sending: sendAt is offered on exactly the publishing tools without nativeSchedule", () => {
    for (const t of def.tools) {
      const shape = (tools[t.name]!.def.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
      expect("sendAt" in shape, t.name).toBe(t.level === "write" && t.publishes === true && t.nativeSchedule !== true);
    }
  });

  it("scheduled sending (approve level): queued with zero writes, approving sends nothing, a tick before its time sends nothing, a tick after sends exactly once", async () => {
    for (const t of schedTools()) {
      const expected = await directWrites(t);
      const at = inMinutes(30);
      const id = await schedule(t, "svc-approve", at);
      expect(fake.writes(), t.name).toBe(0);
      expect((await listOutbox("svc-approve"))[0]).toMatchObject({ state: "pending", sendAt: at });
      const ok = await approveItem("svc-approve", id, OWNER);
      expect(ok.scheduledFor).toBe(at);
      expect(fake.writes(), `${t.name}: approving sent it`).toBe(0);
      expect((await listOutbox("svc-approve"))[0]).toMatchObject({ state: "scheduled" });
      await dispatchDue({ now: after(at, -60_000) });
      expect(fake.writes(), `${t.name}: an early tick sent it`).toBe(0);
      const r = await dispatchDue({ now: after(at, 60_000) });
      expect(r.sent.map((x) => x.id), `${t.name}: ${JSON.stringify(r.failed)}`).toEqual([id]);
      expect(fake.writes(), t.name).toBe(expected);
      const audit = (await readAudit(20)).filter((e) => e.tool === t.name);
      expect(audit, t.name).toHaveLength(1);
      expect(audit[0]).toMatchObject({ account: "svc-approve", actor: OWNER, requestedBy: "agent@example.com", approvalId: id, scheduledFor: at });
      noSecret(JSON.stringify(audit[0]));
      expect(await listOutbox("svc-approve")).toEqual([]);
      await dispatchDue({ now: after(at, 120_000) });
      expect(fake.writes(), `${t.name} sent twice`).toBe(expected);
    }
  });

  it("scheduled sending (write level): stored as scheduled with zero writes, sent once by the first tick after its time", async () => {
    for (const t of schedTools()) {
      const expected = await directWrites(t);
      const at = inMinutes(10);
      const id = await schedule(t, "svc-write", at);
      expect(fake.writes(), t.name).toBe(0);
      expect((await listOutbox("svc-write"))[0]).toMatchObject({ id, state: "scheduled" });
      const r = await dispatchDue({ now: after(at, 1000) });
      expect(r.sent, `${t.name}: ${JSON.stringify(r.failed)}`).toHaveLength(1);
      expect(fake.writes(), t.name).toBe(expected);
      const audit = (await readAudit(20)).filter((e) => e.tool === t.name);
      expect(audit, t.name).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor: "agent@example.com", approvalId: id, scheduledFor: at });
    }
  });

  it("scheduled sending: two overlapping ticks send once", async () => {
    for (const t of schedTools()) {
      const expected = await directWrites(t);
      const at = inMinutes(5);
      await schedule(t, "svc-write", at);
      const [a, b] = await Promise.all([dispatchDue({ now: after(at, 1000) }), dispatchDue({ now: after(at, 1000) })]);
      expect(a.sent.length + b.sent.length, t.name).toBe(1);
      expect(fake.writes(), t.name).toBe(expected);
      expect((await readAudit(20)).filter((e) => e.tool === t.name)).toHaveLength(1);
    }
  });

  it("scheduled sending: cancelling sends nothing, and a dry run with sendAt stores nothing", async () => {
    for (const t of schedTools()) {
      await seed();
      const at = inMinutes(15);
      const dry = await call(tools, t.name, { ...c.samples[t.name], account: "svc-write", sendAt: at, dryRun: true });
      expect(dry.json?.dryRun, `${t.name}: ${dry.text}`).toBe(true);
      expect(await listOutbox("svc-write")).toEqual([]);
      const id = await schedule(t, "svc-write", at);
      const r = await rejectItem("svc-write", id, OWNER);
      expect(r.cancelled).toBe(true);
      await dispatchDue({ now: after(at, 60_000) });
      expect(fake.writes(), t.name).toBe(0);
      expect(undeclaredWrites()).toEqual([]);
      expect((await readAudit(20)).map((e) => e.tool)).toContain("outbox_cancel");
    }
  });

  it("scheduled sending: a tick later than the grace period marks it missed and sends nothing; so does a time that passes before approval", async () => {
    for (const t of schedTools()) {
      await seed();
      const at = inMinutes(5);
      const id = await schedule(t, "svc-write", at);
      const r = await dispatchDue({ now: after(at, scheduleGraceMs() + 60_000) });
      expect(r.sent).toEqual([]);
      expect(r.missed.map((m) => m.id)).toEqual([id]);
      expect((await listOutbox("svc-write"))[0]).toMatchObject({ id, state: "missed" });
      const pendingId = await schedule(t, "svc-approve", at);
      await dispatchDue({ now: after(at, 1000) });
      expect((await listOutbox("svc-approve"))[0]).toMatchObject({ id: pendingId, state: "missed" });
      await expect(approveItem("svc-approve", pendingId, OWNER)).rejects.toThrow(/missed its time/);
      expect(fake.writes(), t.name).toBe(0);
    }
  });

  it("scheduled sending: refused before any request without CRON_SECRET, and for a time without an offset", async () => {
    const tool = schedTools()[0];
    if (!tool) return;
    for (const sendAt of ["2030-01-01T09:00:00", "2030-01-01 09:00"]) {
      const r = await call(tools, tool.name, { ...c.samples[tool.name], account: "svc-write", sendAt });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/offset/);
    }
    delete process.env.CRON_SECRET;
    for (const t of schedTools()) {
      for (const account of ["svc-write", "svc-approve"]) {
        const r = await call(tools, t.name, { ...c.samples[t.name], account, sendAt: inMinutes(30) });
        expect(r.isError, t.name).toBe(true);
        expect(r.text).toMatch(/CRON_SECRET/);
      }
    }
    expect(requests).toBe(0);
    expect(await listOutbox()).toEqual([]);
  });

  it("only ever reaches the service's API hosts", async () => {
    for (const t of def.tools) await call(tools, t.name, { ...c.samples[t.name], account: "svc-write", ...(t.level === "write" ? { dryRun: true } : {}) });
    const allowed = typeof def.apiHosts === "function" ? def.apiHosts((await getAccount("svc-write")).service?.config ?? {}) : def.apiHosts;
    for (const h of fake.hosts()) expect(allowed).toContain(h);
  });

  it("guarded transport: undeclared operations refused, read-only views refuse writes, revoke only at disconnect, no HTTP at all", async () => {
    if (!def.transport) return;
    const t = def.transport;
    const account = await getAccount("svc-write");
    const creds = { secrets: { ...account.secrets }, config: { ...account.service?.config } };
    const api = apiForAccount(def, account, { readOnly: false });
    await expect(api.get("https://example.com/x")).rejects.toThrow(/refusing a request/);
    const write = rpcFor(def, creds, "write")!;
    await expect(write.call("__crossdrive_undeclared__", {})).rejects.toThrow(/not declared/);
    for (const op of t.write) await expect(write.readOnlyView().call(op, {})).rejects.toThrow(/may only read/);
    for (const op of t.revoke ?? []) await expect(write.call(op, {})).rejects.toThrow(/only used when the owner disconnects/);
    await expect(rpcFor(def, creds, "read")!.call(t.write[0] ?? "__none__", {})).rejects.toThrow(/may only read|not declared/);
    await write.close();
    expect(requests).toBe(0);
  });

  it("guarded fetch: no DELETE, no other host, no plain http, read-only views refuse writes", async () => {
    if (def.transport) return;
    const account = await getAccount("svc-write");
    const api = apiForAccount(def, account, { readOnly: false });
    const base = typeof def.apiBase === "function" ? def.apiBase(account.service?.config ?? {}) : def.apiBase;
    await expect(api.request("DELETE", "/anything")).rejects.toThrow(/DELETE is not allowed/);
    await expect(api.get("https://evil.example.com/x")).rejects.toThrow(/refusing a request/);
    await expect(api.get(base.replace(/^https:/, "http:") + "/x")).rejects.toThrow(/refusing a request/);
    await expect(api.readOnlyView().post("/anything", {})).rejects.toThrow(/may only read/);
    const host = new URL(base).host;
    await expect(api.readOnlyView().post(`https://${host}/__crossdrive_undeclared__`, {})).rejects.toThrow(/may only read/);
    await expect(api.readOnlyView().put(`https://${host}/__crossdrive_undeclared__`, {})).rejects.toThrow(/may only read/);
    for (const e of def.readOnlyPosts ?? []) {
      if (!e.graphql || typeof e.path !== "string") continue;
      for (const query of ["mutation { x }", "query A { a } mutation B { b }", "subscription { s }"]) {
        await expect(api.readOnlyView().post(`https://${host}${e.path}`, { query })).rejects.toThrow(/GraphQL request was refused/);
      }
    }
    expect(requests).toBe(0);
  });

  it("connects from the /connect form at level read with mail off, and status checks it", async () => {
    if (def.auth.kind !== "token") return;
    const label = await connectTokenService(def, new URLSearchParams({ label: "fresh", ...c.form }), "owner@example.com");
    const a = await getAccount(label);
    expect(a).toMatchObject({ provider: id, mode: "read", mail: "off", refresh_token: "" });
    expect(a.secrets).toBeDefined();
    const st = await accountStatus("fresh");
    expect(st.accounts[0]?.token.ok, st.accounts[0]?.token.error).toBe(true);
    noSecret(JSON.stringify(st));
    noSecret(JSON.stringify(await readAuditAll(10)));
  });

  it("is named in the MCP instructions when connected", () => {
    expect(buildInstructions([{ label: "svc-write", provider: id as Account["provider"], mode: "write" }], { full: true })).toContain(`${id}_*`);
  });
});
