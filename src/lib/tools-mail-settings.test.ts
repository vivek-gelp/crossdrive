import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { readAudit } from "./testing/audit";
import { setMailFetch } from "./mail";
import { setProviderFetch } from "./providers/env";
import { fakeOneDrive } from "./providers/testing/fakeOneDrive";
import { clearProviderTokens } from "./providers/tokens";
import { setStore } from "./store";
import { memoryStore } from "./testing/fakeDrive";
import { fakeGmail, type FakeGmail } from "./testing/fakeGmail";
import { fakeOutlook, type FakeOutlook } from "./testing/fakeOutlook";
import { registerAllTools, registerReadTools } from "./tools";

vi.mock("./store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./store")>();
  const g = ["drive", "gmail.compose", "gmail.modify", "gmail.send"];
  const m = ["offline_access", "Files.ReadWrite.All", "User.Read", "Mail.ReadWrite", "Mail.Send"];
  const accounts = [
    { label: "work", email: "alex@acme.example", mail: "send", scopes: [...g, "gmail.settings.basic"] },
    { label: "drafty", email: "kim@acme.example", mail: "draft", scopes: [...g, "gmail.settings.basic"] },
    { label: "plain", email: "pat@acme.example", mail: "send", scopes: g },
    { label: "reader", email: "rae@acme.example", mail: "send", mode: "read", scopes: [...g, "gmail.settings.basic"] },
    { label: "hotmail", email: "alex@outlook.com", provider: "microsoft", mail: "send", scopes: [...m, "MailboxSettings.ReadWrite"] },
    { label: "contoso", email: "alex@contoso.example", provider: "microsoft", mail: "send", scopes: m },
    { label: "msdraft", email: "d@contoso.example", provider: "microsoft", mail: "draft", scopes: [...m, "MailboxSettings.ReadWrite"] },
  ].map((a) => ({ ...a, refresh_token: `rt-${a.label}`, connectedAt: "2026-01-01T00:00:00Z" }));
  return {
    ...orig,
    accessTokenFor: async (a: { label: string }) => `tok-${a.label}`,
    getAccount: async (label: string) => {
      const a = accounts.find((x) => x.label === label);
      if (!a) throw new Error(`No connected account labelled "${label}"`);
      return a;
    },
    loadAccounts: async () => accounts,
    upsertAccount: async () => accounts,
  };
});

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;

type Def = { inputSchema: { parse: (v: unknown) => unknown; shape: Record<string, unknown> } };

function collect(register: (s: McpServer) => void) {
  const tools: Record<string, Handler> = {};
  const server = { registerTool: (name: string, _d: unknown, h: Handler) => void (tools[name] = h) } as unknown as McpServer;
  register(server);
  return tools;
}

function defsOf(register: (s: McpServer) => void) {
  const defs: Record<string, Def> = {};
  const server = { registerTool: (name: string, d: Def) => void (defs[name] = d) } as unknown as McpServer;
  register(server);
  return defs;
}

async function call(tools: Record<string, Handler>, name: string, args: Record<string, unknown>) {
  const r = await tools[name]!(args, {} as ServerContext);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

describe("mail settings tools", () => {
  let tools: Record<string, Handler>;
  let gmail: FakeGmail;
  let outlook: FakeOutlook;

  beforeEach(() => {
    process.env.MS_CLIENT_ID = "ms-client";
    process.env.MS_CLIENT_SECRET = "ms-secret";
    setStore(memoryStore());
    clearProviderTokens();
    gmail = fakeGmail(
      ["work", "drafty", "plain", "reader"].map((label) => ({
        label,
        email: `${label}@acme.example`,
        messages: [],
        ...(label === "work"
          ? {
              filters: [
                { id: "f-news", criteria: { from: "news@example.com" }, action: { addLabelIds: ["Label_1"], removeLabelIds: ["INBOX"] } },
                { id: "f-fwd", criteria: { to: "billing@acme.example" }, action: { forward: "accountant@example.com" } },
              ],
            }
          : {}),
      })),
    );
    outlook = fakeOutlook({ hotmail: [], contoso: [], msdraft: [] }, ["Clients"]);
    const ms = fakeOneDrive(["hotmail", "contoso", "msdraft"]);
    const route = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.hostname === "gmail.googleapis.com") return gmail.fetchImpl(input, init);
      const toMail = u.hostname === "graph.microsoft.com" && /^\/v1\.0\/me(\/(messages|mailFolders|outlook|mailboxSettings)|$)/.test(u.pathname);
      return toMail ? outlook.fetchImpl(input, init) : ms.fetchImpl(input, init);
    }) as typeof fetch;
    setProviderFetch(route);
    setMailFetch(route);
    tools = collect(registerAllTools);
  });

  afterEach(() => {
    setProviderFetch(undefined);
    setMailFetch(undefined);
    setStore(undefined);
  });

  const writes = () => gmail.log.filter((l) => l.method !== "GET");

  describe("gating", () => {
    it("refuses every settings tool without the grant, before any settings call", async () => {
      for (const [name, args] of [
        ["mail_filters", { account: "plain" }],
        ["mail_filter_create", { account: "plain", from: "a@b.example", archive: true }],
        ["mail_filter_remove", { account: "plain", filterId: "x" }],
        ["mail_autoreply", { account: "plain" }],
        ["mail_autoreply_set", { account: "plain", enabled: false }],
        ["mail_autoreply", { account: "contoso" }],
        ["mail_autoreply_set", { account: "contoso", enabled: true, body: "Away" }],
      ] as const) {
        const r = await call(tools, name, args);
        expect(r.isError, name).toBe(true);
        expect(r.text, name).toMatch(/Mail settings are not granted for (plain|contoso).*Reconnect \(grant Mail settings\)/);
      }
      expect(gmail.log.filter((l) => l.path.includes("/settings/"))).toEqual([]);
      expect(outlook.log.filter((l) => l.url.includes("mailboxSettings"))).toEqual([]);
    });

    it("filters are Gmail only: Outlook accounts get a clear refusal", async () => {
      for (const name of ["mail_filters", "mail_filter_create", "mail_filter_remove"]) {
        const r = await call(tools, name, { account: "hotmail", from: "a@b.example", archive: true, filterId: "x" });
        expect(r.text, name).toMatch(/Mail filters are Gmail only.*Outlook/);
      }
      expect(outlook.log).toEqual([]);
    });

    it("read-only accounts cannot change filters; auto-replies need mail mode send", async () => {
      expect((await call(tools, "mail_filter_create", { account: "reader", from: "a@b.example", archive: true })).text).toMatch(/read-only|read only/i);
      expect((await call(tools, "mail_filters", { account: "reader" })).isError).toBe(false);
      for (const account of ["drafty", "msdraft"]) {
        const r = await call(tools, "mail_autoreply_set", { account, enabled: true, body: "Away", dryRun: true });
        expect(r.text, account).toMatch(/may only create drafts/);
      }
      // A drafts-only account may still change filters (they only relabel incoming mail).
      expect((await call(tools, "mail_filter_create", { account: "drafty", from: "a@b.example", archive: true, dryRun: true })).isError).toBe(false);
      expect(writes()).toEqual([]);
    });

    it("a read-only token gets mail_filters and mail_autoreply but no settings writes", () => {
      const ro = collect((s) => registerReadTools(s));
      expect(Object.keys(ro).filter((n) => /filter|autoreply/.test(n)).sort()).toEqual(["mail_autoreply", "mail_filters"]);
      expect(Object.keys(tools).filter((n) => /delete|cancel|forward_?rule|purge/i.test(n) && n !== "mail_forward")).toEqual([]);
    });
  });

  describe("filters", () => {
    it("lists filters with label names and flags forwarding ones", async () => {
      const r = await call(tools, "mail_filters", { account: "work" });
      expect(r.json).toMatchObject({
        account: "work",
        total: 2,
        filters: [
          { filterId: "f-news", criteria: { from: "news@example.com" }, actions: { addLabels: ["Northwind"], archive: true, markRead: false, star: false, trash: false } },
          { filterId: "f-fwd", criteria: { to: "billing@acme.example" }, actions: { forwardsTo: "accountant@example.com" } },
        ],
      });
    });

    it("creates a filter (dry run first), resolves label names, is idempotent and audited without forwarding", async () => {
      const args = { account: "work", from: "invoices@vendor.example", subject: "Invoice", hasAttachment: true, addLabels: ["northwind"], archive: true, markRead: true, star: true };
      const dry = await call(tools, "mail_filter_create", { ...args, dryRun: true });
      expect(dry.json).toMatchObject({ dryRun: true, wouldCreate: { criteria: { from: "invoices@vendor.example", subject: "Invoice", hasAttachment: true }, actions: { addLabels: ["Northwind"], archive: true, markRead: true, star: true, trash: false } } });
      expect(writes()).toEqual([]);
      const made = await call(tools, "mail_filter_create", args);
      expect(made.json).toMatchObject({ created: true, filter: { actions: { addLabels: ["Northwind"], star: true } } });
      const stored = gmail.filters.work!.at(-1)!;
      expect(stored.action).toEqual({ addLabelIds: ["Label_1", "STARRED"], removeLabelIds: ["INBOX", "UNREAD"] });
      expect(stored.action?.forward).toBeUndefined();
      const again = await call(tools, "mail_filter_create", args);
      expect(again.json).toMatchObject({ created: false, filter: { filterId: stored.id } });
      expect(gmail.filters.work).toHaveLength(3);
      const audit = await readAudit();
      expect(audit.map((e) => e.tool)).toEqual(["mail_filter_create"]);
      expect(audit[0]).toMatchObject({ account: "work", add: ["Label_1", "STARRED"], remove: ["INBOX", "UNREAD"] });
      expect(audit[0]!.note).toContain(`filterId=${stored.id}`);
      expect(audit[0]!.note).toContain('from="invoices@vendor.example"');
    });

    it("no filter can trash mail; refuses unknown or system labels, empty criteria or actions, and any forwarding argument", async () => {
      expect(Object.keys(defsOf(registerAllTools).mail_filter_create!.inputSchema.shape)).not.toContain("trash");
      expect((await call(tools, "mail_filter_create", { account: "work", query: "list:spam.example", trash: true, dryRun: true })).text).toMatch(/cannot move mail to Trash/);
      expect((await call(tools, "mail_filter_create", { account: "work", from: "a@b.example", addLabels: ["TRASH"] })).text).toMatch(/system label/);
      expect((await call(tools, "mail_filter_create", { account: "work", from: "a@b.example", addLabels: ["Nope"] })).text).toMatch(/Unknown label "Nope".*mail_label_create.*Northwind/);
      expect((await call(tools, "mail_filter_create", { account: "work", from: "a@b.example", addLabels: ["INBOX"] })).text).toMatch(/system label/);
      expect((await call(tools, "mail_filter_create", { account: "work", archive: true })).text).toMatch(/at least one criterion/);
      expect((await call(tools, "mail_filter_create", { account: "work", from: "a@b.example" })).text).toMatch(/at least one action/);
      // No forwarding argument exists on any settings tool.
      const defs = defsOf(registerAllTools);
      for (const n of ["mail_filter_create", "mail_filter_remove", "mail_autoreply_set"]) expect(Object.keys(defs[n]!.inputSchema.shape).filter((k) => /forward/i.test(k)), n).toEqual([]);
      expect(writes()).toEqual([]);
    });

    it("removes a filter (dry run first) and returns it for recreation; unknown ids are an error", async () => {
      const dry = await call(tools, "mail_filter_remove", { account: "work", filterId: "f-news", dryRun: true });
      expect(dry.json).toMatchObject({ dryRun: true, wouldRemove: { filterId: "f-news", criteria: { from: "news@example.com" } } });
      expect(gmail.filters.work).toHaveLength(2);
      const r = await call(tools, "mail_filter_remove", { account: "work", filterId: "f-news" });
      expect(r.json).toMatchObject({ removed: true, filter: { filterId: "f-news", actions: { addLabels: ["Northwind"], archive: true } } });
      expect(r.json!.restore).toMatch(/mail_filter_create/);
      expect(gmail.filters.work!.map((f) => f.id)).toEqual(["f-fwd"]);
      // Only the filter went: no message call at all.
      expect(gmail.log.filter((l) => l.method === "DELETE").map((l) => l.path)).toEqual(["/gmail/v1/users/me/settings/filters/f-news"]);
      expect(gmail.log.some((l) => /\/(messages|threads)/.test(l.path))).toBe(false);
      expect((await call(tools, "mail_filter_remove", { account: "work", filterId: "nope" })).text).toMatch(/No filter nope on work; list them with mail_filters/);
      const audit = await readAudit();
      expect(audit.map((e) => e.tool)).toEqual(["mail_filter_remove"]);
      expect(audit[0]!.note).toContain("filterId=f-news");
    });
  });

  describe("auto-replies", () => {
    it("Gmail: sets, reads and turns off the vacation responder; audit has no reply text", async () => {
      const args = { account: "work", enabled: true, subject: "Out of office", body: "Back on 5 January.\nFor urgent matters call the office.", start: "2026-12-20T00:00:00+01:00", end: "2027-01-05T00:00:00+01:00", restrictToContacts: true };
      const dry = await call(tools, "mail_autoreply_set", { ...args, dryRun: true });
      expect(dry.json).toMatchObject({ dryRun: true, wouldSet: { enabled: true, subject: "Out of office", start: "2026-12-19T23:00:00.000Z", end: "2027-01-04T23:00:00.000Z", restrictToContacts: true } });
      expect(gmail.vacation.work).toEqual({ enableAutoReply: false });
      await call(tools, "mail_autoreply_set", args);
      expect(gmail.vacation.work).toMatchObject({ enableAutoReply: true, responseSubject: "Out of office", responseBodyPlainText: args.body, restrictToContacts: true, restrictToDomain: false, startTime: String(Date.parse(args.start)), endTime: String(Date.parse(args.end)) });
      expect(gmail.vacation.work!.responseBodyHtml).toBeUndefined();
      const read = await call(tools, "mail_autoreply", { account: "work" });
      expect(read.json).toMatchObject({ provider: "google", enabled: true, subject: "Out of office", body: args.body, start: "2026-12-19T23:00:00.000Z", restrictToContacts: true });
      expect(read.json!.notice).toBeTruthy();
      const off = await call(tools, "mail_autoreply_set", { account: "work", enabled: false });
      expect(off.json).toMatchObject({ set: true, enabled: false });
      expect(gmail.vacation.work).toMatchObject({ enableAutoReply: false, responseBodyPlainText: args.body });
      const audit = await readAudit();
      expect(audit.map((e) => e.tool)).toEqual(["mail_autoreply_set", "mail_autoreply_set"]);
      expect(JSON.stringify(audit)).not.toContain("Back on 5 January");
      // Newest first.
      expect(audit[1]).toMatchObject({ subject: "Out of office" });
      expect(audit[1]!.note).toContain("enabled=true");
      expect(audit[0]!.note).toContain("enabled=false");
    });

    it("audits the reply text as a length and a hash prefix, never the text", async () => {
      const body = "Back on 5 January.";
      await call(tools, "mail_autoreply_set", { account: "work", enabled: true, body });
      const sha = createHash("sha256").update(body).digest("hex").slice(0, 12);
      const note = (await readAudit())[0]!.note as string;
      expect(note).toContain(`textLength=${body.length}`);
      expect(note).toContain(`textSha256=${sha}`);
      expect(note).not.toContain("January");
    });

    it("with a recipient allow-list, the reply must stay inside the organisation or the contacts", async () => {
      process.env.VAULT_MAIL_ALLOWED_RECIPIENTS = "@acme.example";
      try {
        const open = await call(tools, "mail_autoreply_set", { account: "work", enabled: true, body: "Away" });
        expect(open.text).toMatch(/allowed recipients.*restrictToDomain or restrictToContacts/);
        expect((await call(tools, "mail_autoreply_set", { account: "hotmail", enabled: true, body: "Away" })).text).toMatch(/allowed recipients/);
        expect((await call(tools, "mail_autoreply_set", { account: "hotmail", enabled: true, body: "Away", restrictToContacts: true })).text).toMatch(/allowed recipients/);
        expect(gmail.vacation.work).toEqual({ enableAutoReply: false });
        expect((await call(tools, "mail_autoreply_set", { account: "work", enabled: true, body: "Away", restrictToDomain: true })).isError).toBe(false);
        expect((await call(tools, "mail_autoreply_set", { account: "hotmail", enabled: true, body: "Away", restrictToDomain: true })).isError).toBe(false);
        expect((await call(tools, "mail_autoreply_set", { account: "work", enabled: false })).isError).toBe(false);
      } finally {
        delete process.env.VAULT_MAIL_ALLOWED_RECIPIENTS;
      }
    });

    it("Gmail: sanitises html, needs a message to turn on, refuses Outlook-only fields and bad times", async () => {
      expect((await call(tools, "mail_autoreply_set", { account: "work", enabled: true })).text).toMatch(/Give the reply text/);
      await call(tools, "mail_autoreply_set", { account: "work", enabled: true, html: '<p>Away <b>now</b></p><script>alert(1)</script>' });
      expect(gmail.vacation.work!.responseBodyHtml).toContain("<b>now</b>");
      expect(gmail.vacation.work!.responseBodyHtml).not.toContain("script");
      expect(gmail.vacation.work!.responseBodyPlainText).toMatch(/Away now/);
      expect((await call(tools, "mail_autoreply_set", { account: "work", enabled: true, body: "x", externalBody: "y" })).text).toMatch(/one reply for everyone/);
      expect((await call(tools, "mail_autoreply_set", { account: "work", enabled: true, body: "x", start: "2026-12-20" })).text).toMatch(/RFC 3339/);
      expect((await call(tools, "mail_autoreply_set", { account: "work", enabled: true, body: "x", start: "2027-01-05T00:00:00Z", end: "2027-01-01T00:00:00Z" })).text).toMatch(/end must be after start/);
      expect((await call(tools, "mail_autoreply_set", { account: "work", enabled: true, body: "x", end: "2020-01-01T00:00:00Z" })).text).toMatch(/in the past/);
    });

    it("Outlook: scheduled replies with a separate external message and audience; off keeps the messages", async () => {
      const args = { account: "hotmail", enabled: true, body: "I am away.", externalBody: "Thanks for writing; I am away.", start: "2026-12-20T00:00:00Z", end: "2027-01-05T00:00:00Z", restrictToContacts: true };
      const dry = await call(tools, "mail_autoreply_set", { ...args, dryRun: true });
      expect(dry.json).toMatchObject({ dryRun: true, provider: "microsoft", wouldSet: { status: "scheduled", externalAudience: "contactsOnly" } });
      expect(outlook.autoReplies.hotmail!.status).toBe("disabled");
      const r = await call(tools, "mail_autoreply_set", args);
      expect(r.json).toMatchObject({ set: true, status: "scheduled", start: "2026-12-20T00:00:00.000Z", end: "2027-01-05T00:00:00.000Z" });
      expect(outlook.autoReplies.hotmail).toMatchObject({
        status: "scheduled",
        externalAudience: "contactsOnly",
        internalReplyMessage: "I am away.",
        externalReplyMessage: "Thanks for writing; I am away.",
        scheduledStartDateTime: { dateTime: "2026-12-20T00:00:00.000", timeZone: "UTC" },
      });
      const read = await call(tools, "mail_autoreply", { account: "hotmail" });
      expect(read.json).toMatchObject({ enabled: true, status: "scheduled", body: "I am away.", externalBody: "Thanks for writing; I am away.", start: "2026-12-20T00:00:00.000Z", end: "2027-01-05T00:00:00.000Z", externalAudience: "contactsOnly" });
      await call(tools, "mail_autoreply_set", { account: "hotmail", enabled: false });
      expect(outlook.autoReplies.hotmail).toMatchObject({ status: "disabled", internalReplyMessage: "I am away." });
      await call(tools, "mail_autoreply_set", { account: "hotmail", enabled: true, restrictToDomain: true });
      expect(outlook.autoReplies.hotmail).toMatchObject({ status: "alwaysEnabled", externalAudience: "none", internalReplyMessage: "I am away." });
      const audit = await readAudit();
      expect(audit.map((e) => e.tool)).toEqual(["mail_autoreply_set", "mail_autoreply_set", "mail_autoreply_set"]);
      expect(JSON.stringify(audit)).not.toContain("I am away");
    });

    it("Outlook: refuses a subject and a half schedule", async () => {
      expect((await call(tools, "mail_autoreply_set", { account: "hotmail", enabled: true, body: "x", subject: "Away" })).text).toMatch(/no subject/);
      expect((await call(tools, "mail_autoreply_set", { account: "hotmail", enabled: true, body: "x", start: "2026-12-20T00:00:00Z" })).text).toMatch(/both start and end/);
      expect(outlook.log.filter((l) => l.method !== "GET")).toEqual([]);
    });
  });

  describe("mail_label_create on Outlook", () => {
    it("creates a category with the grant (dry run first, idempotent, colour preset, audited)", async () => {
      const dry = await call(tools, "mail_label_create", { account: "hotmail", name: "Suppliers", color: "preset3", dryRun: true });
      expect(dry.json).toEqual({ dryRun: true, account: "hotmail", wouldCreate: "Suppliers", color: "preset3" });
      expect(outlook.categories).toEqual(["Clients"]);
      const made = await call(tools, "mail_label_create", { account: "hotmail", name: "Suppliers", color: "preset3" });
      expect(made.json).toMatchObject({ created: true, label: { id: "Suppliers", name: "Suppliers", type: "user", color: "preset3" } });
      expect(outlook.categories).toEqual(["Clients", "Suppliers"]);
      expect((await call(tools, "mail_label_create", { account: "hotmail", name: "clients" })).json).toMatchObject({ created: false, label: { name: "Clients" } });
      const labels = await call(tools, "mail_labels", { account: "hotmail" });
      expect((labels.json!.labels as { name: string }[]).map((l) => l.name)).toContain("Suppliers");
      const audit = await readAudit();
      expect(audit.map((e) => e.tool)).toEqual(["mail_label_create"]);
      expect(audit[0]).toMatchObject({ account: "hotmail", name: "Suppliers" });
    });

    it("without the grant: refused with a pointer to Reconnect (grant Mail settings), dry run included", async () => {
      for (const dryRun of [false, true]) {
        const r = await call(tools, "mail_label_create", { account: "contoso", name: "Suppliers", dryRun });
        expect(r.text).toMatch(/Outlook categories cannot be created here .*MailboxSettings\.ReadWrite.*Reconnect \(grant Mail settings\)/);
      }
      expect(outlook.log.filter((l) => l.method !== "GET")).toEqual([]);
    });

    it("colour presets are Outlook only and validated", async () => {
      expect((await call(tools, "mail_label_create", { account: "work", name: "X", color: "preset3" })).text).toMatch(/Outlook categories only/);
      const schema = defsOf(registerAllTools).mail_label_create!.inputSchema;
      expect(() => schema.parse({ account: "hotmail", name: "X", color: "red" })).toThrow();
      expect(() => schema.parse({ account: "hotmail", name: "X", color: "preset24" })).not.toThrow();
      expect(outlook.log.filter((l) => l.method !== "GET")).toEqual([]);
    });
  });
});

