import { beforeEach, describe, expect, it } from "vitest";
import { header } from "./gmail";
import { HostingerError, HostingerMailClient, hostingerId, hostingerMailboxes, parseHeaderBlock, parseHostingerId, toHostingerSearch, type DraftRefs, type DraftReply, type HostingerMessage } from "./hostinger";
import type { MimeInput } from "./mime";
import { fakeToken } from "./testing/fake-token";
import { fakeHostinger, type FakeHostinger, type FakeHostingerMessage } from "./testing/fakeHostinger";

const TOKEN = fakeToken("-", "hmail", "test", "one");
const BOX = "mbx-hello";
const ME = "hello@megagrid.example";
const T0 = Date.UTC(2026, 10, 20, 9, 0, 0);

function mailbox(): FakeHostingerMessage[] {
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
      replyTo: "Sam Desk <desk@northwind.example>",
      text: "Please find the survey attached.",
      html: "<p>Please find the <b>survey</b> attached.</p>",
      attachments: [
        { id: "att-1", filename: "Survey.csv", contentType: "text/csv", content: "site,kw\nNeppathur,250" },
        { id: "att-2", filename: "logo.png", contentType: "image/png", content: "png-bytes", inline: true, contentId: "<logo@northwind.example>" },
      ],
    },
    { folder: "Sent", subject: "Re: Site survey", from: { address: ME }, to: ["sam@northwind.example"], date: T0 + 3_600_000, messageId: "<a2@megagrid.example>", inReplyTo: "<a1@northwind.example>", references: ["<a1@northwind.example>"], text: "Thanks, reviewing." },
    {
      folder: "INBOX",
      subject: "Re: Site survey",
      from: { name: "Sam", address: "sam@northwind.example" },
      to: [ME],
      date: T0 + 7_200_000,
      messageId: "<a3@northwind.example>",
      inReplyTo: "<a2@megagrid.example>",
      references: ["<a1@northwind.example>", "<a2@megagrid.example>"],
      text: "Any update?",
    },
    { folder: "INBOX", subject: "Weekly digest", from: { address: "news@example.com" }, to: [ME], date: T0 - 86_400_000, messageId: "<n1@example.com>", text: "News", flags: ["\\Flagged"] },
  ];
}

function memoryRefs(): DraftRefs & { rows: Map<number, DraftReply> } {
  const rows = new Map<number, DraftReply>();
  return { rows, get: async (uid) => rows.get(uid), set: async (uid, v) => void rows.set(uid, v), remove: async (uid) => void rows.delete(uid) };
}

const parts = (over: Partial<MimeInput> = {}): MimeInput => ({ from: `Megagrid <${ME}>`, to: ["Dana <dana@acme.example>"], subject: "Quote", text: "Hi Dana", ...over });
const msg = (over: Partial<HostingerMessage>): HostingerMessage => ({ uid: 1, ...over });

describe("Hostinger ids", () => {
  it("joins and splits folder and uid on the last colon", () => {
    expect(hostingerId("INBOX", 42)).toBe("INBOX:42");
    expect(parseHostingerId("INBOX:42")).toEqual({ folder: "INBOX", uid: 42 });
    expect(parseHostingerId("Clients:2026:7")).toEqual({ folder: "Clients:2026", uid: 7 });
  });

  it("refuses anything that is not <folder>:<uid>", () => {
    for (const bad of ["42", "INBOX:", ":42", "INBOX:0", "INBOX:4x", "18c2f0a9d1e3b7aa", "INBOX:-1", "..:42", ".:42"]) expect(() => parseHostingerId(bad), bad).toThrow(/not a Hostinger mail id/);
  });
});

describe("toHostingerSearch", () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);

  it("maps Gmail operators to the search body and the folder scope", () => {
    const q = toHostingerSearch('from:sam@northwind.example subject:"site survey" in:inbox is:starred after:2026/11/1 before:2026-12-01 larger:2M quarterly report', now);
    expect(q.scope).toEqual({ kind: "system", label: "INBOX" });
    expect(q.body).toEqual({ from: "sam@northwind.example", header: "Subject:site survey", flags: ["\\Flagged"], since: "2026-11-01", before: "2026-12-01", larger: 2 * 1024 * 1024, text: "quarterly report" });
    expect(q.filtered).toBe(false);
  });

  it("keeps the API from OR-ing header terms: the second travels as a header match, a third is checked on the results", () => {
    const q = toHostingerSearch("from:sam to:hello cc:team", now);
    expect(q.body).toEqual({ from: "sam", header: "To:hello" });
    expect(q.filtered).toBe(true);
    expect(q.keep(msg({ cc: [{ address: "team@northwind.example" }] }))).toBe(true);
    expect(q.keep(msg({ cc: [{ address: "other@northwind.example" }] }))).toBe(false);
  });

  it("checks unread and attachments on the results, and counts days back from now", () => {
    const q = toHostingerSearch("is:unread has:attachment newer_than:7d", now);
    expect(q.body).toEqual({ since: "2026-12-12" });
    expect(q.keep(msg({ unseen: true, attachments: [{ id: "a", inline: false }] }))).toBe(true);
    expect(q.keep(msg({ unseen: false, attachments: [{ id: "a", inline: false }] }))).toBe(false);
    expect(q.keep(msg({ unseen: true, attachments: [{ id: "a", inline: true }] }))).toBe(false);
    expect(toHostingerSearch("older_than:30d is:read", now).body).toEqual({ before: "2026-11-19", flags: ["\\Seen"] });
  });

  it("reads folder names, system or not, and searches every folder for in:anywhere", () => {
    expect(toHostingerSearch("in:sent").scope).toEqual({ kind: "system", label: "SENT" });
    expect(toHostingerSearch("label:Clients").scope).toEqual({ kind: "named", name: "Clients" });
    expect(toHostingerSearch("in:anywhere invoice").scope).toEqual({ kind: "all" });
    expect(toHostingerSearch("").scope).toEqual({ kind: "default" });
  });

  it("refuses what it cannot express instead of ignoring it", () => {
    expect(() => toHostingerSearch("invoice -from:noreply")).toThrow(/cannot exclude/);
    expect(() => toHostingerSearch("from:a OR from:b")).toThrow(/no OR/);
    expect(() => toHostingerSearch("after:yesterday")).toThrow(/YYYY-MM-DD/);
    expect(() => toHostingerSearch("newer_than:2w")).toThrow(/number of days/);
    expect(() => toHostingerSearch("larger:big")).toThrow(/size in bytes/);
    for (const q of ["invoice filename:pdf", "is:important", "has:drive", "category:updates"]) expect(() => toHostingerSearch(q), q).toThrow(/does not understand/);
    // Inherited object keys are not operators or folders, and a word with a colon stays a word.
    expect(toHostingerSearch("constructor:x re:invoice").body).toEqual({ text: "constructor:x re:invoice" });
    expect(toHostingerSearch("in:constructor").scope).toEqual({ kind: "named", name: "constructor" });
  });
});

describe("parseHeaderBlock", () => {
  it("unfolds continuation lines and keeps the first occurrence of a header", () => {
    const h = parseHeaderBlock("Received: one\r\nReferences: <a@x>\r\n <b@x>\r\nReply-To: desk@x.example\r\nReceived: two\r\nnot a header\r\n");
    expect(h.get("references")).toBe("<a@x> <b@x>");
    expect(h.get("reply-to")).toBe("desk@x.example");
    expect(h.get("received")).toBe("one");
  });
});

describe("HostingerMailClient", () => {
  let api: FakeHostinger;
  let refs: ReturnType<typeof memoryRefs>;
  let client: HostingerMailClient;
  const waits: number[] = [];

  beforeEach(() => {
    api = fakeHostinger({ tokens: { [TOKEN]: [BOX] }, mailboxes: { [BOX]: { address: ME, messages: mailbox(), folders: [{ path: "Clients" }] } } });
    refs = memoryRefs();
    waits.length = 0;
    client = new HostingerMailClient({ token: TOKEN, mailboxId: BOX, address: ME, fetchImpl: api.fetchImpl, draftRefs: refs, sleep: async (ms) => void waits.push(ms) });
  });

  it("lists the mailboxes a token reaches and reports a rejected token by status only", async () => {
    expect(await hostingerMailboxes(TOKEN, api.fetchImpl)).toEqual([{ resourceId: BOX, address: ME }]);
    const bad = fakeToken("-", "hmail", "test", "wrong");
    const err = (await hostingerMailboxes(bad, api.fetchImpl).catch((e: unknown) => e)) as HostingerError;
    expect(err).toBeInstanceOf(HostingerError);
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(bad);
  });

  it("reads a message in Gmail's shape: labels from folder and flags, bodies, Reply-To and attachments", async () => {
    const m = await client.getMessage("INBOX:1", "full");
    expect(m).toMatchObject({ id: "INBOX:1", threadId: "INBOX:1", labelIds: ["INBOX", "UNREAD"], internalDate: String(T0) });
    expect(header(m.payload, "From")).toBe("Sam <sam@northwind.example>");
    expect(header(m.payload, "To")).toBe(ME);
    expect(header(m.payload, "Cc")).toBe("team@northwind.example");
    expect(header(m.payload, "Reply-To")).toBe("desk@northwind.example");
    expect(header(m.payload, "Message-ID")).toBe("<a1@northwind.example>");
    const byId = Object.fromEntries((m.payload?.parts ?? []).map((p) => [p.partId, p]));
    expect(Buffer.from(byId.text!.body!.data!, "base64url").toString()).toBe("Please find the survey attached.");
    expect(Buffer.from(byId.html!.body!.data!, "base64url").toString()).toContain("<b>survey</b>");
    expect(byId["att-1"]).toMatchObject({ filename: "Survey.csv", mimeType: "text/csv", body: { attachmentId: "att-1", size: 21 } });
    expect(byId["att-2"]!.headers).toEqual([{ name: "Content-ID", value: "<logo@northwind.example>" }]);
    const starred = await client.getMessage("INBOX:3", "metadata");
    expect(starred.labelIds).toEqual(["INBOX", "STARRED"]);
    const file = await client.getAttachment("INBOX:1", "att-1");
    expect(Buffer.from(file.data, "base64url").toString()).toBe("site,kw\nNeppathur,250");
  });

  it("searches Inbox, Sent and other folders but not Drafts, Junk or Trash, one result per message, newest first", async () => {
    api.mailboxes.get(BOX)!.messages.push({ uid: 1, folder: "Trash", subject: "Site survey old", from: { address: "sam@northwind.example" }, date: T0 - 1000, text: "x" });
    const r = await client.listThreads({ q: "survey", maxResults: 10 });
    expect(r.threads!.map((t) => t.id)).toEqual(["INBOX:2", "Sent:1", "INBOX:1"]);
    expect(r.resultSizeEstimate).toBe(3);
    const searched = api.log.filter((l) => l.path.includes("/messages/search")).map((l) => decodeURIComponent(l.path.split("/folders/")[1]!.split("/")[0]!));
    expect(searched.sort()).toEqual(["Archive", "Clients", "INBOX", "Sent"]);
    const summary = await client.getThread("INBOX:2", "metadata");
    expect(summary.messages).toHaveLength(1);
    expect(header(summary.messages![0]!.payload, "Subject")).toBe("Re: Site survey");
    const trash = await client.listThreads({ q: "in:trash survey", maxResults: 10 });
    expect(trash.threads!.map((t) => t.id)).toEqual(["Trash:1"]);
    await expect(client.listThreads({ q: "in:Nope x", maxResults: 5 })).rejects.toThrow(/No folder "Nope"/);
  });

  it("cuts a search at the limit across folders and pages on from where each folder stopped", async () => {
    const first = await client.listThreads({ q: "survey", maxResults: 2 });
    expect(first.threads!.map((t) => t.id)).toEqual(["INBOX:2", "Sent:1"]);
    const second = await client.listThreads({ q: "survey", maxResults: 2, pageToken: first.nextPageToken });
    expect(second.threads!.map((t) => t.id)).toEqual(["INBOX:1"]);
    expect(second.nextPageToken).toBeUndefined();

    const inbox = await client.listThreads({ q: "in:inbox", maxResults: 2 });
    expect(inbox.threads!.map((t) => t.id)).toEqual(["INBOX:2", "INBOX:1"]);
    const rest = await client.listThreads({ q: "in:inbox", maxResults: 2, pageToken: inbox.nextPageToken });
    expect(rest.threads!.map((t) => t.id)).toEqual(["INBOX:3"]);
    expect(rest.nextPageToken).toBeUndefined();
    for (const bad of ["abc", "2", Buffer.from('{"v":1,"o":{"INBOX":-5}}').toString("base64url")]) await expect(client.listThreads({ q: "", maxResults: 2, pageToken: bad }), bad).rejects.toThrow(/Invalid pageToken/);
  });

  it("rebuilds a conversation from References, whichever message is asked for", async () => {
    for (const id of ["INBOX:1", "Sent:1", "INBOX:2"]) {
      const fresh = new HostingerMailClient({ token: TOKEN, mailboxId: BOX, address: ME, fetchImpl: api.fetchImpl });
      const t = await fresh.getThread(id, "full");
      expect(t.id, id).toBe("INBOX:1");
      expect(t.messages!.map((m) => m.id)).toEqual(["INBOX:1", "Sent:1", "INBOX:2"]);
      expect(t.messages!.every((m) => m.threadId === "INBOX:1")).toBe(true);
      // The newest message is someone else's: it carries the References a reply needs.
      expect(header(t.messages![2]!.payload, "References")).toBe("<a1@northwind.example> <a2@megagrid.example>");
    }
    const alone = await client.getThread("INBOX:3", "full");
    expect(alone.messages!.map((m) => m.id)).toEqual(["INBOX:3"]);
    // A reply that was archived or filed still belongs to the conversation.
    await client.modifyMessage("INBOX:2", [], ["INBOX"]);
    const filed = await new HostingerMailClient({ token: TOKEN, mailboxId: BOX, address: ME, fetchImpl: api.fetchImpl }).getThread("Sent:1", "metadata");
    expect(filed.messages!.map((m) => m.id)).toEqual(["INBOX:1", "Sent:1", "Archive:1"]);
  });

  it("lists folders as labels with the system ones mapped", async () => {
    const labels = await client.listLabels();
    expect(labels.filter((l) => l.type === "system").map((l) => l.id)).toEqual(["INBOX", "SENT", "DRAFT", "SPAM", "TRASH", "UNREAD", "STARRED"]);
    expect(labels.find((l) => l.id === "INBOX")).toMatchObject({ messagesTotal: 3, messagesUnread: 1 });
    expect(labels.filter((l) => l.type === "user").map((l) => l.id)).toEqual(["Archive", "Clients"]);
    expect(await client.createLabel("Vendors")).toEqual({ id: "Vendors", name: "Vendors", type: "user" });
    expect((await client.listLabels()).some((l) => l.id === "Vendors")).toBe(true);
  });

  it("changes flags in place and moves between folders, returning the new id; never deletes", async () => {
    const read = await client.modifyMessage("INBOX:1", ["STARRED"], ["UNREAD"]);
    expect(read).toMatchObject({ id: "INBOX:1", labelIds: ["INBOX", "STARRED"] });
    const archived = await client.modifyMessage("INBOX:1", [], ["INBOX"]);
    expect(archived).toMatchObject({ id: "Archive:1", labelIds: ["Archive", "STARRED"] });
    const filed = await client.modifyMessage("Archive:1", ["Clients"], []);
    expect(filed.id).toBe("Clients:1");
    const trashed = await client.modifyMessage("Clients:1", ["TRASH"], []);
    expect(trashed).toMatchObject({ id: "Trash:1", labelIds: expect.arrayContaining(["TRASH"]) });
    const back = await client.modifyMessage("Trash:1", [], ["TRASH"]);
    expect(back.id).toBe("INBOX:4");
    expect(api.deletes).toBe(0);
    await expect(client.modifyMessage("INBOX:3", ["Nope"], [])).rejects.toThrow(/Unknown label "Nope"/);
    await expect(client.modifyMessage("INBOX:3", ["Clients", "Archive"], [])).rejects.toThrow(/one folder at a time/);
    await expect(client.modifyMessage("INBOX:3", ["SENT"], [])).rejects.toThrow(/SENT cannot be added or removed/);
  });

  it("applies a thread change to each message of the conversation and leaves Sent mail where it is", async () => {
    const t = await client.modifyThread("INBOX:2", [], ["INBOX", "UNREAD"]);
    expect(t.messages!.map((m) => m.id).sort()).toEqual(["Archive:1", "Archive:2", "Sent:1"]);
    expect(api.in(BOX, "INBOX").map((m) => m.subject)).toEqual(["Weekly digest"]);
    expect(api.in(BOX, "Archive").every((m) => m.seen !== false)).toBe(true);
  });

  it("sends JSON built from the parts, never retries a send, and returns the sent copy's id", async () => {
    const sent = await client.sendMessage("raw-unused", undefined, parts({ cc: ["Lee <lee@acme.example>"], bcc: ["boss@megagrid.example"], html: "<p>Hi Dana</p>", attachments: [{ filename: "Quote.txt", mimeType: "text/plain", bytes: Buffer.from("quote body") }] }));
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]!.body).toEqual({
      to: ["dana@acme.example"],
      cc: ["lee@acme.example"],
      bcc: ["boss@megagrid.example"],
      subject: "Quote",
      displayName: "Megagrid",
      text: "Hi Dana",
      html: "<p>Hi Dana</p>",
      attachments: [{ filename: "Quote.txt", content: Buffer.from("quote body").toString("base64"), contentType: "text/plain" }],
    });
    expect(sent).toMatchObject({ id: "Sent:2", threadId: "Sent:2", labelIds: ["SENT"] });
    expect(sent.warning).toBeUndefined();
    expect(waits).toEqual([700]);
    api.failSend = 503;
    await expect(client.sendMessage("raw", undefined, parts())).rejects.toThrow(/Hostinger Mail API 503/);
    expect(api.log.filter((l) => l.method === "POST" && l.path.endsWith("/send"))).toHaveLength(2);
    await expect(client.sendMessage("raw-only")).rejects.toThrow(/needs the message as parts/);
  });

  it("waits for the sent copy and says so, without an id, when it has not appeared", async () => {
    api.sentDelay = 1;
    const late = await client.sendMessage("raw", undefined, parts({ subject: "Late copy" }));
    expect(late.id).toBe("Sent:2");
    expect(waits).toEqual([700, 1500]);
    api.sentDelay = 9;
    waits.length = 0;
    const missing = await client.sendMessage("raw", undefined, parts({ subject: "No copy yet" }));
    expect(missing).toMatchObject({ id: "", threadId: "" });
    expect(missing.warning).toMatch(/accepted the message for delivery.*do not send it again/);
    expect(waits).toEqual([700, 1500, 2500]);
    expect(api.sent).toHaveLength(2);
  });

  it("answers a message by passing its uid and folder, so Hostinger sets the reply headers", async () => {
    const sent = await client.sendMessage("raw", "INBOX:2", parts({ to: ["sam@northwind.example"], subject: "Re: Site survey" }));
    expect(api.sent[0]!.body.inReplyTo).toEqual({ uid: 2, folder: "INBOX" });
    expect(sent).toMatchObject({ id: "Sent:2", threadId: "INBOX:2" });
    const copy = api.in(BOX, "Sent").at(-1)!;
    expect(copy.inReplyTo).toBe("<a3@northwind.example>");
    expect(copy.references).toEqual(["<a1@northwind.example>", "<a2@megagrid.example>", "<a3@northwind.example>"]);
    // A Gmail-style thread id is not a message here: nothing is passed.
    await client.sendMessage("raw", "18c2f0a9d1e3b7aa", parts());
    expect(api.sent[1]!.body.inReplyTo).toBeUndefined();
  });

  it("creates, replaces and discards drafts, remembering which message a draft answers", async () => {
    const d = await client.createDraft("raw", "INBOX:2", parts({ to: ["sam@northwind.example"], subject: "Re: Site survey", text: "v1" }));
    expect(d).toMatchObject({ id: "Drafts:1", message: { threadId: "INBOX:2", labelIds: ["DRAFT"] } });
    expect(refs.rows.get(1)).toEqual({ replyTo: "INBOX:2", messageId: "a3@northwind.example" });
    expect(await client.draftThreading("Drafts:1")).toEqual({ threadId: "INBOX:2" });
    const listed = await client.listDrafts({ maxResults: 10 });
    expect(listed.drafts!.map((x) => x.id)).toEqual(["Drafts:1"]);

    const up = await client.updateDraft("Drafts:1", "raw", "INBOX:2", parts({ to: ["sam@northwind.example"], subject: "Re: Site survey", text: "v2" }));
    expect(up.id).toBe("Drafts:2");
    expect([...refs.rows]).toEqual([[2, { replyTo: "INBOX:2", messageId: "a3@northwind.example" }]]);
    expect(api.in(BOX, "Drafts").map((m) => m.text)).toEqual(["v2"]);

    const gone = await client.trashDraft("Drafts:2");
    expect(gone).toEqual({ id: "Drafts:2", messageId: "Drafts:2" });
    expect(api.in(BOX, "Drafts")).toEqual([]);
    expect(api.in(BOX, "Trash").map((m) => m.text)).toEqual(["v2"]);
    expect(refs.rows.size).toBe(0);
    expect(api.deletes).toBe(0);
    await expect(client.trashDraft("INBOX:1")).rejects.toThrow(/INBOX:1 is not a draft/);
  });

  it("sends a draft by reading it back, answering the remembered message, then moving the draft to Trash", async () => {
    const d = await client.createDraft(
      "raw",
      "INBOX:2",
      parts({ to: ["sam@northwind.example"], cc: ["lee@acme.example"], subject: "Re: Site survey", text: "Here it is", html: "<p>Here it is</p>", attachments: [{ filename: "Quote.txt", mimeType: "text/plain", bytes: Buffer.from("quote body") }] }),
    );
    const sent = await client.sendDraft(d.id);
    expect(api.sent[0]!.body).toEqual({
      to: ["sam@northwind.example"],
      cc: ["lee@acme.example"],
      subject: "Re: Site survey",
      displayName: "Megagrid",
      text: "Here it is",
      html: "<p>Here it is</p>",
      attachments: [{ filename: "Quote.txt", content: Buffer.from("quote body").toString("base64"), contentType: "text/plain" }],
      inReplyTo: { uid: 2, folder: "INBOX" },
    });
    expect(sent).toMatchObject({ id: "Sent:2", threadId: "INBOX:2" });
    expect(sent.warning).toBeUndefined();
    expect(api.in(BOX, "Drafts")).toEqual([]);
    expect(api.in(BOX, "Trash")).toHaveLength(1);
    expect(refs.rows.size).toBe(0);
    expect(api.deletes).toBe(0);
  });

  it("finds the answered message again after it moved, and says so when it is gone for good", async () => {
    const d = await client.createDraft("raw", "INBOX:2", parts({ to: ["sam@northwind.example"], subject: "Re: Site survey" }));
    await client.modifyMessage("INBOX:2", [], ["INBOX"]);
    // Updating keeps the remembered Message-ID although INBOX:2 no longer exists.
    const up = await client.updateDraft(d.id, "raw", "INBOX:2", parts({ to: ["sam@northwind.example"], subject: "Re: Site survey", text: "v2" }));
    const sent = await client.sendDraft(up.id);
    expect(api.sent[0]!.body.inReplyTo).toEqual({ uid: 1, folder: "Archive" });
    expect(sent.warning).toBeUndefined();

    const d2 = await client.createDraft("raw", "INBOX:1", parts({ to: ["sam@northwind.example"], subject: "Re: Site survey" }));
    const box = api.mailboxes.get(BOX)!;
    box.messages.splice(box.messages.findIndex((m) => m.folder === "INBOX" && m.uid === 1), 1);
    const lost = await client.sendDraft(d2.id);
    expect(api.sent[1]!.body.inReplyTo).toBeUndefined();
    expect(lost.warning).toMatch(/could not be found any more.*new conversation/);
    // A direct reply to an id that is gone sends nothing and is not mistaken for a missing draft (404).
    const err = (await client.sendMessage("raw", "INBOX:1", parts()).catch((e: unknown) => e)) as HostingerError;
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/nothing was sent/);
    expect(api.sent).toHaveLength(2);
  });

  it("keeps failures around a draft's reply note loud", async () => {
    const broken: DraftRefs = { get: async () => Promise.reject(new Error("store down")), set: async () => Promise.reject(new Error("store down")), remove: async () => undefined };
    const c2 = new HostingerMailClient({ token: TOKEN, mailboxId: BOX, address: ME, fetchImpl: api.fetchImpl, draftRefs: broken, sleep: async () => undefined });
    await expect(c2.createDraft("raw", "INBOX:2", parts())).rejects.toThrow(/could not be recorded as part of its conversation \(store down\)\. The draft was moved to Trash/);
    expect(api.in(BOX, "Drafts")).toEqual([]);
    expect(api.in(BOX, "Trash")).toHaveLength(1);
    // A plain draft needs no note; sending it must still read the note first, and fails before anything is sent.
    const plain = await c2.createDraft("raw", undefined, parts());
    await expect(c2.sendDraft(plain.id)).rejects.toThrow(/store down/);
    expect(api.sent).toEqual([]);
    expect(api.in(BOX, "Drafts")).toHaveLength(1);
  });

  it("does not repeat a draft replace after an unclear answer", async () => {
    const d = await client.createDraft("raw", undefined, parts());
    let puts = 0;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT") {
        puts++;
        await api.fetchImpl(input, init);
        return new Response("bad gateway", { status: 502 });
      }
      return api.fetchImpl(input, init);
    }) as typeof fetch;
    const c2 = new HostingerMailClient({ token: TOKEN, mailboxId: BOX, address: ME, fetchImpl: flaky, draftRefs: refs });
    await expect(c2.updateDraft(d.id, "raw", undefined, parts({ text: "v2" }))).rejects.toThrow(/Hostinger Mail API 502/);
    expect(puts).toBe(1);
  });

  it("refuses to send a draft without recipients, and a failed send leaves the draft in place", async () => {
    const empty = await client.createDraft("raw", undefined, parts({ to: [] }));
    await expect(client.sendDraft(empty.id)).rejects.toThrow(/has no recipients\. Nothing was sent/);
    const d = await client.createDraft("raw", undefined, parts());
    api.failSend = 500;
    await expect(client.sendDraft(d.id)).rejects.toThrow(/Hostinger Mail API 500/);
    expect(api.sent).toEqual([]);
    expect(api.in(BOX, "Drafts")).toHaveLength(2);
  });

  it("lists recent Sent mail for follow-ups and offers only the mailbox's own address as sender", async () => {
    expect(await client.listSentMessages({ since: new Date(T0 - 86_400_000), max: 10 })).toEqual(["Sent:1"]);
    expect(await client.listSentMessages({ since: new Date(T0 + 5 * 86_400_000), max: 10 })).toEqual([]);
    expect(await client.listSendAs()).toEqual([{ sendAsEmail: ME, displayName: "", isPrimary: true, verificationStatus: "accepted", signature: "" }]);
  });

  it("explains a token that no longer covers the mailbox, without the token", async () => {
    const other = new HostingerMailClient({ token: TOKEN, mailboxId: "mbx-other", address: "x@megagrid.example", fetchImpl: api.fetchImpl });
    const err = (await other.getMessage("INBOX:1", "metadata").catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/Hostinger Mail API 403.*does not cover this mailbox; replace it on \/connect/);
    expect(err.message).not.toContain(TOKEN);
  });
});
