import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { readAudit } from "./audit";
import { FOLDER_MIME } from "./drive";
import { setMailFetch } from "./mail";
import { renderTemplate, setMergeClock } from "./mail-merge";
import { dispatchDueMail, listMailSchedules } from "./mail-schedule";
import { setProviderFetch } from "./providers/env";
import { fakeOneDrive } from "./providers/testing/fakeOneDrive";
import { clearProviderTokens } from "./providers/tokens";
import { SHEET_MIME } from "./sheets";
import { setStore } from "./store";
import { fakeDrive, memoryStore } from "./testing/fakeDrive";
import { fakeGmail, type FakeGmail } from "./testing/fakeGmail";
import { fakeOffice, type FakeOffice } from "./testing/fakeOffice";
import { fakeOutlook, type FakeOutlook } from "./testing/fakeOutlook";
import { registerAllTools, setDriveFetch } from "./tools";

const accounts = vi.hoisted(() => [] as Record<string, unknown>[]);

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

const WORK = "alex@acme.example";
const GOOGLE = ["drive", "gmail.compose", "gmail.modify", "gmail.send"];
const MS = ["offline_access", "Files.ReadWrite.All", "User.Read", "Mail.ReadWrite", "Mail.Send"];

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
let tools: Record<string, Handler>;
let gmail: FakeGmail;
let outlook: FakeOutlook;
let office: FakeOffice;
let failSendAfter: number | undefined;

async function call(name: string, args: Record<string, unknown>) {
  const r = await tools[name]!(args, {} as ServerContext);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

const ROWS = [
  ["Email", "Name", "Company", "Status"],
  ["ann@northwind.example", "Ann", "Northwind <b>&", ""],
  ["bob@contoso.example", "", "Contoso", ""],
  ["not-an-address", "Cat", "X", ""],
  ["ANN@northwind.example", "Ann again", "Northwind", ""],
  ["", "", "", ""],
  ["dan@northwind.example", "Dan", "Fabrikam", ""],
];

const inMin = (m: number) => new Date(Date.now() + m * 60_000);
const at = (m: number) => inMin(m).toISOString().replace(/\.\d{3}Z$/, "Z");

beforeEach(() => {
  accounts.splice(
    0,
    accounts.length,
    ...[
      { label: "work", email: WORK, mail: "send", scopes: GOOGLE },
      { label: "drafty", email: "kim@acme.example", mail: "draft", scopes: GOOGLE },
      { label: "hotmail", email: "alex@outlook.com", provider: "microsoft", mail: "send", scopes: MS },
    ].map((a) => ({ ...a, refresh_token: `rt-${a.label}`, connectedAt: "2026-01-01T00:00:00Z" })),
  );
  process.env.CRON_SECRET = "test-cron-secret";
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.MS_CLIENT_ID = "ms-client";
  process.env.MS_CLIENT_SECRET = "ms-secret";
  delete process.env.VAULT_MAIL_ALLOWED_RECIPIENTS;
  delete process.env.VAULT_MERGE_DAILY_CAP;
  failSendAfter = undefined;
  setStore(memoryStore());
  clearProviderTokens();
  const own = [{ emailAddress: WORK }];
  const drive = fakeDrive([{ label: "work", email: WORK }, { label: "drafty", email: "kim@acme.example" }], {
    root: { id: "root", name: "My Drive", mimeType: FOLDER_MIME, owners: own },
    list: { id: "list", name: "Customers", mimeType: SHEET_MIME, parents: ["root"], owners: own },
    team: { id: "team", name: "Team list", mimeType: SHEET_MIME, owners: [{ emailAddress: "team@acme.example" }], perms: { [WORK]: "reader" }, sharedWithMe: true },
  });
  office = fakeOffice(drive, [{ label: "work", email: WORK }]);
  office.sheets.list = { tabs: [{ sheetId: 0, title: "Leads", rows: ROWS.map((r) => [...r]) }] };
  office.sheets.team = { tabs: [{ sheetId: 0, title: "T", rows: [["email", "status"], ["ann@northwind.example", ""]] }] };
  setDriveFetch(office.fetchImpl);
  gmail = fakeGmail([
    { label: "work", email: WORK, messages: [] },
    { label: "drafty", email: "kim@acme.example", messages: [] },
  ]);
  outlook = fakeOutlook({ hotmail: [] });
  const ms = fakeOneDrive(["hotmail"]);
  let sends = 0;
  const route = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.hostname === "gmail.googleapis.com") {
      if (u.pathname.endsWith("/messages/send") && failSendAfter !== undefined && ++sends > failSendAfter) {
        return new Response(JSON.stringify({ error: { code: 429, message: "User-rate limit exceeded" } }), { status: 429, headers: { "Content-Type": "application/json" } });
      }
      return gmail.fetchImpl(input, init);
    }
    if (u.hostname === "graph.microsoft.com" && /^\/v1\.0\/me(\/(messages|mailFolders|outlook)|$)/.test(u.pathname)) return outlook.fetchImpl(input, init);
    return ms.fetchImpl(input, init);
  }) as typeof fetch;
  setMailFetch(route);
  setProviderFetch(route);
  tools = {};
  registerAllTools({ registerTool: (name: string, _d: unknown, h: Handler) => void (tools[name] = h) } as unknown as McpServer);
});

afterEach(() => {
  setMailFetch(undefined);
  setProviderFetch(undefined);
  setDriveFetch(undefined);
  setStore(undefined);
  setMergeClock(undefined);
  delete process.env.CRON_SECRET;
  delete process.env.VAULT_MAIL_ALLOWED_RECIPIENTS;
  delete process.env.VAULT_MERGE_DAILY_CAP;
});

const BASE = {
  account: "work",
  sheet: { fileId: "list" },
  subject: "Hello {{name|there}}\r\nBcc: x@evil.example",
  body: "Dear {{Name|customer}}, about {{company}}.",
  html: "<p>Dear {{name|customer}} at <b>{{company}}</b></p>",
};

describe("renderTemplate", () => {
  it("matches columns case-insensitively, applies fallbacks, escapes html and strips line breaks from the subject", () => {
    const row = { name: "A<b>", company: "" };
    expect(renderTemplate("{{ NAME }} / {{company|n/a}}", row, "text")).toBe("A<b> / n/a");
    expect(renderTemplate("<i>{{name}}</i>", row, "html")).toBe("<i>A&lt;b&gt;</i>");
    expect(renderTemplate("Hi {{name}}\r\nX: y", row, "subject")).toBe("Hi A<b> X: y");
  });
});

describe("mail_merge", () => {
  it("refuses rows whose address smuggles a list or a header", async () => {
    office.sheets.list = {
      tabs: [
        {
          sheetId: 0,
          title: "Leads",
          rows: [
            ["Email", "Name"],
            ["evil@x.example, <ann@northwind.example>", "A"],
            ["x\r\nBcc: evil@x.example\r\nX: <bob@contoso.example>", "B"],
            ["Evil, Inc <dan@northwind.example>", "C"],
            ['"Doe, Jo" <jo@northwind.example>', "D"],
          ],
        },
      ],
    };
    const r = await call("mail_merge", BASE);
    expect(r.isError, r.text).toBe(false);
    const problems = r.json!.problems as { row: number; problems: string[] }[];
    expect(problems.map((p) => p.row)).toEqual([1, 2, 3]);
    for (const p of problems) expect(p.problems[0]).toMatch(/invalid email/);
  });

  it("dryRun is the default: row count, three previews, per-row problems, and nothing written", async () => {
    const r = await call("mail_merge", BASE);
    expect(r.isError, r.text).toBe(false);
    const j = r.json!;
    expect(j).toMatchObject({ dryRun: true, deliver: "draft", rowCount: 6, ok: true, wouldWrite: 3 });
    expect(j.columns).toEqual(["Email", "Name", "Company", "Status"]);
    const problems = j.problems as { row: number; problems: string[] }[];
    expect(problems.map((p) => p.row)).toEqual([3, 4]);
    expect(problems[0]!.problems[0]).toMatch(/invalid email/);
    expect(problems[1]!.problems[0]).toMatch(/duplicate email \(same as row 1\)/);
    const previews = j.previews as { row: number; to: string; subject: string; preview: string }[];
    expect(previews).toHaveLength(3);
    expect(previews[0]).toMatchObject({ row: 1, to: "ann@northwind.example", subject: "Hello Ann Bcc: x@evil.example" });
    expect(previews[0]!.preview).toBe("Dear Ann, about Northwind <b>&.");
    expect(previews[1]!.subject).toBe("Hello there Bcc: x@evil.example");
    expect(Object.keys(gmail.drafts)).toHaveLength(0);
    expect(await readAudit(5)).toHaveLength(0);
  });

  it("reports unknown placeholders with the available columns, and refuses to run with them", async () => {
    const dry = await call("mail_merge", { ...BASE, body: "Hi {{firstname}} {{name}}" });
    expect(dry.json).toMatchObject({ ok: false });
    expect((dry.json!.templateProblems as string[])[0]).toMatch(/\{\{firstname\}\}.*Available columns: Email, Name, Company, Status/);
    const run = await call("mail_merge", { ...BASE, body: "Hi {{firstname}}", dryRun: false });
    expect(run.isError).toBe(true);
    expect(run.text).toMatch(/Unknown placeholder \{\{firstname\}\}/);
    expect(Object.keys(gmail.drafts)).toHaveLength(0);
  });

  it("drafts one message per row, each to its own recipient, html-escaped values; audit has no row values or bodies", async () => {
    const r = await call("mail_merge", { ...BASE, dryRun: false });
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ deliver: "draft", drafted: 3, skipped: 2, failed: 0, done: true });
    const drafts = Object.values(gmail.drafts);
    expect(drafts.map((d) => d.headers.to)).toEqual(["ann@northwind.example", "bob@contoso.example", "dan@northwind.example"]);
    expect(drafts.every((d) => !d.headers.cc && !d.headers.bcc)).toBe(true);
    expect(drafts[0]!.headers.subject).toBe("Hello Ann Bcc: x@evil.example");
    expect(drafts[0]!.html).toContain("Northwind &lt;b&gt;&amp;");
    expect(drafts[0]!.html).not.toContain("Northwind <b>&");
    const audit = await readAudit(20);
    const perMessage = audit.filter((e) => e.tool === "mail_draft");
    expect(perMessage).toHaveLength(3);
    expect(perMessage.every((e) => e.subject === BASE.subject && e.mergeId === r.json!.mergeId)).toBe(true);
    const summary = audit.find((e) => e.tool === "mail_merge")!;
    expect(summary).toMatchObject({ account: "work", fileId: "list", done: true });
    expect(summary.summary).toMatch(/3 drafted.*2 skipped/);
    const dump = JSON.stringify(audit);
    for (const value of ["Ann again", "Fabrikam", "Dear Ann", "Contoso"]) expect(dump).not.toContain(value);
  });

  it("send mode applies the allow-list per row and refuses accounts in draft mode", async () => {
    process.env.VAULT_MAIL_ALLOWED_RECIPIENTS = "@northwind.example";
    const dry = await call("mail_merge", { ...BASE, deliver: "send" });
    expect((dry.json!.problems as { row: number; problems: string[] }[]).find((p) => p.row === 2)!.problems[0]).toMatch(/not an allowed recipient: bob@contoso\.example/);
    const r = await call("mail_merge", { ...BASE, deliver: "send", dryRun: false });
    expect(r.json).toMatchObject({ sent: 2, skipped: 3 });
    expect(gmail.sent.map((m) => m.headers.to)).toEqual(["ann@northwind.example", "dan@northwind.example"]);
    expect((await readAudit(20)).filter((e) => e.tool === "mail_send")).toHaveLength(2);
    const refused = await call("mail_merge", { ...BASE, account: "drafty", sheet: { fileId: "list", account: "work" }, deliver: "send", dryRun: false });
    expect(refused.text).toMatch(/may only create drafts/);
    const drafts = await call("mail_merge", { ...BASE, account: "drafty", sheet: { fileId: "list", account: "work" }, dryRun: false });
    expect(drafts.json).toMatchObject({ drafted: 3 });
  });

  it("stops at the daily cap and resumes from resume.startRow", async () => {
    process.env.VAULT_MERGE_DAILY_CAP = "2";
    const rows = Array.from({ length: 4 }, (_, i) => ({ email: `p${i}@northwind.example`, name: `P${i}` }));
    const dry = await call("mail_merge", { account: "work", rows, subject: "Hi {{name}}", body: "x", deliver: "send" });
    expect(dry.json!.dailyCap).toMatchObject({ cap: 2, usedByMerges: 0, remaining: 2 });
    const first = await call("mail_merge", { account: "work", rows, subject: "Hi {{name}}", body: "x", deliver: "send", dryRun: false });
    expect(first.json).toMatchObject({ sent: 2, done: false, resume: { startRow: 3 } });
    expect(first.json!.stoppedBy).toMatch(/daily merge cap of 2/);
    const again = await call("mail_merge", { account: "work", rows, subject: "Hi {{name}}", body: "x", deliver: "send", dryRun: false, startRow: 3 });
    expect(again.json).toMatchObject({ sent: 0, done: false, resume: { startRow: 3 } });
    expect(gmail.sent).toHaveLength(2);
    process.env.VAULT_MERGE_DAILY_CAP = "10";
    const rest = await call("mail_merge", { account: "work", rows, subject: "Hi {{name}}", body: "x", deliver: "send", dryRun: false, startRow: 3 });
    expect(rest.json).toMatchObject({ sent: 2, done: true });
    expect(gmail.sent.map((m) => m.headers.to)).toEqual(["p0@northwind.example", "p1@northwind.example", "p2@northwind.example", "p3@northwind.example"]);
  });

  it("stops on the provider's 429 and on the time budget, returning resume", async () => {
    failSendAfter = 1;
    const rows = Array.from({ length: 3 }, (_, i) => ({ email: `q${i}@northwind.example` }));
    const r = await call("mail_merge", { account: "work", rows, subject: "s", body: "b", deliver: "send", dryRun: false });
    expect(r.json).toMatchObject({ sent: 1, failed: 0, done: false, resume: { startRow: 2 } });
    expect(r.json!.stoppedBy).toMatch(/rate or quota limit/);
    failSendAfter = undefined;
    let t = 0;
    setMergeClock(() => (t += 30_000));
    const slow = await call("mail_merge", { account: "work", rows, subject: "s", body: "b", dryRun: false });
    expect(slow.json).toMatchObject({ drafted: 1, done: false, resume: { startRow: 2 } });
    expect(slow.json!.stoppedBy).toMatch(/time budget/);
  });

  it("trackColumn writes each row's status back, skips done rows on a re-run, and dryRun writes nothing", async () => {
    const dry = await call("mail_merge", { ...BASE, trackColumn: "status" });
    expect(dry.json!.trackColumn).toMatchObject({ letter: "D" });
    expect(office.log.filter((l) => l.method === "PUT")).toHaveLength(0);
    const r = await call("mail_merge", { ...BASE, trackColumn: "Status", dryRun: false });
    expect(r.json!.trackColumn).toMatchObject({ cells: 5 });
    const col = office.sheets.list!.tabs[0]!.rows.slice(1).map((row) => row[3]);
    expect(col[0]).toBe("drafted");
    expect(col[1]).toBe("drafted");
    expect(String(col[2])).toMatch(/^error: invalid email/);
    expect(String(col[3])).toMatch(/^error: duplicate email/);
    expect(col[4]).toBe("");
    expect(col[5]).toBe("drafted");
    const again = await call("mail_merge", { ...BASE, trackColumn: "Status", dryRun: false });
    expect(again.json).toMatchObject({ drafted: 0, alreadyDone: 3 });
    expect(Object.keys(gmail.drafts)).toHaveLength(3);
    // A sheet the account cannot edit cannot be tracked.
    const ro = await call("mail_merge", { ...BASE, sheet: { fileId: "team" }, trackColumn: "status", dryRun: false });
    expect(ro.isError).toBe(true);
    expect(ro.text).toMatch(/trackColumn: work cannot write Team list/);
  });

  it("schedule mode creates spaced drafts with schedules that the dispatcher sends; audit keeps the template", async () => {
    const rows = [{ email: "a1@northwind.example", name: "A1" }, { email: "a2@northwind.example", name: "A2" }];
    const r = await call("mail_merge", { account: "work", rows, subject: "Hi {{name}}", body: "b", deliver: "schedule", sendAt: at(10), spacingSeconds: 120, dryRun: false });
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ scheduled: 2, done: true });
    const times = (r.json!.results as { sendAt: string }[]).map((x) => Date.parse(x.sendAt));
    expect(times[1]! - times[0]!).toBe(120_000);
    expect(await listMailSchedules("work")).toHaveLength(2);
    expect(gmail.sent).toHaveLength(0);
    const first = await dispatchDueMail({ now: inMin(11) });
    expect(first.sent).toHaveLength(1);
    const second = await dispatchDueMail({ now: inMin(13) });
    expect(second.sent).toHaveLength(1);
    expect(gmail.sent.map((m) => m.headers.subject)).toEqual(["Hi A1", "Hi A2"]);
    const sends = (await readAudit(30)).filter((e) => e.tool === "mail_send");
    expect(sends.every((e) => e.subject === `(mail merge ${r.json!.mergeId})` && e.mergeId === r.json!.mergeId)).toBe(true);
    expect(JSON.stringify(await readAudit(30))).not.toContain("Hi A1");
    expect((await call("mail_merge", { account: "work", rows, subject: "s", body: "b", deliver: "schedule" })).text).toMatch(/needs sendAt/);
  });

  it("works on Outlook accounts with inline rows (draft and send)", async () => {
    const rows = [{ email: "o1@northwind.example", name: "O1" }, { email: "o2@northwind.example", name: "O2" }];
    const d = await call("mail_merge", { account: "hotmail", rows, subject: "Hi {{name}}", html: "<p>{{name}}</p>", dryRun: false });
    expect(d.json).toMatchObject({ drafted: 2 });
    const box = [...outlook.mailboxes.get("hotmail")!.values()];
    expect(box.filter((m) => m.isDraft).map((m) => m.subject).sort()).toEqual(["Hi O1", "Hi O2"]);
    const s = await call("mail_merge", { account: "hotmail", rows, subject: "Hi {{name}}", body: "b", deliver: "send", dryRun: false });
    expect(s.json).toMatchObject({ sent: 2 });
    expect(outlook.sent.map((x) => x.message.to)).toEqual([["o1@northwind.example"], ["o2@northwind.example"]]);
  });
});
