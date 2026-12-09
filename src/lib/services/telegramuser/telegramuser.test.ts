import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disconnectAccount } from "../../accounts";
import { readAudit } from "../../testing/audit";
import { readAudit as readAuditAll } from "../../audit";
import { serviceDef, serviceSetup } from "../../connect-dashboard";
import { accountStatus } from "../../status";
import { getAccount, getStore, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { PENDING_CONNECT_MAX_MS, PENDING_CONNECT_TTL_MS } from "../connect";
import { approveItem } from "../outbox";
import { registerServiceTools } from "../registrar";
import { rpcFor, setRpcOpener } from "../rpc";
import { describeTelegramError } from "./api";
import { cancelLogin, finishLogin, normalisePhone, startLogin, telegramUserEnabled } from "./login";
import { mapError, setLoginOpener } from "./mtproto";
import { SEND_PER_HOUR, telegramuser } from "./service";
import { FAKE_API_ID, fakeApiHash, fakeLogin, fakeSession, fakeTelegramUser, type FakeLogin, type FakeTelegramUser } from "./testing/fakeTelegramUser";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
const ADMIN = "owner@example.com";
let tools: Record<string, Tool>;
let tg: FakeTelegramUser;

function collect(): Record<string, Tool> {
  const out: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (out[name] = { def, handler }) } as unknown as McpServer, { full: true, services: ["telegramuser"] });
  return out;
}

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown> & { result?: Record<string, unknown> }) };
}

const account = (label: string, mode: Account["mode"]): Account => ({
  label,
  email: "@owner_person",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["telegramuser"],
  provider: "telegramuser",
  mode,
  mail: "off",
  secrets: { session: tg.session, apiHash: tg.apiHash },
  service: { config: { apiId: FAKE_API_ID, userId: "777" }, identity: "@owner_person" },
});

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  tg = fakeTelegramUser();
  setRpcOpener(tg.open);
  await upsertAccount(account("tg-me", "write"));
  await upsertAccount(account("tg-read", "read"));
  await upsertAccount(account("tg-ask", "approve"));
  tools = collect();
});

afterEach(() => {
  vi.useRealTimers();
  setRpcOpener(undefined);
  setLoginOpener(undefined);
  setStore(undefined);
  delete process.env.VAULT_TELEGRAM_USER;
});

describe("read tools", () => {
  it("lists dialogs without archived chats by default, pages with offset, and hides channel posts", async () => {
    const r = await call("telegramuser_dialogs", { account: "tg-read", limit: 2 });
    expect(r.isError, r.text).toBe(false);
    const res = r.json!.result as { chats: { chatId: string; lastMessage?: unknown }[]; nextOffset?: number };
    expect(res.chats.map((c) => c.chatId)).toEqual(["1001", "-2002"]);
    expect(res.nextOffset).toBe(2);
    const p2 = (await call("telegramuser_dialogs", { account: "tg-read", limit: 2, offset: 2 })).json!.result as { chats: { chatId: string; lastMessage?: unknown }[]; nextOffset?: number };
    expect(p2.chats.map((c) => c.chatId)).toEqual(["-1003003"]);
    expect(p2.chats[0]!.lastMessage).toBeUndefined();
    expect(p2.nextOffset).toBeUndefined();
    const all = (await call("telegramuser_dialogs", { account: "tg-read", includeArchived: true })).json!.result as { chats: { chatId: string }[] };
    expect(all.chats.map((c) => c.chatId)).toContain("1005");
    expect(tg.opened).toBe(tg.closed);
  });

  it("reads messages newest first with an offsetId cursor; never marks read", async () => {
    const r = (await call("telegramuser_messages", { account: "tg-read", chatId: "1001", limit: 10 })).json!.result as { messages: { id: number; media?: string }[]; nextOffsetId?: number };
    expect(r.messages[0]!.id).toBe(30);
    expect(r.messages[1]!.media).toBe("photo");
    expect(r.nextOffsetId).toBe(21);
    const next = (await call("telegramuser_messages", { account: "tg-read", chatId: "1001", limit: 10, offsetId: r.nextOffsetId })).json!.result as { messages: { id: number }[] };
    expect(next.messages[0]!.id).toBe(20);
    expect(tg.calls.some((c) => c.op === "markRead")).toBe(false);
    expect(tg.writes()).toBe(0);
  });

  it("does not read broadcast channel posts", async () => {
    const r = await call("telegramuser_messages", { account: "tg-read", chatId: "-1003003" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/broadcast channels is not included/);
  });

  it("searches one chat or all chats; contacts search never returns phone numbers", async () => {
    const one = (await call("telegramuser_search", { account: "tg-read", query: "message 2", chatId: "-2002" })).json!.result as { messages: unknown[] };
    expect(one.messages).toHaveLength(1);
    const all = (await call("telegramuser_search", { account: "tg-read", query: "message 2" })).json!.result as { messages: { chat: { type: string } }[] };
    expect(all.messages.length).toBeGreaterThan(1);
    expect(all.messages.every((m) => m.chat.type !== "channel")).toBe(true);
    const people = await call("telegramuser_contacts_search", { account: "tg-read", query: "@stranger" });
    expect(people.text).not.toMatch(/phone/i);
    expect((people.json!.result as { people: { contact: boolean }[] }).people).toEqual([expect.objectContaining({ contact: false })]);
  });

  it("chat info says whether sending is possible", async () => {
    const r = (await call("telegramuser_chat", { account: "tg-read", chatId: "1004" })).json!.result as { contact: boolean; inDialogs: boolean };
    expect(r).toMatchObject({ contact: true, inDialogs: false });
  });

  it("refuses several chat ids, usernames and phone numbers by schema", () => {
    const schema = tools.telegramuser_message_send!.def.inputSchema!;
    for (const chatId of ["1001,1002", "@alex_example", "+447700900123", "1001 1002"]) expect(() => schema.parse({ account: "tg-me", chatId, text: "hi" }), chatId).toThrow();
  });
});

describe("the existing-chat gate", () => {
  it("refuses a public username's user the account has no chat with, in dry run and real run, sending nothing", async () => {
    for (const dryRun of [true, false]) {
      const r = await call("telegramuser_message_send", { account: "tg-me", chatId: "9009", text: "Hello stranger", dryRun });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/never starts conversations with strangers/);
    }
    expect(tg.sent).toEqual([]);
    expect(tg.writes()).toBe(0);
    expect(await readAudit(10)).toEqual([]);
  });

  it("also refuses on the sending connection itself (defence in depth)", async () => {
    const rpc = rpcFor(telegramuser, { secrets: { session: tg.session, apiHash: tg.apiHash }, config: { apiId: FAKE_API_ID } }, "write")!;
    await expect(rpc.call("send", { chatId: "9009", text: "x" })).rejects.toThrow(/not among this account's chats/);
    await rpc.close();
    expect(tg.sent).toEqual([]);
  });

  it("sends to a saved contact without an open chat, and to an existing chat; refuses channels", async () => {
    const r = await call("telegramuser_message_send", { account: "tg-me", chatId: "1004", text: "Hi Sam" });
    expect(r.isError, r.text).toBe(false);
    expect(tg.sent).toEqual([expect.objectContaining({ chatId: "1004", text: "Hi Sam" })]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5000);
    const ch = await call("telegramuser_message_send", { account: "tg-me", chatId: "-1003003", text: "x" });
    expect(ch.text).toMatch(/broadcast channels is not included/);
  });

  it("replies only to a message that exists; audit has chat id, title and message id, never the text", async () => {
    const bad = await call("telegramuser_message_reply", { account: "tg-me", chatId: "1001", messageId: 999, text: "secret words here" });
    expect(bad.text).toMatch(/does not exist/);
    const ok = await call("telegramuser_message_reply", { account: "tg-me", chatId: "1001", messageId: 3, text: "secret words here" });
    expect(ok.isError, ok.text).toBe(false);
    expect(tg.sent[0]).toMatchObject({ replyTo: 3 });
    const [entry] = await readAudit(10);
    expect(entry).toMatchObject({ tool: "telegramuser_message_reply", target: "Alex Example (chat 1001)#5000" });
    expect(JSON.stringify(entry)).not.toContain("secret words");
  });

  it("queues on an Ask me first account and sends only when approved", async () => {
    const q = await call("telegramuser_message_send", { account: "tg-ask", chatId: "1001", text: "Approved text" });
    expect(q.json?.queued).toBe(true);
    expect(tg.sent).toEqual([]);
    await approveItem("tg-ask", q.json!.approvalId as string, ADMIN);
    expect(tg.sent).toHaveLength(1);
  });

  it("an approval whose send operation failed is marked unknown (it may have gone out); a failed lookup is not", async () => {
    const before = await call("telegramuser_message_send", { account: "tg-ask", chatId: "1001", text: "Lookup fails" });
    tg.failNext("chat", "INTERNAL");
    tg.failNext("relation", "INTERNAL");
    await expect(approveItem("tg-ask", before.json!.approvalId as string, ADMIN)).rejects.toThrow(/Not sent/);
    const q = await call("telegramuser_message_send", { account: "tg-ask", chatId: "1001", text: "Answer lost" });
    tg.failNext("send", "INTERNAL");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10_000);
    await expect(approveItem("tg-ask", q.json!.approvalId as string, ADMIN)).rejects.toThrow(/may have been sent/);
  });
});

describe("send limit and flood waits", () => {
  it("allows one send per 3 seconds and 20 per hour per account, checked in dry runs too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-11-29T10:00:00Z").getTime();
    vi.setSystemTime(t0);
    expect((await call("telegramuser_message_send", { account: "tg-me", chatId: "1001", text: "one" })).isError).toBe(false);
    vi.setSystemTime(t0 + 1000);
    const fast = await call("telegramuser_message_send", { account: "tg-me", chatId: "1001", text: "two" });
    expect(fast.text).toMatch(/one message per 3 seconds/);
    for (let i = 1; i < SEND_PER_HOUR; i++) {
      vi.setSystemTime(t0 + i * 4000);
      const r = await call("telegramuser_message_send", { account: "tg-me", chatId: "1001", text: `n${i}` });
      expect(r.isError, r.text).toBe(false);
    }
    expect(tg.sent).toHaveLength(SEND_PER_HOUR);
    vi.setSystemTime(t0 + 30 * 60_000);
    for (const dryRun of [true, false]) {
      const over = await call("telegramuser_message_send", { account: "tg-me", chatId: "1001", text: "over", dryRun });
      expect(over.text).toMatch(/limit of 20 messages per hour/);
    }
    // Marking read is not a publish: not limited.
    expect((await call("telegramuser_chat_mark_read", { account: "tg-me", chatId: "1001" })).isError).toBe(false);
    // Other accounts have their own count.
    await upsertAccount(account("tg-two", "write"));
    expect((await call("telegramuser_message_send", { account: "tg-two", chatId: "1001", text: "x" })).isError).toBe(false);
    vi.setSystemTime(t0 + 61 * 60_000);
    expect((await call("telegramuser_message_send", { account: "tg-me", chatId: "1001", text: "later" })).isError).toBe(false);
    expect(tg.sent).toHaveLength(SEND_PER_HOUR + 2);
  });

  it("two simultaneous sends on one account: only one goes out", async () => {
    const rs = await Promise.all([1, 2].map((n) => call("telegramuser_message_send", { account: "tg-me", chatId: "1001", text: `race ${n}` })));
    expect(rs.filter((r) => !r.isError)).toHaveLength(1);
    expect(tg.sent).toHaveLength(1);
  });

  it("reports FLOOD_WAIT as a wait in seconds and does not retry the send", async () => {
    tg.failNext("send", "FLOOD_WAIT_42");
    const r = await call("telegramuser_message_send", { account: "tg-me", chatId: "1001", text: "hello" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/wait 42 seconds/);
    expect(r.text).toMatch(/NOT sent/);
    expect(tg.calls.filter((c) => c.op === "send")).toHaveLength(1);
    expect(tg.sent).toEqual([]);
  });

  it("maps mtcute's RpcError shape (FLOOD_WAIT_%d with seconds) and other errors", () => {
    const e = Object.assign(new Error("Telegram API error 420: FLOOD_WAIT_%d"), { code: 420, text: "FLOOD_WAIT_%d", seconds: 30 });
    expect(mapError(e, "search").message).toMatch(/wait 30 seconds/);
    expect(mapError(Object.assign(new Error("x"), { code: 400, text: "PEER_FLOOD" }), "send").message).toMatch(/limited this account/);
    expect(describeTelegramError("AUTH_KEY_UNREGISTERED", "me")).toMatch(/connect the account again/);
  });
});

describe("redaction and connection lifecycle", () => {
  it("redacts the session and api hash from errors", async () => {
    setRpcOpener(async (_s, creds) => {
      throw new Error(`boom ${creds.secrets.session} ${creds.secrets.apiHash}`);
    });
    const r = await call("telegramuser_me", { account: "tg-read" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain(tg.session);
    expect(r.text).not.toContain(tg.apiHash);
    expect(r.text).toContain("[redacted]");
  });

  it("opens one connection per call and always closes it, also on errors", async () => {
    await call("telegramuser_dialogs", { account: "tg-read" });
    await call("telegramuser_messages", { account: "tg-read", chatId: "-1003003" });
    await call("telegramuser_message_send", { account: "tg-me", chatId: "1001", text: "hi" });
    expect(tg.opened).toBe(3);
    expect(tg.closed).toBe(3);
  });

  it("dry runs and read tools cannot reach a write operation", async () => {
    const rpc = rpcFor(telegramuser, { secrets: { session: tg.session, apiHash: tg.apiHash }, config: {} }, "read")!;
    await expect(rpc.call("send", { chatId: "1001", text: "x" })).rejects.toThrow(/may only read/);
    await expect(rpc.call("logOut")).rejects.toThrow(/only used when the owner disconnects/);
    await rpc.close();
    expect(tg.calls).toEqual([]);
  });

  it("status checks the session; disconnect logs out on Telegram and removes the account", async () => {
    const st = await accountStatus("tg-read");
    expect(st.accounts[0]?.token.ok, st.accounts[0]?.token.error).toBe(true);
    const d = await disconnectAccount("tg-read", ADMIN);
    expect(d.revoked).toBe(true);
    expect(tg.loggedOut).toBe(true);
    await expect(getAccount("tg-read")).rejects.toThrow();
  });
});

describe("sign-in", () => {
  let login: FakeLogin;
  const start = (over: Partial<Parameters<typeof startLogin>[0]> = {}) => startLogin({ label: "tg-new", apiId: FAKE_API_ID, apiHash: fakeApiHash(), phone: "+44 7700 900123", reconnect: false, ...over }, ADMIN);

  beforeEach(() => {
    process.env.VAULT_TELEGRAM_USER = "1";
    login = fakeLogin();
    setLoginOpener(login.opener);
  });

  it("is off unless CROSSDRIVE_TELEGRAM_USER=1, and the card says Needs setup and carries the warning", async () => {
    delete process.env.VAULT_TELEGRAM_USER;
    await expect(start()).rejects.toThrow(/off on this server/);
    const card = serviceDef("telegramuser");
    expect(serviceSetup(card, {}).ready).toBe(false);
    expect(serviceSetup(card, { CROSSDRIVE_TELEGRAM_USER: "true" }).ready).toBe(false);
    expect(serviceSetup(card, { CROSSDRIVE_TELEGRAM_USER: "1" }).ready).toBe(true);
    expect(card.warning).toMatch(/limit or ban/);
    expect(card.kind).toBe("redirect");
    expect(telegramUserEnabled({ CROSSDRIVE_TELEGRAM_USER: "1" })).toBe(true);
  });

  it("happy path: code, then the account is stored at level read with the session as a secret and no phone number", async () => {
    expect(await start()).toMatchObject({ step: "code", label: "tg-new" });
    expect(await finishLogin({ label: "tg-new", code: "12345" }, ADMIN)).toMatchObject({ step: "done", identity: "@owner_person" });
    const a = await getAccount("tg-new");
    expect(a).toMatchObject({ provider: "telegramuser", mode: "read", mail: "off", secrets: { session: login.session, apiHash: fakeApiHash() }, service: { config: { apiId: FAKE_API_ID, userId: "777" } } });
    expect(JSON.stringify(a)).not.toContain("7700");
    expect(await getStore().listPaths("connect-pending/")).toEqual([]);
    const audit = await readAudit(10);
    expect(audit.map((e) => e.tool)).toEqual(["admin_connect"]);
    expect(JSON.stringify(audit)).not.toContain(login.session);
  });

  it("keeps the pending login encrypted", async () => {
    await start();
    const [path] = await getStore().listPaths("connect-pending/");
    const raw = (await getStore().read(path!)) ?? "";
    expect(() => JSON.parse(raw)).toThrow();
    for (const v of [fakeApiHash(), "+447700900123", "hash-abc"]) expect(raw.includes(v)).toBe(false);
  });

  it("wrong code: a clear error, the pending login stays, the right code then works", async () => {
    await start();
    await expect(finishLogin({ label: "tg-new", code: "54321" }, ADMIN)).rejects.toThrow(/login code is wrong/);
    expect(await finishLogin({ label: "tg-new", code: "12345" }, ADMIN)).toMatchObject({ step: "done" });
  });

  it("expired code from Telegram clears the pending login", async () => {
    await start();
    login.failNext("signIn", "PHONE_CODE_EXPIRED");
    await expect(finishLogin({ label: "tg-new", code: "12345" }, ADMIN)).rejects.toThrow(/code expired/);
    await expect(finishLogin({ label: "tg-new", code: "12345" }, ADMIN)).rejects.toThrow(/No sign-in .* is waiting/);
  });

  it("a pending login expires after 10 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T10:00:00Z"));
    await start();
    vi.setSystemTime(new Date(Date.now() + PENDING_CONNECT_TTL_MS + 1000));
    await expect(finishLogin({ label: "tg-new", code: "12345" }, ADMIN)).rejects.toThrow(/expired \(each step has 10 minutes/);
    await expect(getAccount("tg-new")).rejects.toThrow();
  });

  it("the 2FA step renews the window but the whole sign-in is capped at 15 minutes from the first step", async () => {
    login.password = "pw-late";
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-11-29T10:00:00Z").getTime();
    vi.setSystemTime(t0);
    await start();
    vi.setSystemTime(t0 + 9 * 60_000);
    expect(await finishLogin({ label: "tg-new", code: "12345" }, ADMIN)).toMatchObject({ step: "password" });
    vi.setSystemTime(t0 + PENDING_CONNECT_MAX_MS + 1000);
    await expect(finishLogin({ label: "tg-new", password: "pw-late" }, ADMIN)).rejects.toThrow(/whole sign-in 15/);
    expect(await getStore().listPaths("connect-pending/")).toEqual([]);
    await expect(getAccount("tg-new")).rejects.toThrow();
  });

  it("the 2FA step within the cap still works after the first window would have ended", async () => {
    login.password = "pw-ok";
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-11-29T10:00:00Z").getTime();
    vi.setSystemTime(t0);
    await start();
    vi.setSystemTime(t0 + 9 * 60_000);
    await finishLogin({ label: "tg-new", code: "12345" }, ADMIN);
    vi.setSystemTime(t0 + 14 * 60_000);
    expect(await finishLogin({ label: "tg-new", password: "pw-ok" }, ADMIN)).toMatchObject({ step: "done" });
  });

  it("another admin session cannot finish the sign-in", async () => {
    await start();
    await expect(finishLogin({ label: "tg-new", code: "12345" }, "intruder@example.com")).rejects.toThrow(/different admin session/);
  });

  it("two-step password: asked for, wrong one refused, right one finishes; never stored", async () => {
    login.password = "correct horse battery";
    await start();
    expect(await finishLogin({ label: "tg-new", code: "12345" }, ADMIN)).toMatchObject({ step: "password" });
    await expect(finishLogin({ label: "tg-new", password: "wrong one" }, ADMIN)).rejects.toThrow(/password is wrong/);
    expect(await finishLogin({ label: "tg-new", password: "correct horse battery" }, ADMIN)).toMatchObject({ step: "done" });
    for (const p of await getStore().listPaths("")) expect((await getStore().read(p)) ?? "").not.toContain("correct horse battery");
    expect(JSON.stringify(await readAuditAll(20))).not.toContain("correct horse");
  });

  it("the password can be given together with the code", async () => {
    login.password = "pw-together";
    await start();
    expect(await finishLogin({ label: "tg-new", code: "12345", password: "pw-together" }, ADMIN)).toMatchObject({ step: "done" });
  });

  it("flood wait at sendCode says how long to wait and stores nothing", async () => {
    login.failNext("sendCode", "FLOOD_WAIT_300");
    await expect(start()).rejects.toThrow(/wait 300 seconds/);
    expect(await getStore().listPaths("connect-pending/")).toEqual([]);
  });

  it("checks fields and labels before calling Telegram; cancel removes the pending login", async () => {
    await expect(start({ apiHash: "nothex" })).rejects.toThrow(/api_hash does not look right/);
    await expect(start({ phone: "07700 900123" })).rejects.toThrow(/international format/);
    await expect(start({ label: "tg-me" })).rejects.toThrow(/already connected/);
    await expect(start({ apiId: "999" })).rejects.toThrow(/api_id \/ api_hash/);
    expect(login.steps).toEqual([]);
    await start();
    await cancelLogin("tg-new");
    expect(await getStore().listPaths("connect-pending/")).toEqual([]);
    expect(normalisePhone("0044 (7700) 900-123")).toBe("+447700900123");
  });

  it("redacts the api hash and session from sign-in errors", async () => {
    setLoginOpener(async (_id, apiHash) => {
      throw new Error(`connect failed ${apiHash}`);
    });
    const e = await start().catch((x: Error) => x.message);
    expect(e).not.toContain(fakeApiHash());
    expect(fakeSession()).not.toBe("");
  });
});
