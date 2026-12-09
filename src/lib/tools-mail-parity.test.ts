import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { readAudit } from "./testing/audit";
import { readAudit as readAuditAll } from "./audit";
import { FOLDER_MIME } from "./drive";
import { setMailFetch } from "./mail";
import { getAccount, setStore } from "./store";
import { fakeDrive, memoryStore, type FakeFile } from "./testing/fakeDrive";
import { fakeGmail, type FakeMessageSpec } from "./testing/fakeGmail";
import { registerAllTools, setDriveFetch } from "./tools";

const WORK = "alex@acme.example";
const GMAIL = ["drive", "gmail.compose", "gmail.modify", "gmail.send"];

vi.mock("./store", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./store")>();
  const accounts = [
    { label: "work", email: "alex@acme.example", mail: "send" },
    { label: "drafty", email: "kim@acme.example", mail: "draft" },
  ].map((a) => ({ ...a, refresh_token: "r", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive", "gmail.compose", "gmail.modify", "gmail.send"] }));
  return {
    ...orig,
    accessTokenFor: async (a: { label: string }) => `tok-${a.label}`,
    getAccount: async (label: string) => {
      const a = accounts.find((x) => x.label === label);
      if (!a) throw new Error(`No connected account labelled "${label}"`);
      return a;
    },
    loadAccounts: async () => accounts,
  };
});

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function collect(register: (s: McpServer) => void) {
  const tools: Record<string, Handler> = {};
  const server = { registerTool: (name: string, _d: unknown, h: Handler) => void (tools[name] = h) } as unknown as McpServer;
  register(server);
  return tools;
}

let gmail: ReturnType<typeof fakeGmail>;

async function call(tools: Record<string, Handler>, name: string, args: Record<string, unknown>) {
  const r = await tools[name]!(args, {} as ServerContext);
  const text = r.content[0]?.text ?? "";
  for (const m of [...gmail.sent, ...Object.values(gmail.drafts)]) if (m.text) m.text = m.text.replace(/\r\n/g, "\n");
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

const T0 = Date.UTC(2026, 10, 1, 9, 0, 0);
const GMAIL_SIG = '<div>Alex Doe<br><b>Acme</b><script>alert(1)</script></div>';

function messages(): FakeMessageSpec[] {
  return [
    {
      id: "a1",
      threadId: "ta",
      date: T0,
      from: "Sam <sam@northwind.example>",
      to: [WORK],
      subject: "Survey report",
      text: "Please find the survey attached.",
      attachments: [{ filename: "Survey.pdf", mimeType: "application/pdf", size: 8, content: "%PDF-1.4" }],
    },
    {
      id: "h1",
      threadId: "th",
      date: T0,
      from: "Lender <loans@lender.example>",
      to: [WORK],
      cc: ["ops@acme.example"],
      subject: "Statement",
      html: '<html><head><style>p{color:red}</style></head><body><p>See <img src="cid:logo"> <b>here</b></p><script>x()</script></body></html>',
      attachments: [
        { filename: "logo.png", mimeType: "image/png", size: 4, content: "\u0089PNG", contentId: "logo" },
        { filename: "terms.txt", mimeType: "text/plain", size: 5, content: "terms" },
      ],
    },
    { id: "big1", threadId: "tbig", date: T0, from: "x@y.example", to: [WORK], subject: "Huge", text: "big", attachments: [{ filename: "huge.bin", mimeType: "application/octet-stream", size: 21 * 1024 * 1024 }] },
    { id: "fw1", threadId: "tfw", date: T0, from: "x@y.example", to: [WORK], subject: "FW: already", text: "x" },
  ];
}

function driveFiles(): Record<string, FakeFile> {
  return {
    root: { id: "root", name: "My Drive", mimeType: FOLDER_MIME, owners: [{ emailAddress: WORK }] },
    logo: { id: "logo", name: "logo.png", mimeType: "image/png", parents: ["root"], owners: [{ emailAddress: WORK }], size: "4", content: "PNGx" },
  };
}

describe("mail parity: sender, signatures, aliases, drafts, forward, inline parts, labels", () => {
  let tools: Record<string, Handler>;
  const SEND_AS = () => [
    { sendAsEmail: WORK, displayName: "Alex Doe", isPrimary: true, isDefault: true, signature: GMAIL_SIG },
    { sendAsEmail: "sales@acme.example", displayName: "Acme Sales", verificationStatus: "accepted", signature: "<p>Acme Sales team</p>" },
    { sendAsEmail: "pending@acme.example", displayName: "Pending", verificationStatus: "pending", signature: "" },
  ];

  beforeEach(async () => {
    setStore(memoryStore());
    for (const l of ["work", "drafty"]) {
      const a = await getAccount(l);
      delete a.mailFromName;
      delete a.mailSignature;
    }
    tools = collect(registerAllTools);
    gmail = fakeGmail([
      { label: "work", email: WORK, messages: messages(), sendAs: SEND_AS() },
      { label: "drafty", email: "kim@acme.example", messages: [{ id: "k1", threadId: "tk", date: T0, from: "Sam <sam@northwind.example>", to: ["kim@acme.example"], subject: "Hello", text: "Hi Kim" }] },
    ]);
    setMailFetch(gmail.fetchImpl);
    setDriveFetch(fakeDrive([{ label: "work", email: WORK, scopes: GMAIL }], driveFiles()).fetchImpl);
  });
  afterEach(() => {
    setMailFetch(undefined);
    setDriveFetch(undefined);
    setStore(undefined);
    vi.unstubAllEnvs();
  });

  describe("sender name and signature", () => {
    it("uses Gmail's display name and appends its signature (sanitised) to both parts", async () => {
      const r = await call(tools, "mail_send", { account: "work", to: ["sam@northwind.example"], subject: "Hi", body: "Hello Sam" });
      expect(r.isError, r.text).toBe(false);
      expect(r.json).toMatchObject({ from: `Alex Doe <${WORK}>`, signature: "gmail" });
      const m = gmail.sent[0]!;
      expect(m.headers.from).toBe(`Alex Doe <${WORK}>`);
      expect(m.text).toBe("Hello Sam\n\n-- \nAlex Doe\nAcme");
      expect(m.html).toContain("<p>Hello Sam</p><br><br><div>Alex Doe<br><b>Acme</b></div>");
      expect(m.html).not.toContain("script");
      // One send-as lookup per request.
      expect(gmail.log.filter((l) => l.path.endsWith("/settings/sendAs"))).toHaveLength(1);
    });

    it("prefers the owner's /connect name and signature, and signature=false leaves it out", async () => {
      const a = await getAccount("work");
      a.mailFromName = "Doe, Alex";
      a.mailSignature = "Alex\nAcme <Sales>";
      const r = await call(tools, "mail_draft", { account: "work", to: ["sam@northwind.example"], subject: "Hi", body: "Hello" });
      expect(r.json).toMatchObject({ from: `"Doe, Alex" <${WORK}>`, signature: "connect" });
      const d = gmail.drafts[r.json!.draftId as string]!;
      expect(d.headers.from).toBe(`"Doe, Alex" <${WORK}>`);
      expect(d.text).toBe("Hello\n\n-- \nAlex\nAcme <Sales>");
      expect(d.html).toContain("<br><br>Alex<br>Acme &lt;Sales&gt;");
      // Both overrides set: no send-as lookup needed.
      expect(gmail.log.some((l) => l.path.endsWith("/settings/sendAs"))).toBe(false);

      const off = await call(tools, "mail_draft", { account: "work", to: ["sam@northwind.example"], subject: "Hi", body: "Hello", signature: false });
      expect(off.json).toMatchObject({ signature: "none" });
      expect(gmail.drafts[off.json!.draftId as string]!.text).toBe("Hello");
    });

    it("sends with the bare address and a warning when the send-as settings cannot be read", async () => {
      gmail = fakeGmail([{ label: "work", email: WORK, messages: messages(), sendAs: "error" }]);
      setMailFetch(gmail.fetchImpl);
      const r = await call(tools, "mail_send", { account: "work", to: ["sam@northwind.example"], subject: "Hi", body: "Hello" });
      expect(r.isError, r.text).toBe(false);
      expect(r.json!.from).toBe(WORK);
      expect((r.json!.warnings as string[])[0]).toMatch(/Could not read the account's send-as settings .*; used the bare address and no Gmail signature\.$/);
      expect(gmail.sent[0]!.text).toBe("Hello");
    });
  });

  describe("send-as aliases", () => {
    it("mail_aliases lists the send-as addresses with their state and the /connect settings", async () => {
      (await getAccount("work")).mailFromName = "Alex";
      const r = await call(tools, "mail_aliases", { account: "work" });
      expect(r.json!.aliases).toEqual([
        { address: WORK, displayName: "Alex Doe", isPrimary: true, verificationStatus: "accepted", hasSignature: true, usable: true },
        { address: "sales@acme.example", displayName: "Acme Sales", isPrimary: false, verificationStatus: "accepted", hasSignature: true, usable: true },
        { address: "pending@acme.example", displayName: "Pending", isPrimary: false, verificationStatus: "pending", hasSignature: false, usable: false },
      ]);
      expect(r.json!.connectSettings).toEqual({ senderName: "Alex", signature: false });
    });

    it("sends from a verified alias with its own name and signature, and audits the sender", async () => {
      (await getAccount("work")).mailSignature = "Owner signature";
      const r = await call(tools, "mail_send", { account: "work", from: "Sales@Acme.example", to: ["sam@northwind.example"], subject: "Offer", body: "Hi" });
      expect(r.isError, r.text).toBe(false);
      expect(gmail.sent[0]!.headers.from).toBe("Acme Sales <sales@acme.example>");
      expect(gmail.sent[0]!.text).toBe("Hi\n\n-- \nAcme Sales team");
      expect((await readAudit(1))[0]).toMatchObject({ tool: "mail_send", sender: "sales@acme.example" });
    });

    it("refuses an unverified or unknown from address before anything is sent", async () => {
      const pending = await call(tools, "mail_send", { account: "work", from: "pending@acme.example", to: ["sam@northwind.example"], subject: "s", body: "b" });
      expect(pending.text).toMatch(/pending@acme.example is not verified \(pending\)\. work can send as: alex@acme.example, sales@acme.example\. Nothing was sent\./);
      const other = await call(tools, "mail_reply", { account: "work", threadId: "ta", body: "b", replyAll: false, from: "ceo@acme.example" });
      expect(other.text).toMatch(/ceo@acme.example is not a send-as address of this account/);
      const draft = await call(tools, "mail_draft", { account: "work", from: "nobody@else.example", to: ["sam@northwind.example"], subject: "s", body: "b" });
      expect(draft.isError).toBe(true);
      expect(gmail.sent).toEqual([]);
      expect(gmail.drafts).toEqual({});
      expect(await readAudit()).toEqual([]);
    });

    it("the account's own address as from is the primary identity", async () => {
      const r = await call(tools, "mail_draft", { account: "work", from: WORK, to: ["sam@northwind.example"], subject: "s", body: "b" });
      expect(r.json!.from).toBe(`Alex Doe <${WORK}>`);
    });
  });

  describe("drafts", () => {
    it("lists drafts, discards one into Trash (gone from the list) and audits without bodies", async () => {
      const d1 = await call(tools, "mail_draft", { account: "drafty", to: ["sam@northwind.example"], subject: "First", body: "secret body one" });
      const d2 = await call(tools, "mail_draft", { account: "drafty", to: ["lee@northwind.example"], cc: ["ops@acme.example"], subject: "Second", body: "two" });
      const list = await call(tools, "mail_drafts", { account: "drafty", limit: 20 });
      expect(list.isError, list.text).toBe(false);
      const drafts = list.json!.drafts as { draftId: string; subject: string; to: string[]; cc: string[]; snippet: string; date: string }[];
      expect(drafts.map((d) => d.draftId).sort()).toEqual([d1.json!.draftId, d2.json!.draftId].sort());
      expect(drafts.find((d) => d.subject === "Second")).toMatchObject({ to: ["lee@northwind.example"], cc: ["ops@acme.example"] });
      expect(drafts[0]!.date).toMatch(/^\d{4}-/);
      expect(list.json!.notice).toBeDefined();

      const dry = await call(tools, "mail_draft_discard", { account: "drafty", draftId: d1.json!.draftId, dryRun: true });
      expect(dry.json).toMatchObject({ dryRun: true, subject: "First", wouldMoveTo: "Trash" });
      expect(((await call(tools, "mail_drafts", { account: "drafty", limit: 20 })).json!.drafts as unknown[]).length).toBe(2);

      const gone = await call(tools, "mail_draft_discard", { account: "drafty", draftId: d1.json!.draftId });
      expect(gone.isError, gone.text).toBe(false);
      expect(gone.json).toMatchObject({ movedTo: "Trash", subject: "First", messageId: d1.json!.messageId });
      const after = (await call(tools, "mail_drafts", { account: "drafty", limit: 20 })).json!.drafts as { draftId: string }[];
      expect(after.map((d) => d.draftId)).toEqual([d2.json!.draftId]);
      expect(gmail.boxes.drafty!.find((m) => m.id === d1.json!.messageId)!.labelIds).toContain("TRASH");
      expect(gmail.log.some((l) => l.method === "DELETE")).toBe(false);
      const entry = (await readAudit(1))[0]!;
      expect(entry).toMatchObject({ tool: "mail_draft_discard", account: "drafty", draftId: d1.json!.draftId, subject: "First", recipients: ["sam@northwind.example"] });
      expect(JSON.stringify(await readAuditAll())).not.toContain("secret body one");
      // A discarded draft is not sent by mistake.
      const send = await call(tools, "mail_send", { account: "drafty", draftId: d1.json!.draftId });
      expect(send.isError).toBe(true);
      (await getAccount("drafty")).mail = "send";
      try {
        expect((await call(tools, "mail_send", { account: "drafty", draftId: d1.json!.draftId })).text).toMatch(/is in Trash \(discarded\)/);
      } finally {
        (await getAccount("drafty")).mail = "draft";
      }
      expect(gmail.sent).toEqual([]);
    });

    it("replaces a reply draft's content and keeps its thread and reply headers; dryRun changes nothing", async () => {
      const reply = await call(tools, "mail_reply", { account: "drafty", threadId: "tk", body: "Draft v1", replyAll: false, asDraft: true });
      const draftId = reply.json!.draftId as string;
      const v1 = gmail.drafts[draftId]!;
      expect(v1.headers["in-reply-to"]).toBe("<k1@mail.gmail.com>");

      const dry = await call(tools, "mail_draft_update", { account: "drafty", draftId, to: ["sam@northwind.example"], subject: "Re: Hello", body: "Draft v2", dryRun: true });
      expect(dry.json).toMatchObject({ dryRun: true, draftId, threadId: "tk" });
      expect(gmail.drafts[draftId]!.text).toContain("Draft v1");

      const up = await call(tools, "mail_draft_update", { account: "drafty", draftId, to: ["sam@northwind.example"], subject: "Re: Hello", body: "Draft v2" });
      expect(up.isError, up.text).toBe(false);
      expect(up.json).toMatchObject({ draftId, threadId: "tk" });
      expect(up.json!.previousDraftId).toBeUndefined();
      const v2 = gmail.drafts[draftId]!;
      expect(v2.text).toBe("Draft v2");
      expect(v2.headers["in-reply-to"]).toBe("<k1@mail.gmail.com>");
      expect(v2.headers.references).toBe("<k1@mail.gmail.com>");
      expect(v2.threadId).toBe("tk");
      const put = gmail.log.find((l) => l.method === "PUT")!;
      expect(put.path).toBe(`/gmail/v1/users/me/drafts/${draftId}`);
      expect((await readAudit(1))[0]).toMatchObject({ tool: "mail_draft_update", draftId, subject: "Re: Hello" });
      // Still one draft.
      expect(((await call(tools, "mail_drafts", { account: "drafty", limit: 20 })).json!.drafts as unknown[]).length).toBe(1);
    });

    it("an unknown draft is an error, and read-only accounts cannot touch drafts", async () => {
      const r = await call(tools, "mail_draft_update", { account: "work", draftId: "nope", to: ["a@b.example"], subject: "s", body: "b" });
      expect(r.text).toMatch(/Gmail API 404/);
      const a = await getAccount("drafty");
      a.mode = "read";
      try {
        expect((await call(tools, "mail_draft_discard", { account: "drafty", draftId: "d1" })).text).toMatch(/read-only/);
      } finally {
        delete a.mode;
      }
    });
  });

  describe("mail_forward", () => {
    it("forwards with a header block, the original text and its attachments", async () => {
      const r = await call(tools, "mail_forward", { account: "work", messageId: "a1", to: ["lee@partner.example"], body: "FYI", includeAttachments: true });
      expect(r.isError, r.text).toBe(false);
      expect(r.json).toMatchObject({ sent: true, subject: "Fwd: Survey report", forwardOf: "a1" });
      const m = gmail.sent[0]!;
      expect(m.headers.subject).toBe("Fwd: Survey report");
      expect(m.text).toMatch(/^FYI\n\n-- \nAlex Doe\nAcme\n\n---------- Forwarded message ---------\nFrom: Sam <sam@northwind.example>\nDate: .+\nSubject: Survey report\nTo: alex@acme.example\n\nPlease find the survey attached\.$/);
      expect(m.attachments).toEqual(["Survey.pdf"]);
      expect(m.mime).toContain(Buffer.from("%PDF-1.4", "latin1").toString("base64"));
      expect((await readAudit(1))[0]).toMatchObject({ tool: "mail_forward", recipients: ["lee@partner.example"], subject: "Fwd: Survey report", attachments: ["Survey.pdf"], note: "forward of a1" });
    });

    it("prefers the original HTML (sanitised), keeps inline images inline and does not double the prefix", async () => {
      const r = await call(tools, "mail_forward", { account: "work", messageId: "h1", to: ["lee@partner.example"], includeAttachments: true, signature: false });
      expect(r.isError, r.text).toBe(false);
      const m = gmail.sent[0]!;
      expect(m.html).toContain("---------- Forwarded message ---------<br>From: Lender &lt;loans@lender.example&gt;");
      expect(m.html).toContain("Cc: ops@acme.example");
      expect(m.html).toContain('<style>p{color:red}</style><p>See <img src="cid:logo"> <b>here</b></p>');
      expect(m.html).not.toMatch(/script|<html|<body/);
      expect(m.inline).toEqual([{ filename: "logo.png", cid: "logo" }]);
      expect(m.attachments).toEqual(["terms.txt"]);
      const again = await call(tools, "mail_forward", { account: "work", messageId: "fw1", to: ["lee@partner.example"], includeAttachments: false });
      expect(again.json!.subject).toBe("FW: already");
    });

    it("refuses over 20 MB of attachments unless includeAttachments=false; dryRun sends nothing", async () => {
      const big = await call(tools, "mail_forward", { account: "work", messageId: "big1", to: ["lee@partner.example"], includeAttachments: true });
      expect(big.text).toMatch(/exceed 20 MB in total \(at huge\.bin\); forward with includeAttachments=false/);
      const dry = await call(tools, "mail_forward", { account: "work", messageId: "a1", to: ["lee@partner.example"], includeAttachments: true, dryRun: true });
      expect(dry.json).toMatchObject({ dryRun: true, wouldSend: true, subject: "Fwd: Survey report", attachments: [{ filename: "Survey.pdf", source: "forwarded" }] });
      const lean = await call(tools, "mail_forward", { account: "work", messageId: "big1", to: ["lee@partner.example"], includeAttachments: false });
      expect(lean.isError, lean.text).toBe(false);
      expect(gmail.sent).toHaveLength(1);
      expect(gmail.sent[0]!.attachments).toEqual([]);
    });

    it("is gated like mail_send: draft-mode accounts only with asDraft, recipients on the allow-list", async () => {
      const refused = await call(tools, "mail_forward", { account: "drafty", messageId: "k1", to: ["lee@partner.example"], includeAttachments: true });
      expect(refused.text).toMatch(/may only create drafts/);
      const draft = await call(tools, "mail_forward", { account: "drafty", messageId: "k1", to: ["lee@partner.example"], includeAttachments: true, asDraft: true });
      expect(draft.isError, draft.text).toBe(false);
      expect(draft.json).toMatchObject({ sent: false, subject: "Fwd: Hello" });
      expect(gmail.drafts[draft.json!.draftId as string]!.text).toContain("Hi Kim");
      vi.stubEnv("VAULT_MAIL_ALLOWED_RECIPIENTS", "@partner.example");
      const outside = await call(tools, "mail_forward", { account: "work", messageId: "a1", to: ["eve@elsewhere.example"], includeAttachments: true });
      expect(outside.text).toMatch(/eve@elsewhere.example/);
      expect(gmail.sent).toEqual([]);
    });
  });

  describe("inline images and generated attachments", () => {
    it("sends a Drive image inline (default cid from its filename) and a contentBase64 file as an attachment", async () => {
      const csv = Buffer.from("site,kw\nNorth,250").toString("base64");
      const r = await call(tools, "mail_draft", {
        account: "work",
        to: ["sam@northwind.example"],
        subject: "Chart",
        html: '<p>Here: <img src="cid:logo.png"></p>',
        signature: false,
        attachments: [
          { driveFileId: "logo", inline: true },
          { filename: "data.csv", mimeType: "text/csv", contentBase64: csv },
          { filename: "pie.png", mimeType: "image/png", contentBase64: Buffer.from("PNG").toString("base64"), inline: true, cid: "pie" },
        ],
      });
      expect(r.isError, r.text).toBe(false);
      const d = gmail.drafts[r.json!.draftId as string]!;
      expect(d.html).toContain('<img src="cid:logo.png">');
      expect(d.inline).toEqual([
        { filename: "logo.png", cid: "logo.png" },
        { filename: "pie.png", cid: "pie" },
      ]);
      expect(d.attachments).toEqual(["data.csv"]);
      expect(d.mime).toMatch(/multipart\/related/);
      expect(r.json!.attachments).toEqual([
        { driveFileId: "logo", account: "work", filename: "logo.png", mimeType: "image/png", size: 4, inline: true, cid: "logo.png" },
        { source: "content", filename: "data.csv", mimeType: "text/csv", size: 17 },
        { source: "content", filename: "pie.png", mimeType: "image/png", size: 3, inline: true, cid: "pie" },
      ]);
      expect((await readAudit(1))[0]!.attachments).toEqual(["logo.png", "data.csv", "pie.png"]);
    });

    it("refuses bad base64, oversized content, duplicate cids and cid without inline", async () => {
      const base = { account: "work", to: ["sam@northwind.example"], subject: "s", html: "<p>x</p>" };
      expect((await call(tools, "mail_draft", { ...base, attachments: [{ filename: "a.txt", mimeType: "text/plain", contentBase64: "not base64!" }] })).text).toMatch(/is not base64/);
      const big = Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64");
      expect((await call(tools, "mail_draft", { ...base, attachments: [{ filename: "a.bin", mimeType: "application/octet-stream", contentBase64: big }] })).text).toMatch(/over 10 MB/);
      const img = { filename: "a.png", mimeType: "image/png", contentBase64: "UE5H", inline: true, cid: "x" };
      expect((await call(tools, "mail_draft", { ...base, attachments: [img, { ...img, filename: "b.png" }] })).text).toMatch(/share the cid "x"/);
      expect((await call(tools, "mail_draft", { ...base, attachments: [{ filename: "a.png", mimeType: "image/png", contentBase64: "UE5H", cid: "x" }] })).text).toMatch(/without inline: true/);
      expect((await call(tools, "mail_draft", { ...base, attachments: [{ filename: "../a.png", mimeType: "image/png", contentBase64: "UE5H" }] })).text).toMatch(/not usable/);
      expect(gmail.drafts).toEqual({});
    });
  });

  describe("mail_label_create", () => {
    it("creates a label once and returns the existing one afterwards; dryRun creates nothing", async () => {
      const dry = await call(tools, "mail_label_create", { account: "work", name: "Clients/Acme", dryRun: true });
      expect(dry.json).toEqual({ dryRun: true, account: "work", wouldCreate: "Clients/Acme" });
      const made = await call(tools, "mail_label_create", { account: "work", name: "Clients/Acme" });
      expect(made.json).toMatchObject({ created: true, label: { name: "Clients/Acme", type: "user" } });
      const again = await call(tools, "mail_label_create", { account: "work", name: "clients/acme" });
      expect(again.json).toMatchObject({ created: false, label: { id: (made.json!.label as { id: string }).id } });
      const existing = await call(tools, "mail_label_create", { account: "work", name: "Northwind" });
      expect(existing.json).toMatchObject({ created: false, label: { id: "Label_1" } });
      expect(gmail.labels.work!.filter((l) => l.name === "Clients/Acme")).toHaveLength(1);
      const audit = await readAudit();
      expect(audit.map((e) => e.tool)).toEqual(["mail_label_create"]);
      expect(audit[0]).toMatchObject({ name: "Clients/Acme" });
    });
  });
});
