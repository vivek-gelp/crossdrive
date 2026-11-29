import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../../audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { fakeToken } from "../../testing/fake-token";
import { connectTokenService } from "../connect";
import { apiForAccount } from "../context";
import { approveItem, listOutbox } from "../outbox";
import { registerServiceTools } from "../registrar";
import { basicToHtml, escapeHtml } from "./api";
import { telegram } from "./service";
import { ALICE, CHANNEL, FOREIGN, GROUP, fakeTelegram, TELEGRAM_TOKEN, type FakeTelegram } from "./testing/fakeTelegram";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let tg: FakeTelegram;
let sleeps: number[];

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const parsed = t.def.inputSchema!.safeParse(args);
  if (!parsed.success) return { isError: true, text: parsed.error.message, json: undefined };
  const r = await t.handler(parsed.data as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown> & { result?: Record<string, unknown> }) };
}

const bot = (label: string, mode: Account["mode"], token = TELEGRAM_TOKEN): Account => ({
  label,
  email: "@crossdrive_test_bot",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["telegram"],
  provider: "telegram",
  mode,
  mail: "off",
  secrets: { token },
  service: { config: {}, identity: "@crossdrive_test_bot" },
});

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  tg = fakeTelegram();
  setProviderFetch(tg.fetch);
  sleeps = [];
  setProviderSleep(async (ms) => void sleeps.push(ms));
  await upsertAccount(bot("news", "write"));
  await upsertAccount(bot("news-ask", "approve"));
  tg.requests.length = 0;
  const reg: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer, { full: true, services: ["telegram"] });
  tools = reg;
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
});

describe("the token in the URL path", () => {
  it("is inserted by the kit and never shown in an error", async () => {
    const api = apiForAccount(telegram, await getAccount("news"), { readOnly: false });
    await api.get("getMe");
    expect(tg.requests[0]!.url).toContain(`/bot${TELEGRAM_TOKEN}/getMe`);
    const errors: string[] = [];
    await api.readOnlyView().post("sendMessage", {}).catch((e: Error) => errors.push(e.message));
    await api.get("noSuchMethod").catch((e: Error) => errors.push(e.message));
    setProviderFetch((async () => {
      throw new Error(`socket hang up at https://api.telegram.org/bot${TELEGRAM_TOKEN}/getMe`);
    }) as typeof fetch);
    await api.get("getMe").catch((e: Error) => errors.push(e.message));
    expect(errors).toHaveLength(3);
    for (const m of errors) {
      expect(m).not.toContain(TELEGRAM_TOKEN);
      expect(m).not.toContain(TELEGRAM_TOKEN.split(":")[1]!);
    }
    expect(errors[0]).toContain("/bot[redacted]/sendMessage");
    expect(errors[1]).toMatch(/\/bot\[redacted\]\/noSuchMethod failed \(404/);
  });

  it("a revoked token reads as 401 in plain words, without the token", async () => {
    const other = fakeToken(":", "700000001", "AAOtherTokenThatTelegramDoesNotKnow_99");
    await upsertAccount(bot("revoked", "write", other));
    const r = await call("telegram_me", { account: "revoked" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/rejected the bot token \(401/);
    expect(r.text).not.toContain(other);
  });

  it("connects with getMe, refuses a malformed token before any request", async () => {
    await expect(connectTokenService(telegram, new URLSearchParams({ label: "bad", token: "not-a-token" }), "owner@example.com")).rejects.toThrow(/does not look right/);
    expect(tg.requests).toHaveLength(0);
    await connectTokenService(telegram, new URLSearchParams({ label: "fresh", token: TELEGRAM_TOKEN }), "owner@example.com");
    expect((await getAccount("fresh")).service?.identity).toBe("@crossdrive_test_bot");
    expect(JSON.stringify(await readAudit(5))).not.toContain(TELEGRAM_TOKEN);
  });
});

describe("throttling", () => {
  it("honours a short retry_after from the body", async () => {
    tg.throttle = { count: 1, retryAfter: 3 };
    const r = await call("telegram_me", { account: "news" });
    expect(r.isError, r.text).toBe(false);
    expect(sleeps).toEqual([3000]);
  });

  it("fails at once, saying how long, when Telegram asks for a long wait", async () => {
    tg.throttle = { count: 5, retryAfter: 120 };
    const r = await call("telegram_message_send", { account: "news", chat: "@acmenews", text: "hello" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/wait 120 seconds/);
    expect(sleeps).toEqual([]);
    expect(tg.writes()).toEqual([]);
  });
});

describe("reads", () => {
  it("telegram_me reports privacy mode and the delivery mode", async () => {
    const r = await call("telegram_me", { account: "news" });
    expect(r.json?.result).toMatchObject({ id: 700000001, username: "@crossdrive_test_bot", readsAllGroupMessages: false, updates: { delivery: "getUpdates", pending: 3 } });
  });

  it("telegram_chat shows the member count and the bot's rights", async () => {
    const r = await call("telegram_chat", { account: "news", chat: "@acmenews" });
    expect(r.json?.result).toMatchObject({ id: CHANNEL, type: "channel", memberCount: 1200, bot: { status: "administrator", rights: { can_post_messages: true, can_edit_messages: true } } });
    const p = await call("telegram_chat", { account: "news", chat: String(ALICE) });
    expect(p.json?.result).toMatchObject({ type: "private", memberCount: null });
    const f = await call("telegram_chat", { account: "news", chat: String(FOREIGN) });
    expect(f.isError).toBe(true);
    expect(f.text).toMatch(/not a member/);
  });

  it("telegram_updates never confirms (no offset, no allowed_updates) and filters by chat", async () => {
    const all = await call("telegram_updates", { account: "news" });
    expect((all.json?.result?.updates as unknown[]).length).toBe(3);
    const group = await call("telegram_updates", { account: "news", chat: String(GROUP) });
    expect(group.json?.result?.updates).toEqual([expect.objectContaining({ updateId: 9002, kind: "message", text: "/status please" })]);
    const after = await call("telegram_updates", { account: "news", afterUpdateId: 9002 });
    expect((after.json?.result?.updates as { updateId: number }[]).map((u) => u.updateId)).toEqual([9003]);
    expect(tg.confirms()).toEqual([]);
    for (const q of tg.requests.filter((x) => x.method === "getupdates")) expect(q.params.allowed_updates).toBeUndefined();
    expect(tg.updates).toHaveLength(3);
  });

  it("telegram_updates refuses clearly while a webhook is set", async () => {
    tg.webhookUrl = "https://hooks.example.com/telegram/secret-path";
    const r = await call("telegram_updates", { account: "news" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/webhook \(hooks\.example\.com\)/);
    expect(r.text).not.toContain("secret-path");
    expect(tg.requests.some((x) => x.method === "getupdates")).toBe(false);
  });

  it("telegram_chat_admins lists people and bots", async () => {
    const r = await call("telegram_chat_admins", { account: "news", chat: String(GROUP) });
    expect((r.json?.result?.admins as { status: string }[]).map((a) => a.status).sort()).toEqual(["administrator", "creator"]);
  });
});

describe("writes", () => {
  it("refuses a channel where the bot is not a member, and pinning without the right, before sending", async () => {
    const r = await call("telegram_message_send", { account: "news", chat: "@othernews", text: "hello" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not a member/);
    tg.members.set(`${GROUP}:700000001`, { status: "member", user: { id: 700000001 } });
    const p = await call("telegram_message_pin", { account: "news", chat: String(GROUP), messageId: 77 });
    expect(p.text).toMatch(/Pin messages/);
    tg.members.set(`${CHANNEL}:700000001`, { status: "administrator", user: { id: 700000001 }, can_post_messages: false });
    const c = await call("telegram_message_send", { account: "news", chat: "@acmenews", text: "hello" });
    expect(c.text).toMatch(/Post messages/);
    expect(tg.writes()).toEqual([]);
  });

  it("basic formatting escapes everything else", async () => {
    expect(escapeHtml(`<b>&"`)).toBe("&lt;b&gt;&amp;&quot;");
    expect(basicToHtml("**Launch** on _Monday_ at `10:00` <script>x</script> [site](https://acme.example.com/a?b=1&c=2)")).toBe(
      '<b>Launch</b> on <i>Monday</i> at <code>10:00</code> &lt;script&gt;x&lt;/script&gt; <a href="https://acme.example.com/a?b=1&amp;c=2">site</a>',
    );
    expect(basicToHtml("[x](javascript:alert(1))")).toBe("[x](javascript:alert(1))");
    const r = await call("telegram_message_send", { account: "news", chat: "@acmenews", text: "**Hi** <i>raw</i>", format: "basic", silent: true, replyTo: 10, linkPreview: false });
    expect(r.isError, r.text).toBe(false);
    expect(tg.sent[0]).toMatchObject({ text: "<b>Hi</b> &lt;i&gt;raw&lt;/i&gt;", parse_mode: "HTML", disable_notification: true, reply_parameters: { message_id: 10 }, link_preview_options: { is_disabled: true } });
    const plain = await call("telegram_message_send", { account: "news", chat: "@acmenews", text: "a <b> c" });
    expect(plain.isError).toBe(false);
    expect(tg.sent[1]).toMatchObject({ text: "a <b> c" });
    expect(tg.sent[1]!.parse_mode).toBeUndefined();
  });

  it("media goes by https URL only and is passed to Telegram, never fetched by Crossdrive", async () => {
    for (const photoUrl of ["http://images.example.com/a.jpg", "https://user:pw@images.example.com/a.jpg", "file:///etc/passwd", "https://localhost/a.jpg"]) {
      const r = await call("telegram_photo_send", { account: "news", chat: String(CHANNEL), photoUrl });
      expect(r.isError, photoUrl).toBe(true);
    }
    const ok = await call("telegram_photo_send", { account: "news", chat: String(CHANNEL), photoUrl: "https://images.example.com/a.jpg", caption: "Look" });
    expect(ok.isError, ok.text).toBe(false);
    expect(tg.sent[0]).toMatchObject({ method: "sendphoto", photo: "https://images.example.com/a.jpg", caption: "Look" });
    expect([...tg.hosts]).toEqual(["api.telegram.org"]);
  });

  it("warns when a document URL is not a PDF or ZIP", async () => {
    const r = await call("telegram_document_send", { account: "news", chat: String(CHANNEL), documentUrl: "https://files.example.com/sheet.xlsx", dryRun: true });
    expect(r.json?.details).toMatchObject({ warning: expect.stringMatching(/pdf or \.zip/) });
  });

  it("audits chat and message id only, never text, caption or URL", async () => {
    await call("telegram_message_send", { account: "news", chat: "@acmenews", text: "Top secret launch plan text" });
    await call("telegram_photo_send", { account: "news", chat: String(CHANNEL), photoUrl: "https://images.example.com/private.jpg", caption: "Private caption" });
    const audit = await readAudit(10);
    expect(audit.map((e) => e.target)).toEqual([expect.stringMatching(/Acme news.*#501$/), expect.stringMatching(/Acme news.*#500$/)]);
    const s = JSON.stringify(audit);
    for (const v of ["Top secret", "Private caption", "private.jpg", TELEGRAM_TOKEN]) expect(s).not.toContain(v);
  });

  it("an Ask me first bot queues; approval sends exactly once", async () => {
    const r = await call("telegram_message_send", { account: "news-ask", chat: "@acmenews", text: "Waiting for the owner" });
    expect(r.json).toMatchObject({ queued: true });
    expect(tg.writes()).toEqual([]);
    const [row] = await listOutbox("news-ask");
    await approveItem("news-ask", row!.id, "owner@example.com");
    expect(tg.writes().map((w) => w.method)).toEqual(["sendmessage"]);
    expect((await readAudit(5))[0]).toMatchObject({ tool: "telegram_message_send", actor: "owner@example.com", requestedBy: "agent@example.com", approvalId: row!.id });
  });

  it("is a publishing service that suggests Ask me first", () => {
    expect(telegram.defaultRaiseTo).toBe("approve");
    for (const t of telegram.tools) if (t.level === "write") expect(t.publishes, t.name).toBe(true);
    expect(telegram.tools.map((t) => t.name).some((n) => /delete|ban|kick|webhook/.test(n))).toBe(false);
  });
});
