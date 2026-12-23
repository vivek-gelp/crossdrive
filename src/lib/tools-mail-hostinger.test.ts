import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { disconnectAccount, setAccountMail, setAccountMode } from "./accounts";
import { readAudit } from "./audit";
import { setHostingerSleep } from "./hostinger";
import { HOSTINGER_DRAFT_PREFIX } from "./hostinger-account";
import { hostingerConnectWithToken } from "./hostinger-connect";
import { connectedMessage } from "./connect-ui";
import { buildInstructions } from "./instructions";
import { setMailFetch } from "./mail";
import { dispatchDueMail } from "./mail-schedule";
import { setProviderFetch } from "./providers/env";
import { accountStatus } from "./status";
import { getAccount, getStore, loadAccounts, mailGranted, setStore, upsertAccount } from "./store";
import { fakeToken } from "./testing/fake-token";
import { memoryStore } from "./testing/fakeDrive";
import { fakeHostinger, type FakeHostinger, type FakeHostingerMessage } from "./testing/fakeHostinger";
import { registerAllTools } from "./tools";

const ADMIN = "owner@example.com";
const TOKEN = fakeToken("-", "hmail", "test", "hello");
const WIDE = fakeToken("-", "hmail", "test", "wide");
const HELLO = "mbx-hello";
const SALES = "mbx-sales";
const ME = "hello@megagrid.example";
const T0 = Date.UTC(2026, 10, 20, 9, 0, 0);

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function collect(register: (s: McpServer) => void) {
  const tools: Record<string, Handler> = {};
  const server = { registerTool: (name: string, _d: unknown, h: Handler) => void (tools[name] = h) } as unknown as McpServer;
  register(server);
  return tools;
}

async function call(tools: Record<string, Handler>, name: string, args: Record<string, unknown>) {
  const r = await tools[name]!(args, {} as ServerContext);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

function inbox(): FakeHostingerMessage[] {
  return [
    {
      folder: "INBOX",
      subject: "Site survey",
      from: { name: "Sam", address: "sam@northwind.example" },
      to: [ME],
      cc: ["team@northwind.example"],
      date: T0,
      seen: false,
      messageId: "<a1@northwind.example>",
      text: "Please find the survey attached.",
      html: "<p>Please find the <b>survey</b> attached.</p>",
      attachments: [{ id: "att-1", filename: "Survey.csv", contentType: "text/csv", content: "site,kw\nNeppathur,250" }],
    },
    { folder: "Sent", subject: "Re: Site survey", from: { address: ME }, to: ["sam@northwind.example"], date: T0 + 3_600_000, messageId: "<a2@megagrid.example>", inReplyTo: "<a1@northwind.example>", references: ["<a1@northwind.example>"], text: "Thanks, reviewing." },
    {
      folder: "INBOX",
      subject: "Re: Site survey",
      from: { name: "Sam", address: "sam@northwind.example" },
      to: [ME],
      cc: ["team@northwind.example"],
      date: T0 + 7_200_000,
      messageId: "<a3@northwind.example>",
      inReplyTo: "<a2@megagrid.example>",
      references: ["<a1@northwind.example>", "<a2@megagrid.example>"],
      text: "Any update?",
    },
    { folder: "INBOX", subject: "Weekly digest", from: { address: "news@example.com" }, to: [ME], date: T0 - 86_400_000, messageId: "<n1@example.com>", text: "News" },
  ];
}

const form = (f: Record<string, string>) => new URLSearchParams(f);

let api: FakeHostinger;
let tools: Record<string, Handler>;

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  process.env.VAULT_BASE_URL = "https://crossdrive.example.com";
  setStore(memoryStore());
  api = fakeHostinger({
    tokens: { [TOKEN]: [HELLO], [WIDE]: [HELLO, SALES] },
    mailboxes: { [HELLO]: { address: ME, messages: inbox(), folders: [{ path: "Clients" }] }, [SALES]: { address: "sales@megagrid.example" } },
  });
  setProviderFetch(api.fetchImpl);
  setMailFetch(api.fetchImpl);
  setHostingerSleep(async () => undefined);
  await upsertAccount({ label: "personal", email: "alex@example.com", refresh_token: "rt-g", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "write", mail: "off" });
  tools = collect(registerAllTools);
});

afterEach(() => {
  setProviderFetch(undefined);
  setMailFetch(undefined);
  setHostingerSleep(undefined);
  setStore(undefined);
  for (const k of ["VAULT_ENC_KEY", "VAULT_JWT_SECRET", "VAULT_BASE_URL"]) delete process.env[k];
});

describe("connecting a Hostinger mailbox", () => {
  it("stores the token encrypted with the account, bound to its one mailbox, with mail as drafts only", async () => {
    expect(await hostingerConnectWithToken(form({ label: "hello", apiToken: TOKEN }), ADMIN)).toBe("hello");
    const a = await getAccount("hello", { fresh: true });
    expect(a).toMatchObject({ provider: "hostinger", email: ME, mode: "write", mail: "draft", refresh_token: "", hostingerMailbox: HELLO, scopes: ["mail"] });
    expect(a.secrets).toEqual({ apiToken: TOKEN });
    expect(mailGranted(a)).toBe(true);
    expect(connectedMessage("hello", { email: a.email, provider: "hostinger", mode: "write", mail: "draft" })).toBe("Connected hello@megagrid.example as hello: read + write, mail drafts only.");
    // At rest the accounts record is encrypted: the token is nowhere in the store as plain text.
    const store = getStore();
    for (const path of await store.listPaths("")) expect(await store.read(path), path).not.toContain(TOKEN);
    const [entry] = await readAudit(1);
    expect(entry).toMatchObject({ tool: "admin_connect", account: "hello", actor: ADMIN, email: ME, note: "provider=hostinger; auth=api-token" });
    expect(JSON.stringify(await readAudit(50))).not.toContain(TOKEN);
  });

  it("asks for the mailbox when the token reaches several, and refuses one it does not reach", async () => {
    await expect(hostingerConnectWithToken(form({ label: "hello", apiToken: WIDE }), ADMIN)).rejects.toThrow(/reaches 2 mailboxes \(hello@megagrid\.example, sales@megagrid\.example\); give the mailbox address/);
    await expect(hostingerConnectWithToken(form({ label: "hello", apiToken: WIDE, mailbox: "nobody@megagrid.example" }), ADMIN)).rejects.toThrow(/does not reach nobody@megagrid\.example/);
    await expect(hostingerConnectWithToken(form({ label: "hello", apiToken: WIDE, mailbox: "not an address" }), ADMIN)).rejects.toThrow(/must be one e-mail address/);
    expect((await loadAccounts(true)).some((a) => a.label === "hello")).toBe(false);
    await hostingerConnectWithToken(form({ label: "sales", apiToken: WIDE, mailbox: "Sales@Megagrid.example" }), ADMIN);
    expect(await getAccount("sales", { fresh: true })).toMatchObject({ email: "sales@megagrid.example", hostingerMailbox: SALES });
  });

  it("refuses a malformed or rejected token without echoing it, and a label in use elsewhere", async () => {
    const bogus = fakeToken("-", "hmail", "test", "revoked");
    const err = await hostingerConnectWithToken(form({ label: "hello", apiToken: bogus }), ADMIN).catch((e: Error) => e.message);
    expect(err).toMatch(/did not accept the API token \(HTTP 401\)\. It must be a Mail API token .* Nothing was connected\./);
    expect(err).not.toContain(bogus);
    const spaced = "two words";
    const shape = await hostingerConnectWithToken(form({ label: "hello", apiToken: spaced }), ADMIN).catch((e: Error) => e.message);
    expect(shape).toMatch(/does not look like an API token/);
    expect(shape).not.toContain(spaced);
    await expect(hostingerConnectWithToken(form({ label: "hello" }), ADMIN)).rejects.toThrow(/Paste the Mail API token/);
    await expect(hostingerConnectWithToken(form({ label: "Hello World", apiToken: TOKEN }), ADMIN)).rejects.toThrow(/label must match/);
    await expect(hostingerConnectWithToken(form({ label: "personal", apiToken: TOKEN }), ADMIN)).rejects.toThrow(/already used by a Google Drive account/);
    expect(api.log.filter((l) => l.path === "/api/v1/me")).toHaveLength(1);
  });

  it("replaces the token on reconnect, keeping mode, mail setting and mailbox", async () => {
    await hostingerConnectWithToken(form({ label: "hello", apiToken: TOKEN }), ADMIN);
    await setAccountMail("hello", "send", ADMIN);
    await setAccountMode("hello", "read", ADMIN);
    await expect(hostingerConnectWithToken(form({ label: "hello", apiToken: WIDE }), ADMIN)).rejects.toThrow(/already connected\. Use "Replace token"/);
    await expect(hostingerConnectWithToken(form({ label: "other", apiToken: WIDE, reconnect: "1" }), ADMIN)).rejects.toThrow(/is not connected/);
    // The new token reaches two mailboxes: the label stays on the one it already has.
    await hostingerConnectWithToken(form({ label: "hello", apiToken: WIDE, reconnect: "1" }), ADMIN);
    const a = await getAccount("hello", { fresh: true });
    expect(a).toMatchObject({ email: ME, hostingerMailbox: HELLO, mode: "read", mail: "send" });
    expect(a.secrets).toEqual({ apiToken: WIDE });
    await expect(hostingerConnectWithToken(form({ label: "hello", apiToken: WIDE, mailbox: "sales@megagrid.example", reconnect: "1" }), ADMIN)).rejects.toThrow(/"hello" is the mailbox hello@megagrid\.example; connect sales@megagrid\.example under its own label/);
    expect((await readAudit(1))[0]).toMatchObject({ tool: "admin_reconnect", account: "hello" });
  });

  it("status checks the token live; disconnect forgets it and the draft notes, and calls nothing at Hostinger", async () => {
    await hostingerConnectWithToken(form({ label: "hello", apiToken: TOKEN }), ADMIN);
    const ok = await accountStatus("hello");
    expect(ok.accounts[0]).toMatchObject({ label: "hello", provider: "hostinger", token: { ok: true } });
    expect(JSON.stringify(ok)).not.toContain(TOKEN);

    const d = await call(tools, "mail_reply", { account: "hello", threadId: "INBOX:2", body: "Draft", replyAll: false, asDraft: true });
    expect(d.isError, d.text).toBe(false);
    expect(await getStore().listPaths(HOSTINGER_DRAFT_PREFIX)).toEqual([`${HOSTINGER_DRAFT_PREFIX}hello/1`]);

    api.mailboxes.delete(HELLO);
    const lost = await accountStatus("hello");
    expect(lost.accounts[0]!.token).toMatchObject({ ok: false });
    expect(JSON.stringify(lost)).not.toContain(TOKEN);

    const before = api.log.length;
    const r = await disconnectAccount("hello", ADMIN);
    expect(r.revoked).toBe(false);
    expect(api.log.length).toBe(before);
    expect((await loadAccounts(true)).some((a) => a.label === "hello")).toBe(false);
    expect(await getStore().listPaths(HOSTINGER_DRAFT_PREFIX)).toEqual([]);
  });
});

describe("mail tools on a Hostinger mailbox", () => {
  beforeEach(async () => {
    await hostingerConnectWithToken(form({ label: "hello", apiToken: TOKEN }), ADMIN);
    await setAccountMail("hello", "send", ADMIN);
  });

  it("mail_search lists one result per message with folders and read state as labels", async () => {
    const r = await call(tools, "mail_search", { account: "hello", query: "survey", limit: 10 });
    expect(r.isError, r.text).toBe(false);
    const threads = r.json!.threads as { threadId: string; messageId: string; labels: string[]; unread: boolean; hasAttachments: boolean; messageCount: number; subject: string }[];
    expect(threads.map((t) => [t.threadId, t.messageId, t.messageCount])).toEqual([
      ["INBOX:2", "INBOX:2", 1],
      ["Sent:1", "Sent:1", 1],
      ["INBOX:1", "INBOX:1", 1],
    ]);
    expect(threads[2]).toMatchObject({ subject: "Site survey", unread: true, hasAttachments: true });
    expect(threads[2]!.labels).toEqual(expect.arrayContaining(["INBOX", "UNREAD"]));
    expect(threads[1]!.labels).toEqual(["SENT"]);
    const unread = await call(tools, "mail_search", { account: "hello", query: "is:unread has:attachment", limit: 10 });
    expect((unread.json!.threads as { threadId: string }[]).map((t) => t.threadId)).toEqual(["INBOX:1"]);
    const bad = await call(tools, "mail_search", { account: "hello", query: "survey -from:sam", limit: 10 });
    expect(bad.text).toMatch(/cannot exclude/);
  });

  it("mail_read returns the whole conversation from any of its messages; mail_attachment reads a file", async () => {
    const r = await call(tools, "mail_read", { account: "hello", threadId: "INBOX:2" });
    expect(r.isError, r.text).toBe(false);
    const msgs = r.json!.messages as { messageId: string; from: string; to: string[]; cc: string[]; body: string; attachments: { filename: string; partId: string; index: number }[] }[];
    expect(msgs.map((m) => m.messageId)).toEqual(["INBOX:1", "Sent:1", "INBOX:2"]);
    expect(msgs[0]).toMatchObject({ from: "Sam <sam@northwind.example>", to: [ME], cc: ["team@northwind.example"], body: "Please find the survey attached." });
    expect(msgs[0]!.attachments.map((a) => [a.filename, a.partId, a.index])).toEqual([["Survey.csv", "att-1", 0]]);
    expect(r.json!.webLink).toBe("https://mail.hostinger.com/");
    const att = await call(tools, "mail_attachment", { account: "hello", messageId: "INBOX:1", filename: "Survey.csv", maxChars: 1000 });
    expect(att.isError, att.text).toBe(false);
    expect(att.text).toContain("Neppathur,250");
    const wrong = await call(tools, "mail_read", { account: "hello", threadId: "18c2f0a9d1e3b7aa" });
    expect(wrong.text).toMatch(/not a Hostinger mail id/);
  });

  it("mail_send sends the parts as JSON, returns the Sent copy's id and audits without the body", async () => {
    const r = await call(tools, "mail_send", { account: "hello", to: ["Dana <dana@acme.example>"], bcc: ["boss@acme.example"], subject: "Quote", body: "Hi Dana,\n\nquote attached.", html: "<p>Hi Dana</p><script>x()</script>" });
    expect(r.isError, r.text).toBe(false);
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]!.body).toMatchObject({ to: ["dana@acme.example"], bcc: ["boss@acme.example"], subject: "Quote", text: "Hi Dana,\n\nquote attached.", html: "<p>Hi Dana</p>" });
    expect(r.json).toMatchObject({ sent: true, messageId: "Sent:2", threadId: "Sent:2", from: ME });
    expect(r.json!.warnings ?? []).toEqual([]);
    const audit = await readAudit(50);
    const entry = audit.find((e) => e.tool === "mail_send")!;
    expect(entry).toMatchObject({ account: "hello", subject: "Quote", recipients: ["Dana <dana@acme.example>", "boss@acme.example"] });
    expect(JSON.stringify(entry)).not.toContain("quote attached");
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
  });

  it("mail_send says so when the sent copy is not in Sent yet, instead of inventing an id", async () => {
    api.sentDelay = 9;
    const r = await call(tools, "mail_send", { account: "hello", to: ["dana@acme.example"], subject: "Slow", body: "x" });
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ sent: true, messageId: "" });
    expect((r.json!.warnings as string[]).join(" ")).toMatch(/do not send it again/);
    expect(api.sent).toHaveLength(1);
  });

  it("mail_reply answers the newest message from someone else and lets Hostinger thread it", async () => {
    const r = await call(tools, "mail_reply", { account: "hello", threadId: "INBOX:1", body: "On it.", replyAll: true });
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ to: ["Sam <sam@northwind.example>"], cc: ["team@northwind.example"], subject: "Re: Site survey", inReplyTo: "INBOX:2" });
    expect(api.sent[0]!.body).toMatchObject({ to: ["sam@northwind.example"], cc: ["team@northwind.example"], inReplyTo: { uid: 2, folder: "INBOX" } });
    const copy = api.in(HELLO, "Sent").at(-1)!;
    expect(copy.inReplyTo).toBe("<a3@northwind.example>");
    // The reply is now part of the conversation.
    const t = await call(tools, "mail_read", { account: "hello", threadId: "INBOX:1" });
    expect((t.json!.messages as { messageId: string }[]).map((m) => m.messageId)).toEqual(["INBOX:1", "Sent:1", "INBOX:2", "Sent:2"]);
  });

  it("drafts: create, list, replace (new id), send by id with the reply kept, and discard to Trash", async () => {
    const d = await call(tools, "mail_reply", { account: "hello", threadId: "INBOX:2", body: "Draft v1", replyAll: false, asDraft: true });
    expect(d.isError, d.text).toBe(false);
    const draftId = d.json!.draftId as string;
    expect(draftId).toBe("Drafts:1");
    expect(d.json!.webLink).toBe("https://mail.hostinger.com/");
    expect(api.sent).toEqual([]);
    const list = await call(tools, "mail_drafts", { account: "hello", limit: 10 });
    expect((list.json!.drafts as { draftId: string; subject: string }[]).map((x) => [x.draftId, x.subject])).toEqual([[draftId, "Re: Site survey"]]);

    const up = await call(tools, "mail_draft_update", { account: "hello", draftId, to: ["sam@northwind.example"], subject: "Re: Site survey", body: "Draft v2" });
    expect(up.isError, up.text).toBe(false);
    expect(up.json).toMatchObject({ draftId: "Drafts:2", previousDraftId: draftId, threadId: "INBOX:2" });
    expect((await readAudit(1))[0]).toMatchObject({ tool: "mail_draft_update", draftId: "Drafts:2", note: `replaces draft ${draftId}` });

    const s = await call(tools, "mail_send", { account: "hello", draftId: "Drafts:2" });
    expect(s.isError, s.text).toBe(false);
    expect(s.json).toMatchObject({ sent: true, messageId: "Sent:2" });
    expect(api.sent[0]!.body).toMatchObject({ to: ["sam@northwind.example"], subject: "Re: Site survey", text: "Draft v2", inReplyTo: { uid: 2, folder: "INBOX" } });
    expect(api.in(HELLO, "Drafts")).toEqual([]);
    expect(await getStore().listPaths(HOSTINGER_DRAFT_PREFIX)).toEqual([]);

    const again = await call(tools, "mail_draft", { account: "hello", to: ["dana@acme.example"], subject: "Throwaway", body: "x" });
    const gone = await call(tools, "mail_draft_discard", { account: "hello", draftId: again.json!.draftId });
    expect(gone.isError, gone.text).toBe(false);
    expect(gone.json).toMatchObject({ movedTo: "Trash" });
    expect(api.in(HELLO, "Trash").map((m) => m.subject)).toEqual(expect.arrayContaining(["Throwaway"]));
    expect((await call(tools, "mail_draft_discard", { account: "hello", draftId: "INBOX:1" })).text).toMatch(/INBOX:1 is not a draft/);
    expect(api.deletes).toBe(0);
  });

  it("mail_forward carries the original text and re-attaches its files", async () => {
    const r = await call(tools, "mail_forward", { account: "hello", messageId: "INBOX:1", to: ["lee@partner.example"], includeAttachments: true });
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ sent: true, subject: "Fwd: Site survey" });
    const body = api.sent[0]!.body as { html: string; attachments: { filename: string; content: string }[] };
    expect(body.html).toContain("<p>Please find the <b>survey</b> attached.</p>");
    expect(body.html).toContain("From: Sam &lt;sam@northwind.example&gt;");
    expect(body.attachments.map((a) => [a.filename, Buffer.from(a.content, "base64").toString()])).toEqual([["Survey.csv", "site,kw\nNeppathur,250"]]);
  });

  it("mail_label: flags change in place, archive / folder / TRASH move and report the new id; nothing is deleted", async () => {
    const dry = await call(tools, "mail_label", { account: "hello", messageId: "INBOX:1", remove: ["INBOX"], dryRun: true });
    expect(dry.json).toMatchObject({ dryRun: true, wouldRemove: ["INBOX"] });
    expect(api.in(HELLO, "INBOX")).toHaveLength(3);

    const read = await call(tools, "mail_label", { account: "hello", messageId: "INBOX:1", markRead: true });
    expect(read.isError, read.text).toBe(false);
    expect(api.in(HELLO, "INBOX")[0]!.seen).toBe(true);
    expect(read.json!.newMessageId).toBeUndefined();

    const filed = await call(tools, "mail_label", { account: "hello", messageId: "INBOX:1", add: ["Clients"] });
    expect(filed.isError, filed.text).toBe(false);
    expect(filed.json).toMatchObject({ newMessageId: "Clients:1" });
    const trashed = await call(tools, "mail_label", { account: "hello", messageId: "Clients:1", add: ["TRASH"] });
    expect(trashed.json).toMatchObject({ newMessageId: "Trash:1" });
    const restored = await call(tools, "mail_label", { account: "hello", messageId: "Trash:1", remove: ["TRASH"] });
    expect(restored.json).toMatchObject({ newMessageId: "INBOX:4" });
    expect((await readAudit(1))[0]).toMatchObject({ tool: "mail_label", account: "hello" });

    const thread = await call(tools, "mail_label", { account: "hello", threadId: "INBOX:2", remove: ["INBOX"] });
    expect(thread.isError, thread.text).toBe(false);
    // The thread's messages as they are now: the two from the Inbox moved, the Sent one stayed.
    expect((thread.json!.messageIds as string[]).sort()).toEqual(["Archive:1", "Archive:2", "Sent:1"]);
    expect(api.in(HELLO, "Sent")).toHaveLength(1);
    expect(api.deletes).toBe(0);
    expect((await call(tools, "mail_label", { account: "hello", messageId: "INBOX:3", add: ["Nope"] })).text).toMatch(/Unknown label "Nope"/);
  });

  it("mail_labels lists folders; mail_label_create makes a folder and refuses a colour", async () => {
    const r = await call(tools, "mail_labels", { account: "hello" });
    const names = (r.json!.labels as { name: string; type: string }[]).map((l) => `${l.type}:${l.name}`);
    expect(names).toEqual(expect.arrayContaining(["system:INBOX", "system:TRASH", "system:UNREAD", "user:Archive", "user:Clients"]));
    const made = await call(tools, "mail_label_create", { account: "hello", name: "Vendors" });
    expect(made.isError, made.text).toBe(false);
    expect(api.mailboxes.get(HELLO)!.folders.some((f) => f.path === "Vendors")).toBe(true);
    const coloured = await call(tools, "mail_label_create", { account: "hello", name: "Leads", color: "blue" });
    expect(coloured.isError).toBe(true);
    expect(api.mailboxes.get(HELLO)!.folders.some((f) => f.path === "Leads")).toBe(false);
  });

  it("sends only as the mailbox itself, and has no filters or auto-replies", async () => {
    const r = await call(tools, "mail_aliases", { account: "hello" });
    expect(r.json!.aliases).toEqual([{ address: ME, displayName: "", isPrimary: true, verificationStatus: "accepted", hasSignature: false, usable: true }]);
    const bad = await call(tools, "mail_send", { account: "hello", from: "sales@megagrid.example", to: ["dana@acme.example"], subject: "s", body: "b" });
    expect(bad.text).toMatch(/^Hostinger mailboxes send only as their own address \(hello@megagrid\.example\); sales@megagrid\.example is not available/);
    expect(api.sent).toEqual([]);
    const filters = await call(tools, "mail_filters", { account: "hello" });
    expect(filters.isError).toBe(true);
    expect(filters.text).toMatch(/Hostinger/);
  });

  it("mail_followups finds sent mail nobody answered", async () => {
    api.mailboxes.get(HELLO)!.messages.push({ uid: 2, folder: "Sent", subject: "Proposal", from: { address: ME }, to: ["dana@acme.example"], date: Date.now() - 5 * 86_400_000, messageId: "<p1@megagrid.example>", text: "Proposal attached." });
    const r = await call(tools, "mail_followups", { account: "hello", olderThanDays: 3, withinDays: 30 });
    expect(r.isError, r.text).toBe(false);
    expect(JSON.stringify(r.json)).toContain("Proposal");
    expect(JSON.stringify(r.json)).not.toContain("Re: Site survey");
  });

  it("scheduled sending: a draft now, sent by the dispatcher at its time; a draft trashed meanwhile is reported gone", async () => {
    process.env.CRON_SECRET = "test-cron-secret";
    try {
      const inMin = (m: number) => new Date(Date.now() + m * 60_000);
      const at = (m: number) => inMin(m).toISOString().replace(/\.\d{3}Z$/, "Z");
      const r = await call(tools, "mail_send", { account: "hello", to: ["sam@northwind.example"], subject: "Later", body: "b", sendAt: at(10) });
      expect(r.isError, r.text).toBe(false);
      expect(r.json).toMatchObject({ sent: false, scheduled: true, draftId: "Drafts:1" });
      const r2 = await call(tools, "mail_send", { account: "hello", to: ["kim@northwind.example"], subject: "Gone", body: "b", sendAt: at(10) });
      const discarded = await call(tools, "mail_draft_discard", { account: "hello", draftId: r2.json!.draftId });
      expect(discarded.isError, discarded.text).toBe(false);
      expect(api.sent).toEqual([]);
      const tick = await dispatchDueMail({ now: inMin(11) });
      expect(tick.sent).toEqual([expect.objectContaining({ scheduleId: r.json!.scheduleId, account: "hello" })]);
      expect(tick.gone).toEqual([{ scheduleId: r2.json!.scheduleId, account: "hello" }]);
      expect(api.sent.map((x) => x.body.subject)).toEqual(["Later"]);
      expect((await dispatchDueMail({ now: inMin(12) })).sent).toEqual([]);
      expect(api.sent).toHaveLength(1);

      // Replacing a scheduled draft gives it a new id; the schedule follows it.
      const r3 = await call(tools, "mail_send", { account: "hello", to: ["sam@northwind.example"], subject: "Typo", body: "b", sendAt: at(20) });
      const up = await call(tools, "mail_draft_update", { account: "hello", draftId: r3.json!.draftId, to: ["sam@northwind.example", "lee@northwind.example"], subject: "Fixed", body: "b" });
      expect(up.isError, up.text).toBe(false);
      expect(up.json!.draftId).not.toBe(r3.json!.draftId);
      expect(up.json!.scheduleIds).toEqual([r3.json!.scheduleId]);
      const later = await dispatchDueMail({ now: inMin(21) });
      expect(later.sent).toEqual([expect.objectContaining({ scheduleId: r3.json!.scheduleId })]);
      expect(later.gone).toEqual([]);
      expect(api.sent.map((x) => x.body.subject)).toEqual(["Later", "Fixed"]);
    } finally {
      delete process.env.CRON_SECRET;
    }
  });

  it("honours the mail and mode switches of the label", async () => {
    await setAccountMail("hello", "draft", ADMIN);
    const refused = await call(tools, "mail_send", { account: "hello", to: ["dana@acme.example"], subject: "x", body: "y" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/may only create drafts/);
    expect((await call(tools, "mail_draft", { account: "hello", to: ["dana@acme.example"], subject: "x", body: "y" })).isError).toBe(false);

    await setAccountMail("hello", "off", ADMIN);
    const off = await call(tools, "mail_search", { account: "hello", query: "x", limit: 5 });
    expect(off.isError).toBe(true);
    expect(off.text).toMatch(/mail is turned off/);

    await setAccountMail("hello", "send", ADMIN);
    await setAccountMode("hello", "read", ADMIN);
    const ro = await call(tools, "mail_label", { account: "hello", messageId: "INBOX:1", add: ["TRASH"] });
    expect(ro.isError).toBe(true);
    expect((await call(tools, "mail_search", { account: "hello", query: "survey", limit: 5 })).isError).toBe(false);
    expect(api.sent).toEqual([]);
    expect(api.in(HELLO, "INBOX")).toHaveLength(3);
  });

  it("is a mail-only account: file, calendar and other services refuse the label with a pointer", async () => {
    const list = await call(tools, "list", { account: "hello", path: "/" });
    expect(list.isError).toBe(true);
    expect(list.text).toMatch(/Hostinger Mail/);
    const cal = await call(tools, "calendar_events", { account: "hello" });
    expect(cal.isError).toBe(true);
    const accounts = await call(tools, "accounts", {});
    expect(accounts.isError, accounts.text).toBe(false);
    expect(accounts.text).toContain("hello");
    expect(accounts.text).not.toContain(TOKEN);
    const text = buildInstructions(await loadAccounts(true), { full: true });
    expect(text).toContain("hello (Hostinger mailbox, beta, mail only, mail: can send)");
    expect(text).toMatch(/hello is a Hostinger mailbox \(beta\): mail only/);
  });
});
