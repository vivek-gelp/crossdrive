import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jwtEnv } from "./config";
import { csrfToken } from "./csrf";
import { ADMIN_COOKIE } from "./http";
import { issueAdminSession } from "./jwt";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { readAudit } from "./audit";
import { setMailFetch } from "./mail";
import { dispatchDueMail, listMailSchedules, MAIL_SCHEDULE_PREFIX } from "./mail-schedule";
import { setProviderFetch } from "./providers/env";
import { fakeOneDrive } from "./providers/testing/fakeOneDrive";
import { clearProviderTokens } from "./providers/tokens";
import { getStore, setStore } from "./store";
import { memoryStore } from "./testing/fakeDrive";
import { fakeGmail, type FakeGmail } from "./testing/fakeGmail";
import { fakeOutlook, type FakeOutlook } from "./testing/fakeOutlook";
import { registerAllTools } from "./tools";

const accounts = vi.hoisted(() => [] as Record<string, unknown>[]);
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

vi.mock("./store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./store")>();
  return {
    ...orig,
    accessTokenFor: async (a: { label: string }) => `tok-${a.label}`,
    getAccount: async (label: string) => {
      const a = accounts.find((x) => x.label === label);
      if (!a) throw new Error(`No connected account labelled "${label}"`);
      return { ...a };
    },
    loadAccounts: async () => accounts.map((a) => ({ ...a })),
    upsertAccount: async () => accounts,
  };
});

const MS = ["offline_access", "Files.ReadWrite.All", "User.Read", "Mail.ReadWrite", "Mail.Send"];
function resetAccounts() {
  accounts.splice(
    0,
    accounts.length,
    ...[
      { label: "work", email: "alex@acme.example", mail: "send", scopes: ["drive", "gmail.compose", "gmail.modify", "gmail.send"] },
      { label: "drafty", email: "kim@acme.example", mail: "draft", scopes: ["drive", "gmail.compose", "gmail.modify", "gmail.send"] },
      { label: "hotmail", email: "alex@outlook.com", provider: "microsoft", mail: "send", scopes: MS },
    ].map((a) => ({ ...a, refresh_token: `rt-${a.label}`, connectedAt: "2026-01-01T00:00:00Z" })),
  );
}

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
let tools: Record<string, Handler>;
let gmail: FakeGmail;
let outlook: FakeOutlook;

async function call(name: string, args: Record<string, unknown>) {
  const r = await tools[name]!(args, {} as ServerContext);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

const inMin = (m: number) => new Date(Date.now() + m * 60_000);
const at = (m: number) => inMin(m).toISOString().replace(/\.\d{3}Z$/, "Z");
const SECRET_BODY = "Quarterly numbers are attached, confidential body text.";

beforeEach(() => {
  process.env.VAULT_ALLOWED_EMAILS = "owner@example.com,alex@example.com";
  resetAccounts();
  process.env.CRON_SECRET = "test-cron-secret";
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.MS_CLIENT_ID = "ms-client";
  process.env.MS_CLIENT_SECRET = "ms-secret";
  delete process.env.VAULT_MAIL_ALLOWED_RECIPIENTS;
  setStore(memoryStore());
  clearProviderTokens();
  gmail = fakeGmail([
    { label: "work", email: "alex@acme.example", messages: [{ id: "m1", threadId: "t1", date: Date.UTC(2026, 10, 1), from: "Sam <sam@northwind.example>", to: ["alex@acme.example"], subject: "Plans", text: "hi", rfcMessageId: "<m1@x>" }] },
    { label: "drafty", email: "kim@acme.example", messages: [] },
  ]);
  outlook = fakeOutlook({ hotmail: [] });
  const ms = fakeOneDrive(["hotmail"]);
  const route = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.hostname === "gmail.googleapis.com") return gmail.fetchImpl(input, init);
    if (u.hostname === "graph.microsoft.com" && /^\/v1\.0\/me(\/(messages|mailFolders|outlook)|$)/.test(u.pathname)) return outlook.fetchImpl(input, init);
    return ms.fetchImpl(input, init);
  }) as typeof fetch;
  setMailFetch(route);
  setProviderFetch(route);
  tools = {};
  registerAllTools({ registerTool: (name: string, _d: unknown, h: Handler) => void (tools[name] = h) } as unknown as McpServer);
});

afterEach(() => {
  delete process.env.VAULT_ALLOWED_EMAILS;
  setMailFetch(undefined);
  setProviderFetch(undefined);
  setStore(undefined);
  delete process.env.CRON_SECRET;
  delete process.env.VAULT_MAIL_ALLOWED_RECIPIENTS;
});

async function scheduleNew(extra: Record<string, unknown> = {}) {
  const r = await call("mail_send", { account: "work", to: ["sam@northwind.example"], subject: "Numbers", body: SECRET_BODY, sendAt: at(10), ...extra });
  expect(r.isError, r.text).toBe(false);
  return r.json!;
}

describe("scheduled mail", () => {
  it("creates a real draft now, stores an encrypted row without subject or body, and sends it at its time", async () => {
    const r = await scheduleNew();
    expect(r).toMatchObject({ sent: false, scheduled: true });
    const draftId = r.draftId as string;
    expect(gmail.drafts[draftId]).toBeDefined();
    expect(gmail.sent).toHaveLength(0);

    const rows = await getStore().listPaths(MAIL_SCHEDULE_PREFIX);
    expect(rows).toHaveLength(1);
    const stored = (await getStore().read(rows[0]!)) ?? "";
    for (const s of ["Numbers", "Quarterly", "sam@northwind"]) expect(stored).not.toContain(s);

    const listed = await call("mail_scheduled", { account: "work" });
    expect(listed.json!.items).toEqual([expect.objectContaining({ scheduleId: r.scheduleId, account: "work", draftId, state: "scheduled", recipients: 1 })]);
    expect(JSON.stringify(listed.json)).not.toContain("Numbers");

    // Before its time nothing happens.
    expect((await dispatchDueMail({ now: inMin(5) })).sent).toHaveLength(0);
    const tick = await dispatchDueMail({ now: inMin(11) });
    expect(tick.sent).toEqual([expect.objectContaining({ scheduleId: r.scheduleId, account: "work", draftId })]);
    expect(gmail.sent).toHaveLength(1);
    expect(gmail.sent[0]!.headers.to).toContain("sam@northwind.example");
    expect(await listMailSchedules()).toHaveLength(0);
    // A second tick cannot send it again.
    expect((await dispatchDueMail({ now: inMin(12) })).sent).toHaveLength(0);
    expect(gmail.sent).toHaveLength(1);

    const audit = await readAudit(20);
    const send = audit.find((e) => e.tool === "mail_send");
    expect(send).toMatchObject({ account: "work", actor: "crossdrive", draftId, scheduleId: r.scheduleId, subject: "Numbers" });
    expect(send!.recipients!.join()).toContain("sam@northwind.example");
    expect(audit.map((e) => e.tool)).toEqual(expect.arrayContaining(["mail_draft", "mail_schedule", "mail_send"]));
    expect(JSON.stringify(audit)).not.toContain("Quarterly");
  });

  it("schedules an existing draft by draftId", async () => {
    const d = await call("mail_draft", { account: "work", to: ["sam@northwind.example"], subject: "Later", body: "x" });
    const r = await call("mail_send", { account: "work", draftId: d.json!.draftId, sendAt: at(30) });
    expect(r.json).toMatchObject({ scheduled: true, draftId: d.json!.draftId });
    expect((await dispatchDueMail({ now: inMin(31) })).sent).toHaveLength(1);
  });

  it("marks the row gone when the owner sent or deleted the draft, without failing loudly", async () => {
    const r = await scheduleNew();
    delete gmail.drafts[r.draftId as string];
    const tick = await dispatchDueMail({ now: inMin(11) });
    expect(tick.gone).toEqual([{ scheduleId: r.scheduleId, account: "work" }]);
    expect(tick.failed).toHaveLength(0);
    expect(gmail.sent).toHaveLength(0);
    const listed = await call("mail_scheduled", {});
    expect(listed.json!.items).toEqual([expect.objectContaining({ state: "gone" })]);
    expect((await readAudit(5)).some((e) => e.tool === "mail_schedule_gone")).toBe(true);
  });

  it("marks a row missed past the grace window and leaves the draft in place", async () => {
    const r = await scheduleNew();
    const tick = await dispatchDueMail({ now: inMin(10 + 7 * 60) });
    expect(tick.missed).toEqual([{ scheduleId: r.scheduleId, account: "work" }]);
    expect(gmail.sent).toHaveLength(0);
    expect(gmail.drafts[r.draftId as string]).toBeDefined();
    expect((await listMailSchedules())[0]!.state).toBe("missed");
  });

  it("refuses at send time when the account's mail mode changed to draft", async () => {
    const r = await scheduleNew();
    accounts.find((a) => a.label === "work")!.mail = "draft";
    const tick = await dispatchDueMail({ now: inMin(11) });
    expect(tick.failed).toEqual([expect.objectContaining({ scheduleId: r.scheduleId, error: expect.stringMatching(/may only create drafts/) })]);
    expect(gmail.sent).toHaveLength(0);
    const listed = await call("mail_scheduled", { account: "work" });
    expect(listed.json!.items).toEqual([expect.objectContaining({ state: "failed", why: expect.stringMatching(/not sent/) })]);
  });

  it("re-checks the allow-list on the draft's current recipients at send time", async () => {
    process.env.VAULT_MAIL_ALLOWED_RECIPIENTS = "@northwind.example";
    const r = await scheduleNew();
    // The owner (or an AI) changes the draft to add an outside address.
    const upd = await call("mail_draft_update", { account: "work", draftId: r.draftId, to: ["sam@northwind.example"], cc: ["eve@evil.example"], subject: "Numbers", body: "x" });
    expect(upd.isError, upd.text).toBe(false);
    const tick = await dispatchDueMail({ now: inMin(11) });
    expect(tick.failed[0]!.error).toMatch(/eve@evil\.example/);
    expect(gmail.sent).toHaveLength(0);
  });

  it("refuses at schedule time: draft mail mode, recipient not allowed, no scheduler, asDraft with sendAt", async () => {
    expect((await call("mail_send", { account: "drafty", to: ["a@b.example"], subject: "s", body: "b", sendAt: at(10) })).text).toMatch(/may only create drafts/);
    process.env.VAULT_MAIL_ALLOWED_RECIPIENTS = "@northwind.example";
    expect((await call("mail_send", { account: "work", to: ["x@other.example"], subject: "s", body: "b", sendAt: at(10) })).text).toMatch(/not in the allowed recipients/);
    delete process.env.CRON_SECRET;
    expect((await call("mail_send", { account: "work", to: ["sam@northwind.example"], subject: "s", body: "b", sendAt: at(10) })).text).toMatch(/CRON_SECRET is not set/);
    process.env.CRON_SECRET = "x";
    expect((await call("mail_send", { account: "work", to: ["sam@northwind.example"], subject: "s", body: "b", sendAt: "2026-12-01T09:00:00" })).text).toMatch(/offset/);
    expect((await call("mail_reply", { account: "work", threadId: "t1", body: "b", asDraft: true, sendAt: at(10) })).text).toMatch(/not both/);
    expect(Object.keys(gmail.drafts)).toHaveLength(0);
    expect(await listMailSchedules()).toHaveLength(0);
  });

  it("schedules replies and forwards (forward dryRun previews only)", async () => {
    const rep = await call("mail_reply", { account: "work", threadId: "t1", body: "Thanks", sendAt: at(10) });
    expect(rep.json).toMatchObject({ scheduled: true, to: ["Sam <sam@northwind.example>"] });
    const dry = await call("mail_forward", { account: "work", messageId: "m1", to: ["pat@northwind.example"], sendAt: at(20), dryRun: true });
    expect(dry.json).toMatchObject({ dryRun: true, wouldSend: false });
    expect(dry.json!.wouldScheduleFor).toBeDefined();
    const fwd = await call("mail_forward", { account: "work", messageId: "m1", to: ["pat@northwind.example"], sendAt: at(20) });
    expect(fwd.json).toMatchObject({ scheduled: true });
    expect(await listMailSchedules()).toHaveLength(2);
    const tick = await dispatchDueMail({ now: inMin(21) });
    expect(tick.sent).toHaveLength(2);
    expect(gmail.sent.map((m) => m.headers.subject).sort()).toEqual(["Fwd: Plans", "Re: Plans"]);
  });

  it("mail_unschedule removes the schedule, keeps the draft, and nothing is sent", async () => {
    const r = await scheduleNew();
    const dry = await call("mail_unschedule", { account: "work", scheduleId: r.scheduleId, dryRun: true });
    expect(dry.json).toMatchObject({ dryRun: true, wouldRemove: true, draftKept: true });
    expect(await listMailSchedules()).toHaveLength(1);
    const done = await call("mail_unschedule", { account: "work", scheduleId: r.scheduleId });
    expect(done.json).toMatchObject({ cancelled: true, draftKept: true, draftId: r.draftId });
    expect(await listMailSchedules()).toHaveLength(0);
    expect(gmail.drafts[r.draftId as string]).toBeDefined();
    expect((await dispatchDueMail({ now: inMin(11) })).sent).toHaveLength(0);
    expect(gmail.sent).toHaveLength(0);
    expect((await readAudit(5)).find((e) => e.tool === "mail_unschedule")).toMatchObject({ scheduleId: r.scheduleId, draftId: r.draftId });
    expect((await call("mail_unschedule", { account: "work", scheduleId: r.scheduleId })).text).toMatch(/No schedule/);
  });

  it("works for Outlook: schedules a draft, sends it by id, and reports a vanished draft as gone", async () => {
    const r = await call("mail_send", { account: "hotmail", to: ["sam@northwind.example"], subject: "Outlook later", body: "b", sendAt: at(10) });
    expect(r.isError, r.text).toBe(false);
    const r2 = await call("mail_send", { account: "hotmail", to: ["kim@northwind.example"], subject: "Outlook gone", body: "b", sendAt: at(10) });
    outlook.mailboxes.get("hotmail")!.delete(r2.json!.draftId as string);
    expect(outlook.sent).toHaveLength(0);
    const tick = await dispatchDueMail({ now: inMin(11) });
    expect(tick.sent).toEqual([expect.objectContaining({ scheduleId: r.json!.scheduleId, account: "hotmail" })]);
    expect(tick.gone).toEqual([{ scheduleId: r2.json!.scheduleId, account: "hotmail" }]);
    expect(outlook.sent.map((s) => s.message.subject)).toEqual(["Outlook later"]);
  });
});

describe("scheduled mail through the routes", () => {
  afterEach(() => vi.useRealTimers());

  it("the cron tick sends due mail and reports schedule ids only", async () => {
    const r = await scheduleNew();
    const { POST } = await import("../../app/api/cron/dispatch/route");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(inMin(11));
    const res = await POST(new Request("http://crossdrive.test/api/cron/dispatch", { method: "POST", headers: { authorization: "Bearer test-cron-secret" } }));
    vi.useRealTimers();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mail: { sent: { scheduleId: string }[] } };
    expect(body.mail.sent).toEqual([expect.objectContaining({ scheduleId: r.scheduleId, account: "work" })]);
    expect(JSON.stringify(body)).not.toContain("Numbers");
    expect(gmail.sent).toHaveLength(1);
  });

  it("/outbox lists scheduled mail and its Cancel schedule button removes the schedule only", async () => {
    process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 9).toString("base64");
    process.env.VAULT_BASE_URL = "http://crossdrive.test";
    const r = await scheduleNew();
    const session = await issueAdminSession(jwtEnv(), { email: "owner@example.com" });
    jar.set(ADMIN_COOKIE, session);
    const { default: OutboxPage } = await import("../../app/outbox/page");
    const html = renderToStaticMarkup((await OutboxPage({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect(html).toContain("Scheduled mail");
    expect(html).toContain("mail-cancel");
    expect(html).not.toContain("Numbers");
    const { POST } = await import("../../app/outbox/action/route");
    const form = new URLSearchParams({ csrf: csrfToken(session, process.env.VAULT_JWT_SECRET), action: "mail-cancel", label: "work", id: r.scheduleId as string });
    const res = await POST(
      new Request("http://crossdrive.test/outbox/action", {
        method: "POST",
        headers: { origin: "http://crossdrive.test", cookie: `${ADMIN_COOKIE}=${session}`, "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      }),
    );
    expect(res.status).toBe(303);
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toMatch(/Schedule removed/);
    expect(await listMailSchedules()).toHaveLength(0);
    expect(gmail.drafts[r.draftId as string]).toBeDefined();
  });
});
