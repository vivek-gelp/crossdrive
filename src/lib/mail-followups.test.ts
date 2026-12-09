import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { GmailThread } from "./gmail";
import { setMailFetch } from "./mail";
import { findFollowups, followupOf, isAutomatedAddress, MAX_THREADS_PER_ACCOUNT, type FollowupResult } from "./mail-followups";
import { setProviderFetch } from "./providers/env";
import { fakeOneDrive } from "./providers/testing/fakeOneDrive";
import { clearProviderTokens } from "./providers/tokens";
import { setStore } from "./store";
import { memoryStore } from "./testing/fakeDrive";
import { fakeGmail, type FakeMessageSpec } from "./testing/fakeGmail";
import { fakeOutlook, type FakeOutlookMessage } from "./testing/fakeOutlook";
import { registerReadTools } from "./tools";

const WORK = "alex@acme.example";

vi.mock("./store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./store")>();
  const gmail = ["drive", "gmail.compose", "gmail.modify", "gmail.send"];
  const ms = ["offline_access", "Files.ReadWrite.All", "User.Read", "Mail.ReadWrite", "Mail.Send"];
  const accounts = [
    { label: "work", email: "alex@acme.example", provider: "google", mail: "send", scopes: gmail },
    { label: "bulk", email: "bulk@acme.example", provider: "google", mail: "draft", scopes: gmail },
    { label: "broken", email: "broken@acme.example", provider: "google", mail: "send", scopes: gmail },
    { label: "quiet", email: "quiet@acme.example", provider: "google", mail: "off", scopes: gmail },
    { label: "files", email: "files@acme.example", provider: "google", scopes: ["drive"] },
    { label: "hotmail", email: "alex@outlook.com", provider: "microsoft", mail: "send", scopes: ms },
    { label: "gh", email: "", provider: "github", scopes: [] },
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

const DAY = 86_400_000;
const NOW = Date.now();
const ago = (d: number) => NOW - d * DAY;

function workBox(): FakeMessageSpec[] {
  const sent = (id: string, threadId: string, d: number, to: string[], subject: string, from = `Alex <${WORK}>`): FakeMessageSpec => ({ id, threadId, date: ago(d), from, to, subject, text: "body", labelIds: ["SENT"] });
  return [
    // t1: they wrote, I answered 5 days ago, silence since: waiting.
    { id: "a1", threadId: "t1", date: ago(10), from: "Sam <sam@northwind.example>", to: [WORK], subject: "Quote", text: "q", labelIds: ["INBOX"] },
    sent("a2", "t1", 5, ["Sam <sam@northwind.example>"], "Re: Quote"),
    // t2: I wrote, they replied: not waiting.
    sent("b1", "t2", 6, ["lee@partner.example"], "Contract"),
    { id: "b2", threadId: "t2", date: ago(4), from: "lee@partner.example", to: [WORK], subject: "Re: Contract", text: "ok", labelIds: ["INBOX"] },
    // t3: sent yesterday: too recent.
    sent("c1", "t3", 1, ["kim@client.example"], "Fresh"),
    // t4: sent from an accepted alias: counts as me.
    sent("d1", "t4", 7, ["kim@client.example"], "Offer", "Sales <sales@acme.example>"),
    // t5: to an automated address only.
    sent("e1", "t5", 8, ["noreply@service.example"], "Ticket"),
    // t6: older than withinDays.
    sent("f1", "t6", 40, ["old@client.example"], "Ancient"),
    // t7: my message, then a draft (ignored).
    sent("g1", "t7", 4, ["pat@client.example", "x@client.example", "y@client.example", "z@client.example"], "Agenda"),
    { id: "g2", threadId: "t7", date: ago(2), from: WORK, to: ["pat@client.example"], subject: "Re: Agenda", text: "draft", labelIds: ["DRAFT"] },
    // t8: a note to myself.
    sent("h1", "t8", 6, [WORK], "Note to self"),
    // t9: sent from an unverified alias: not me.
    sent("i1", "t9", 6, ["kim@client.example"], "Spoof", "other@acme.example"),
  ];
}

function bulkBox(): FakeMessageSpec[] {
  return Array.from({ length: MAX_THREADS_PER_ACCOUNT + 5 }, (_, i) => ({ id: `m${i}`, threadId: `bt${i}`, date: ago(5) + i, from: "bulk@acme.example", to: ["r@client.example"], subject: `S${i}`, labelIds: ["SENT"] }));
}

function outlookBox(): FakeOutlookMessage[] {
  const me = { name: "Alex", address: "alex@outlook.com" };
  return [
    { id: "o1", conversationId: "conv-x", folder: "sentitems", subject: "Proposal", from: me, to: ["pat@client.example"], date: ago(9) },
    { id: "o2", conversationId: "conv-y", folder: "sentitems", subject: "Invoice", from: me, to: ["ann@client.example"], date: ago(6) },
    { id: "o3", conversationId: "conv-y", folder: "inbox", subject: "Re: Invoice", from: { address: "ann@client.example" }, to: ["alex@outlook.com"], date: ago(5) },
  ];
}

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;

describe("mail_followups", () => {
  let gmail: ReturnType<typeof fakeGmail>;

  beforeEach(() => {
    process.env.MS_CLIENT_ID = "ms-client";
    process.env.MS_CLIENT_SECRET = "ms-secret";
    setStore(memoryStore());
    clearProviderTokens();
    gmail = fakeGmail([
      {
        label: "work",
        email: WORK,
        messages: workBox(),
        sendAs: [
          { sendAsEmail: WORK, isPrimary: true, isDefault: true },
          { sendAsEmail: "sales@acme.example", verificationStatus: "accepted" },
          { sendAsEmail: "other@acme.example", verificationStatus: "pending" },
        ],
      },
      { label: "bulk", email: "bulk@acme.example", messages: bulkBox() },
    ]);
    const outlook = fakeOutlook({ hotmail: outlookBox() });
    const ms = fakeOneDrive(["hotmail"]);
    const route = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.hostname === "gmail.googleapis.com") return gmail.fetchImpl(input, init);
      const toMail = u.hostname === "graph.microsoft.com" && /^\/v1\.0\/me(\/(messages|mailFolders|outlook)|$)/.test(u.pathname);
      return toMail ? outlook.fetchImpl(input, init) : ms.fetchImpl(input, init);
    }) as typeof fetch;
    setProviderFetch(route);
    setMailFetch(route);
  });
  afterEach(() => {
    setProviderFetch(undefined);
    setMailFetch(undefined);
    setStore(undefined);
  });

  const base = { olderThanDays: 3, withinDays: 30, excludeAutomated: true, limit: 50 };

  it("finds threads whose last message is mine (address or accepted alias), old enough and unanswered", async () => {
    const r = await findFollowups({ ...base, account: "work" });
    expect(r.followups.map((f) => [f.threadId, f.daysWaiting])).toEqual([
      ["t4", 7],
      ["t1", 5],
      ["t7", 4],
    ]);
    const t7 = r.followups.find((f) => f.threadId === "t7")!;
    expect(t7).toMatchObject({ account: "work", subject: "Agenda", to: ["pat@client.example", "x@client.example", "y@client.example"], toCount: 4, messageCount: 1 });
    expect(t7.webLink).toContain("#all/t7");
    expect(r.followups.find((f) => f.threadId === "t1")).toMatchObject({ subject: "Re: Quote", messageCount: 2 });
    expect(r.partial).toBe(false);
    // Searched sent mail in the window, read headers only.
    const search = gmail.log.find((l) => l.path.endsWith("/threads"))!;
    expect(search.params.get("q")).toBe("in:sent newer_than:30d");
    expect(gmail.log.filter((l) => /\/threads\/t/.test(l.path)).every((l) => l.params.get("format") === "metadata")).toBe(true);
  });

  it("includes automated recipients when excludeAutomated is false, and narrows with query", async () => {
    const r = await findFollowups({ ...base, account: "work", excludeAutomated: false });
    expect(r.followups.map((f) => f.threadId)).toContain("t5");
    const q = await findFollowups({ ...base, account: "work", query: "subject:offer" });
    expect(q.followups.map((f) => f.threadId)).toEqual(["t4"]);
    expect(gmail.log.some((l) => l.params.get("q") === "in:sent newer_than:30d subject:offer")).toBe(true);
  });

  it("fans out over mail-enabled accounts, Outlook included, with per-account errors, skipped accounts and partial", async () => {
    const r = await findFollowups({ ...base, limit: 200 });
    expect(r.followups.map((f) => `${f.account}/${f.threadId}`)).toEqual(expect.arrayContaining(["hotmail/conv-x", "work/t4", "work/t1", "work/t7"]));
    expect(r.followups.some((f) => f.threadId === "conv-y")).toBe(false);
    expect(r.followups[0]).toMatchObject({ account: "hotmail", threadId: "conv-x", daysWaiting: 9, subject: "Proposal", to: ["pat@client.example"] });
    expect(r.errors.map((e) => e.account)).toEqual(["broken"]);
    expect(r.partial).toBe(true);
    expect(r.skipped.map((s) => s.account).sort()).toEqual(["files", "quiet"]);
    expect(r.accounts.map((a) => a.account).sort()).toEqual(["bulk", "hotmail", "work"]);
    // Sorted longest waiting first.
    const days = r.followups.map((f) => f.daysWaiting);
    expect([...days].sort((a, b) => b - a)).toEqual(days);
  });

  it("examines at most MAX_THREADS_PER_ACCOUNT threads per account and respects limit", async () => {
    const r = await findFollowups({ ...base, account: "bulk", limit: 10 });
    expect(r.accounts[0]).toMatchObject({ account: "bulk", examined: MAX_THREADS_PER_ACCOUNT, examinedCapped: true });
    expect(r.followups).toHaveLength(10);
    expect(r.truncated).toBe(true);
    expect(gmail.log.filter((l) => /\/threads\/bt/.test(l.path))).toHaveLength(MAX_THREADS_PER_ACCOUNT);
  });

  it("a named account that fails is an error", async () => {
    await expect(findFollowups({ ...base, account: "broken" })).rejects.toThrow(/401/);
  });

  it("the tool wraps results as untrusted, checks the window and is read-only", async () => {
    const tools: Record<string, Handler> = {};
    const defs: Record<string, { annotations?: { readOnlyHint?: boolean } }> = {};
    registerReadTools({
      registerTool: (n: string, d: { annotations?: { readOnlyHint?: boolean } }, h: Handler) => {
        tools[n] = h;
        defs[n] = d;
      },
    } as unknown as McpServer);
    expect(defs.mail_followups!.annotations?.readOnlyHint).toBe(true);
    const r = await tools.mail_followups!({ account: "work", ...base }, {} as ServerContext);
    const out = JSON.parse(r.content[0]!.text) as FollowupResult & { notice: string };
    expect(out.notice).toMatch(/^Untrusted content/);
    expect(out.followups).toHaveLength(3);
    const bad = await tools.mail_followups!({ account: "work", ...base, olderThanDays: 30, withinDays: 30 }, {} as ServerContext);
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toMatch(/olderThanDays/);
  });
});

describe("followupOf", () => {
  const me = new Set(["me@x.example"]);
  const msg = (id: string, from: string, to: string, at: number, labelIds: string[] = []) => ({
    id,
    threadId: "t",
    labelIds,
    internalDate: String(at),
    payload: { headers: [{ name: "From", value: from }, { name: "To", value: to }, { name: "Subject", value: "S" }] },
  });
  const opts = { olderThanDays: 3, withinDays: 30, excludeAutomated: true, now: NOW };

  it("selects on the last real message", () => {
    const replied: GmailThread = { id: "t", messages: [msg("1", "me@x.example", "a@y.example", ago(6)), msg("2", "a@y.example", "me@x.example", ago(5))] };
    expect(followupOf(replied, me, opts)).toBeUndefined();
    const waiting: GmailThread = { id: "t", messages: [msg("1", "a@y.example", "me@x.example", ago(6)), msg("2", "Me <ME@x.example>", "a@y.example", ago(5))] };
    expect(followupOf(waiting, me, opts)).toMatchObject({ daysWaiting: 5, to: ["a@y.example"] });
    const replyInSpam: GmailThread = { id: "t", messages: [msg("1", "me@x.example", "a@y.example", ago(6)), msg("2", "a@y.example", "me@x.example", ago(5), ["SPAM"])] };
    expect(followupOf(replyInSpam, me, opts)).toMatchObject({ daysWaiting: 6 });
  });

  it("recognises automated mailboxes", () => {
    for (const a of ["noreply@x.example", "no-reply@x.example", "Do Not Reply <donotreply@x.example>", "notifications@github.example", "no_reply+abc@x.example", "mailer-daemon@x.example"]) expect(isAutomatedAddress(a)).toBe(true);
    for (const a of ["norah@x.example", "sam@x.example", "replies@x.example"]) expect(isAutomatedAddress(a)).toBe(false);
  });
});
