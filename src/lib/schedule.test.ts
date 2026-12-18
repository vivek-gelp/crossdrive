/**
 * Scheduled sending: sendAt parsing, availability, the dispatcher route (auth, 404 without CRON_SECRET, budget), the
 * timer's health on /health, /setup and /outbox, cancel / send now on /outbox, and what the outbox tool shows.
 * The per-service guarantees (zero writes until the time, exactly once after it) are in services/conformance.test.ts.
 */
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAudit } from "./audit";
import { csrfToken } from "./csrf";
import { ADMIN_COOKIE } from "./http";
import { jwtEnv } from "./config";
import { issueAdminSession } from "./jwt";
import { setProviderFetch, setProviderSleep } from "./providers/env";
import { approveItem, dispatchDue, listOutbox, outboxOverview, pendingCount, rejectAll } from "./services/outbox";
import { OUTBOX_TOOL, registerServiceTools } from "./services/registrar";
import { lastTick, parseSendAt, recordTick, scheduleGraceMs, schedulerHealth, schedulingProblem } from "./services/schedule";
import { fakeTelegram, TELEGRAM_TOKEN, type FakeTelegram } from "./services/telegram/testing/fakeTelegram";
import { setStore, upsertAccount, type Account, type TextStore } from "./store";
import { memoryStore } from "./testing/fakeDrive";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
  headers: async () => new Headers({ host: "crossdrive.test" }),
}));

const { POST: dispatchPost, GET: dispatchGet } = await import("../../app/api/cron/dispatch/route");
const { default: OutboxPage } = await import("../../app/outbox/page");
const { POST: outboxAction } = await import("../../app/outbox/action/route");
const { GET: health } = await import("../../app/health/route");

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType; description?: string }; handler: Handler };
const CTX = { http: { authInfo: { token: "t", clientId: "client-1", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
const OWNER = "owner@example.com";
const BASE = "http://crossdrive.test";
const SECRET = "test-cron-secret-value";
let tools: Record<string, Tool>;
let tg: FakeTelegram;

function collect(register: (s: McpServer) => void): Record<string, Tool> {
  const reg: Record<string, Tool> = {};
  register({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer);
  return reg;
}
async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}
const acct = (label: string, mode: Account["mode"]): Account => ({
  label,
  email: "acmebot",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["telegram"],
  provider: "telegram",
  mode,
  mail: "off",
  secrets: { token: TELEGRAM_TOKEN },
  service: { config: {}, identity: "acmebot" },
});
const inMinutes = (m: number) => new Date(Math.floor((Date.now() + m * 60_000) / 1000) * 1000).toISOString();
const posts = () => tg.requests.filter((r) => r.method === "sendmessage").length;
const cron = (auth?: string, method = "POST") => new Request(`${BASE}/api/cron/dispatch`, { method, headers: auth ? { authorization: auth } : {} });

async function schedulePost(account: string, sendAt: string, text = "Launch post for tomorrow morning") {
  const r = await call("telegram_message_send", { account, chat: "@acmenews", text, sendAt });
  expect(r.isError, r.text).toBe(false);
  return r.json!;
}

beforeEach(async () => {
  process.env.VAULT_ALLOWED_EMAILS = "owner@example.com,alex@example.com";
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  process.env.VAULT_BASE_URL = BASE;
  process.env.CRON_SECRET = SECRET;
  jar.clear();
  setStore(memoryStore());
  tg = fakeTelegram();
  setProviderFetch(tg.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(acct("acme", "approve"));
  await upsertAccount(acct("direct", "write"));
  tg.requests.length = 0;
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["slack", "telegram"] }));
});
afterEach(() => {
  delete process.env.VAULT_ALLOWED_EMAILS;
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  delete process.env.CRON_SECRET;
  delete process.env.VAULT_SCHEDULE_GRACE_HOURS;
});

describe("sendAt", () => {
  const now = new Date("2026-11-30T10:00:00Z");
  it("needs an explicit offset and keeps the value as given", () => {
    expect(parseSendAt("2026-12-01T09:30:00+05:30", now)).toEqual({ at: "2026-12-01T04:00:00.000Z", given: "2026-12-01T09:30:00+05:30", offset: "+05:30" });
    expect(parseSendAt("2026-11-30T10:05Z", now).at).toBe("2026-11-30T10:05:00.000Z");
    for (const v of ["2026-12-01T09:30:00", "2026-12-01", "tomorrow 9am", "2026-12-01T09:30:00 +05:30", "1764567000"]) expect(() => parseSendAt(v, now), v).toThrow(/offset/);
    expect(() => parseSendAt("2026-13-01T09:30:00Z", now)).toThrow(/not a valid/);
    expect(() => parseSendAt("2026-12-01T09:30:00+15:00", now)).toThrow(/offset/);
  });
  it("is at least 2 minutes and at most 60 days ahead", () => {
    expect(() => parseSendAt("2026-11-30T10:01:00Z", now)).toThrow(/2 minutes/);
    expect(() => parseSendAt("2026-11-30T09:00:00Z", now)).toThrow(/2 minutes/);
    expect(parseSendAt("2026-11-30T10:02:00Z", now).at).toBe("2026-11-30T10:02:00.000Z");
    expect(() => parseSendAt("2027-02-01T10:00:00Z", now)).toThrow(/60 days/);
  });
  it("grace defaults to 6 hours and follows CROSSDRIVE_SCHEDULE_GRACE_HOURS", () => {
    expect(scheduleGraceMs({})).toBe(6 * 3_600_000);
    expect(scheduleGraceMs({ CROSSDRIVE_SCHEDULE_GRACE_HOURS: "2" })).toBe(2 * 3_600_000);
    expect(scheduleGraceMs({ CROSSDRIVE_SCHEDULE_GRACE_HOURS: "nonsense" })).toBe(6 * 3_600_000);
    expect(scheduleGraceMs({ CROSSDRIVE_SCHEDULE_GRACE_HOURS: "500" })).toBe(72 * 3_600_000);
  });
  it("is off on Blob and without CRON_SECRET, with the way out", () => {
    expect(schedulingProblem("blob", { CRON_SECRET: "x" })).toMatch(/Vercel Blob.*Supabase/);
    expect(schedulingProblem("supabase", {})).toMatch(/CRON_SECRET.*\/setup/);
    expect(schedulingProblem("supabase", { CRON_SECRET: "x" })).toBeNull();
    expect(schedulingProblem("memory", { CRON_SECRET: "x" })).toBeNull();
  });
});

describe("the dispatcher route", () => {
  it("does not exist without CRON_SECRET and refuses a wrong bearer", async () => {
    delete process.env.CRON_SECRET;
    expect((await dispatchPost(cron(`Bearer ${SECRET}`))).status).toBe(404);
    process.env.CRON_SECRET = SECRET;
    expect((await dispatchPost(cron())).status).toBe(401);
    expect((await dispatchPost(cron("Bearer wrong"))).status).toBe(401);
    expect((await dispatchPost(cron(SECRET))).status).toBe(401);
    expect(await lastTick()).toBeUndefined();
  });

  it("answers 503 on a Blob store without listing anything", async () => {
    const listed: string[] = [];
    const blob: TextStore = { kind: "blob", read: async () => null, write: async () => undefined, listPaths: async (p) => (listed.push(p), []) };
    setStore(blob);
    const r = await dispatchPost(cron(`Bearer ${SECRET}`));
    expect(r.status).toBe(503);
    expect(listed).toEqual([]);
  });

  it("sends due items (POST and GET), records the heartbeat, returns ids and counts only", async () => {
    const q = await schedulePost("direct", inMinutes(3), "Secret launch text nobody should see in a response");
    const early = await dispatchGet(cron(`Bearer ${SECRET}`, "GET"));
    expect(early.status).toBe(200);
    expect(((await early.json()) as { sent: unknown[] }).sent).toEqual([]);
    expect(posts()).toBe(0);
    expect((await lastTick())?.sent).toBe(0);
    const r = await dispatchDue({ now: new Date(Date.now() + 4 * 60_000) });
    expect(r.sent.map((s) => s.id)).toEqual([q.approvalId]);
    expect(posts()).toBe(1);
    const body = JSON.stringify(await (await dispatchPost(cron(`Bearer ${SECRET}`))).json());
    expect(body).not.toContain("Secret launch");
  });

  it("stops taking new items when the time budget is used and leaves the rest for the next tick", async () => {
    for (let i = 0; i < 3; i++) await schedulePost("direct", inMinutes(3 + i));
    let t = 0;
    const r = await dispatchDue({ now: new Date(Date.now() + 10 * 60_000), budgetMs: 1500, clock: () => (t += 1000) });
    expect(r.sent).toHaveLength(1);
    expect(r.remaining).toBe(2);
    expect(posts()).toBe(1);
    const next = await dispatchDue({ now: new Date(Date.now() + 10 * 60_000) });
    expect(next.sent).toHaveLength(2);
    expect(posts()).toBe(3);
  });

  it("re-reads the account at its time: back at read only, the item fails and nothing is sent", async () => {
    const at = inMinutes(3);
    const q = await schedulePost("direct", at);
    await upsertAccount(acct("direct", "read"));
    const r = await dispatchDue({ now: new Date(Date.parse(at) + 1000) });
    expect(r.failed.map((f) => f.id)).toEqual([q.approvalId]);
    expect(posts()).toBe(0);
    expect((await listOutbox("direct"))[0]).toMatchObject({ state: "failed" });
  });

  it("an item pre-approved on a write-level account goes back to the owner when the level is lowered to approve", async () => {
    const at = inMinutes(3);
    const q = await schedulePost("direct", at);
    await upsertAccount(acct("direct", "approve"));
    const r = await dispatchDue({ now: new Date(Date.parse(at) + 1000) });
    expect(r.sent).toEqual([]);
    expect(posts()).toBe(0);
    const row = (await listOutbox("direct"))[0]!;
    expect(row).toMatchObject({ id: q.approvalId, state: "pending" });
    expect(row.sendAt).toBeUndefined();
    expect((await readAudit(5)).map((e) => e.tool)).toContain("outbox_held");
    // A later tick does nothing more; the owner's approval sends it once.
    await dispatchDue({ now: new Date(Date.parse(at) + 60_000) });
    expect(posts()).toBe(0);
    await approveItem("direct", q.approvalId as string, OWNER);
    expect(posts()).toBe(1);
  });

  it("an item the owner approved for its time is still sent on an approve-level account, also when the owner is the requester", async () => {
    const at = inMinutes(30);
    const q = await schedulePost("acme", at);
    await approveItem("acme", q.approvalId as string, "agent@example.com");
    const r = await dispatchDue({ now: new Date(Date.parse(at) + 1000) });
    expect(r.sent.map((s) => s.id)).toEqual([q.approvalId]);
    expect(posts()).toBe(1);
  });

  it("the oldest due item goes first", async () => {
    const late = await schedulePost("direct", inMinutes(9), "second");
    const early = await schedulePost("direct", inMinutes(4), "first");
    const r = await dispatchDue({ now: new Date(Date.now() + 10 * 60_000) });
    expect(r.sent.map((s) => s.id)).toEqual([early.approvalId, late.approvalId]);
  });
});

describe("timer health", () => {
  it("off without CRON_SECRET; ok while ticking; stalled when items wait and no tick for 20 minutes", async () => {
    delete process.env.CRON_SECRET;
    expect((await schedulerHealth()).state).toBe("off");
    process.env.CRON_SECRET = SECRET;
    expect((await schedulerHealth()).state).toBe("ok");
    await schedulePost("direct", inMinutes(30));
    expect((await schedulerHealth()).state).toBe("stalled");
    await recordTick({ at: new Date().toISOString(), sent: 0, failed: 0, missed: 0 });
    expect((await schedulerHealth()).state).toBe("ok");
    expect((await schedulerHealth(new Date(Date.now() + 21 * 60_000))).state).toBe("stalled");
    const h = (await (await health()).json()) as { scheduler: string };
    expect(h.scheduler).toBe("ok");
  });
});

describe("outbox and the outbox tool", () => {
  it("the tool lists scheduled items with their time but no content, and there is still no tool that decides", async () => {
    const at = inMinutes(30);
    await schedulePost("direct", at, "Confidential product teaser text");
    await schedulePost("acme", at, "Another confidential product teaser");
    const r = await call(OUTBOX_TOOL, { recent: 10 });
    const items = r.json!.items as { state: string; scheduledFor?: string }[];
    expect(items.map((i) => i.state).sort()).toEqual(["pending", "scheduled"]);
    expect(items.every((i) => i.scheduledFor === at)).toBe(true);
    expect(r.text).not.toContain("Confidential");
    const shape = (tools[OUTBOX_TOOL]!.def.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    expect(Object.keys(shape).sort()).toEqual(["account", "recent"]);
    expect(Object.keys(tools).filter((n) => /cancel|send_?now|dispatch|approve/.test(n))).toEqual([]);
  });

  it("scheduled items do not count as waiting for the owner and survive reject-all; they do not expire", async () => {
    await schedulePost("direct", inMinutes(30));
    const q = await call("telegram_message_send", { account: "direct", chat: "@acmenews", text: "x" });
    expect(q.json?.done).toBe(true);
    expect(await pendingCount()).toBe(0);
    expect(await rejectAll("direct", OWNER)).toBe(0);
    expect(await listOutbox("direct")).toHaveLength(1);
    expect((await listOutbox("direct"))[0]!.state).toBe("scheduled");
  });

  it("an approve-level item with a time is approved for that time, can be cancelled until then, and a missed one is sent only with Send now", async () => {
    const at = inMinutes(30);
    const q = await schedulePost("acme", at);
    expect(q.state).toBe("pending");
    expect(String(q.note)).toMatch(/Approving does not send/);
    const a = await approveItem("acme", q.approvalId as string, OWNER);
    expect(a.scheduledFor).toBe(at);
    await expect(approveItem("acme", q.approvalId as string, OWNER)).rejects.toThrow(/already approved/);
    expect(posts()).toBe(0);
    expect((await readAudit(5)).map((e) => e.tool)).toContain("outbox_scheduled");
    // Late beyond the grace: missed, nothing sent; Send now sends it once.
    await dispatchDue({ now: new Date(Date.parse(at) + scheduleGraceMs() + 1000) });
    expect((await listOutbox("acme"))[0]).toMatchObject({ state: "missed" });
    await expect(approveItem("acme", q.approvalId as string, OWNER)).rejects.toThrow(/Send now/);
    const sent = await approveItem("acme", q.approvalId as string, OWNER, { sendNow: true });
    expect(sent.auditId).toBeTruthy();
    expect(posts()).toBe(1);
    expect(await listOutbox("acme")).toEqual([]);
  });

  it("/outbox shows waiting, scheduled and missed items with the time in UTC and the offset, and the stalled banner", async () => {
    const session = await issueAdminSession(jwtEnv(), { email: OWNER });
    jar.set(ADMIN_COOKIE, session);
    await schedulePost("acme", "2030-01-01T09:30:00+05:30".replace("2030-01-01", inMinutes(60 * 24).slice(0, 10)));
    await schedulePost("direct", inMinutes(45));
    const html = renderToStaticMarkup((await OutboxPage({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect(html).toContain("Scheduled");
    expect(html).toContain("Goes out at");
    expect(html).toContain("offset +05:30");
    expect(html).toContain("UTC");
    expect(html).toContain("Approve for");
    expect(html).toContain("The scheduling timer has stopped");
    expect(html).not.toContain("Reject all");
    expect(html).toContain("approved by");
    expect(html.match(/Scheduled<\/span>/g)?.length ?? 0).toBe(1);
    // Cancel through the action route.
    const [row] = await listOutbox("direct");
    const form = new URLSearchParams({ csrf: csrfToken(session, process.env.VAULT_JWT_SECRET!), action: "reject", label: "direct", id: row!.id });
    const res = await outboxAction(new Request(`${BASE}/outbox/action`, { method: "POST", body: form.toString(), headers: { origin: BASE, cookie: `${ADMIN_COOKIE}=${session}`, "content-type": "application/x-www-form-urlencoded" } }));
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toMatch(/Cancelled; nothing was sent/);
    expect(await listOutbox("direct")).toEqual([]);
  });

  it("outboxOverview reports a late item as missed without changing the store", async () => {
    const at = inMinutes(5);
    await schedulePost("acme", at);
    const items = await outboxOverview({}, new Date(Date.parse(at) + 1000));
    expect(items[0]!.state).toBe("missed");
    expect((await listOutbox("acme"))[0]!.state).toBe("pending");
  });
});
