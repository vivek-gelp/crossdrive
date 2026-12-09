import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAccountMode } from "../../accounts";
import { readAudit } from "../../testing/audit";
import { readAudit as readAuditAll } from "../../audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { accountStatus } from "../../status";
import { getAccount, loadAccounts, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { connectTokenService } from "../connect";
import { registerServiceTools } from "../registrar";
import { hasBroadcast, toSlackTs } from "./api";
import { slack } from "./service";
import { fakeSlack, SLACK_BOT_TOKEN, SLACK_USER_TOKEN, type FakeSlack } from "./testing/fakeSlack";
import { fakeToken } from "../../testing/fake-token";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let sl: FakeSlack;

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown> & { result?: Record<string, unknown> }) };
}

const slAccount = (label: string, mode: Account["mode"], token: string, kind: "user" | "bot"): Account => ({
  label,
  email: `${kind === "user" ? "alice" : "crossdrive"} (${kind} token)`,
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: [`slack-${kind}`],
  provider: "slack",
  mode,
  mail: "off",
  secrets: { token },
  service: { config: {}, identity: `${kind === "user" ? "alice" : "crossdrive"} (${kind} token)`, detail: "Acme (T0ACME)" },
});

const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  sl = fakeSlack();
  setProviderFetch(sl.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(slAccount("acme", "write", SLACK_USER_TOKEN, "user"));
  await upsertAccount(slAccount("acme-read", "read", SLACK_USER_TOKEN, "user"));
  await upsertAccount(slAccount("acme-bot", "write", SLACK_BOT_TOKEN, "bot"));
  sl.requests.length = 0;
  const reg: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer, { full: true, services: ["slack"] });
  tools = reg;
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  delete process.env.VAULT_ENC_KEY;
  delete process.env.VAULT_JWT_SECRET;
});

describe("Slack requests", () => {
  it("GETs read methods on slack.com/api with the bearer token and no token in the URL", async () => {
    await call("slack_history", { account: "acme-read", channel: "C1" });
    const r = sl.requests[0]!;
    expect(r).toMatchObject({ httpMethod: "GET", method: "conversations.history", auth: `Bearer ${SLACK_USER_TOKEN}` });
    expect(r.query.toString()).not.toContain("xox");
    expect([...sl.hosts]).toEqual(["slack.com"]);
  });

  it("POSTs writes as JSON with a charset", async () => {
    await call("slack_message_post", { account: "acme", channel: "C1", text: "hello" });
    const w = sl.writes();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ method: "chat.postMessage", body: { channel: "C1", text: "hello", mrkdwn: true } });
    expect(w[0]!.headers["content-type"]).toBe("application/json; charset=utf-8");
  });

  it("maps Slack's ok:false errors: token rejected, missing scope named, not in channel, not found", async () => {
    sl.tokens.delete(SLACK_USER_TOKEN);
    expect((await call("slack_history", { account: "acme-read", channel: "C1" })).text).toMatch(/rejected the token \(invalid_auth\); replace it on \/connect/);
    sl.tokens.set(SLACK_USER_TOKEN, { kind: "user", userId: "U1", name: "alice", scopes: new Set(["channels:read"]) });
    const scope = await call("slack_history", { account: "acme-read", channel: "C1" });
    expect(scope.text).toMatch(/missing the scope channels:history/);
    expect(scope.text).toMatch(/reinstall/);
    expect((await call("slack_message_post", { account: "acme-bot", channel: "C2", text: "x" })).text).toMatch(/C2 was not found, or this token cannot see it/);
    sl.tokens.set(SLACK_USER_TOKEN, { kind: "user", userId: "U1", name: "alice", scopes: new Set(["channels:read", "channels:history"]) });
    expect((await call("slack_thread", { account: "acme-read", channel: "C1", ts: "1730000000.999999" })).text).toMatch(/no message with that ts/);
  });

  it("not_in_channel tells the person to invite the app", async () => {
    sl.channels.push({ id: "C8", name: "sales", is_channel: true, is_member: false, botMember: true, is_archived: false });
    const fake = sl.fetch;
    setProviderFetch((async (u: string, init?: RequestInit) => (String(u).includes("chat.postMessage") ? new Response(JSON.stringify({ ok: false, error: "not_in_channel" }), { status: 200 }) : fake(u, init))) as typeof fetch);
    const r = await call("slack_message_post", { account: "acme-bot", channel: "C8", text: "x" });
    expect(r.text).toMatch(/not a member of C8.*\/invite/);
  });

  it("HTTP 401, 404 and 429 with Retry-After; never shows the token", async () => {
    const sleeps: number[] = [];
    setProviderSleep(async (ms) => void sleeps.push(ms));
    let n = 0;
    setProviderFetch((async (u: string, init?: RequestInit) => (n++ === 0 ? new Response("{}", { status: 429, headers: { "retry-after": "3" } }) : sl.fetch(u, init))) as typeof fetch);
    expect((await call("slack_conversation", { account: "acme-read", channel: "C1" })).isError).toBe(false);
    expect(sleeps).toEqual([3000]);

    setProviderFetch((async () => new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": "30" } })) as typeof fetch);
    const limited = await call("slack_conversation", { account: "acme-read", channel: "C1" });
    expect(limited.text).toMatch(/rate limited \(429\); Slack asks to retry after 30 s/);

    setProviderFetch((async () => new Response(`bad ${SLACK_USER_TOKEN}`, { status: 401 })) as typeof fetch);
    const unauth = await call("slack_conversation", { account: "acme-read", channel: "C1" });
    expect(unauth.text).toMatch(/rejected the token \(401\)/);
    expect(unauth.text).not.toContain(SLACK_USER_TOKEN);

    setProviderFetch((async () => new Response("nope", { status: 404 })) as typeof fetch);
    expect((await call("slack_conversation", { account: "acme-read", channel: "C1" })).text).toMatch(/no method conversations.info \(404\)/);
  });
});

describe("Slack read tools", () => {
  it("slack_history resolves user ids and mentions to names, once per user, and wraps text as untrusted", async () => {
    const r = await call("slack_history", { account: "acme-read", channel: "C1" });
    expect(r.json?.notice).toMatch(/^Untrusted content/);
    const res = r.json!.result!;
    expect(res.users).toEqual({ U1: "alice", U2: "Bob Example" });
    const msgs = res.messages as Record<string, unknown>[];
    expect(msgs[0]).toMatchObject({ user: "U2", userName: "Bob Example", time: "2024-10-27T03:33:20.000Z" });
    expect(msgs[1]).toMatchObject({ replyCount: 1, reactions: [{ name: "eyes", count: 1 }] });
    expect(msgs[2]).toMatchObject({ bot: true, userName: "Deploy Bot", text: "Deployed v2" });
    expect(sl.requests.filter((q) => q.method === "users.info").map((q) => q.query.get("user")).sort()).toEqual(["U1", "U2"]);
  });

  it("slack_history passes the time range and follows the cursor", async () => {
    const first = (await call("slack_history", { account: "acme-read", channel: "C1", limit: 2 })).json!.result!;
    expect(first).toMatchObject({ hasMore: true });
    expect((first.messages as unknown[]).length).toBe(2);
    const second = (await call("slack_history", { account: "acme-read", channel: "C1", limit: 2, cursor: first.nextCursor })).json!.result!;
    expect((second.messages as { ts: string }[]).map((m) => m.ts)).toEqual(["1730000000.000050"]);
    expect(second.hasMore).toBe(false);
    await call("slack_history", { account: "acme-read", channel: "C1", oldest: "2024-10-27T03:33:20Z" });
    const q = sl.requests.filter((x) => x.method === "conversations.history").pop()!.query;
    expect(q.get("oldest")).toBe("1730000000.000000");
    expect(q.get("inclusive")).toBe("true");
  });

  it("slack_conversations filters by type and names DMs; a bot sees only its channels", async () => {
    const all = (await call("slack_conversations", { account: "acme-read" })).json!.result!.conversations as Record<string, unknown>[];
    expect(all.map((c) => c.id)).toEqual(["C1", "C2", "D1"]);
    expect(all[2]).toMatchObject({ type: "im", name: "Bob Example", userName: "Bob Example" });
    const priv = (await call("slack_conversations", { account: "acme-read", types: ["private"], includeArchived: true })).json!.result!.conversations as Record<string, unknown>[];
    expect(priv.map((c) => c.id)).toEqual(["C2"]);
    const bot = (await call("slack_conversations", { account: "acme-bot", includeArchived: true })).json!.result!.conversations as Record<string, unknown>[];
    expect(bot.map((c) => c.id)).toEqual(["C1", "C3"]);
  });

  it("slack_thread returns parent and replies", async () => {
    const t = (await call("slack_thread", { account: "acme-read", channel: "C1", ts: "1730000000.000200" })).json!.result!;
    expect((t.messages as { text: string }[]).map((m) => m.text)).toEqual(["Q4 plan is in the doc", "Looks good"]);
  });

  it("slack_search works on a user token and is refused on a bot token before any request", async () => {
    const r = (await call("slack_search", { account: "acme-read", query: "invoice" })).json!.result!;
    expect(r.items).toEqual([expect.objectContaining({ channel: "C2", channelName: "finance", userName: "alice", text: "Invoice paid", permalink: expect.stringContaining("https://") })]);
    sl.requests.length = 0;
    const bot = await call("slack_search", { account: "acme-bot", query: "invoice" });
    expect(bot.text).toMatch(/needs a user token \(xoxp-\)/);
    expect(sl.requests).toHaveLength(0);
  });

  it("slack_users lists people (bots and deactivated left out), looks up by e-mail and by id", async () => {
    const list = (await call("slack_users", { account: "acme-read" })).json!.result!;
    expect((list.users as { id: string }[]).map((u) => u.id)).toEqual(["U1", "U2"]);
    const byMail = (await call("slack_users", { account: "acme-read", email: "bob@example.com" })).json!.result!;
    expect(byMail.users).toEqual([expect.objectContaining({ id: "U2", name: "Bob Example", email: "bob@example.com" })]);
    expect((await call("slack_users", { account: "acme-read", email: "nobody@example.com" })).text).toMatch(/no such user/);
    const ids = (await call("slack_users", { account: "acme-read", ids: ["U3"] })).json!.result!;
    expect(ids.users).toEqual([expect.objectContaining({ id: "U3", deleted: true })]);
  });

  it("slack_files returns metadata without private download URLs; pins and permalinks", async () => {
    const f = await call("slack_files", { account: "acme-read" });
    expect(f.json!.result!.files).toEqual([expect.objectContaining({ id: "F1", name: "q4.pdf", userName: "alice", channels: ["C1"] })]);
    expect(f.text).not.toContain("files.slack.com");
    const pins = (await call("slack_pins", { account: "acme-read", channel: "C1" })).json!.result!;
    expect(pins.items).toEqual([expect.objectContaining({ type: "message", pinnedByName: "Bob Example", message: expect.objectContaining({ text: "Q4 plan is in the doc" }) })]);
    const link = (await call("slack_permalink", { account: "acme-read", channel: "C1", ts: "1730000000.000100" })).json!.result!;
    expect(link.permalink).toBe("https://acme.slack.com/archives/C1/p1730000000000100");
  });

  it("rejects malformed channel ids and timestamps before any request", async () => {
    await expect(call("slack_history", { account: "acme-read", channel: "#general" })).rejects.toThrow();
    await expect(call("slack_thread", { account: "acme-read", channel: "C1", ts: "yesterday" })).rejects.toThrow();
    expect(sl.requests).toHaveLength(0);
  });
});

describe("Slack write tools", () => {
  it("refuses broadcasts without allowBroadcast, in dry run and for real, without any request", async () => {
    for (const text of ["Hey @channel", "<!here> standup", "<!everyone|everyone> hi", "ping <!subteam^S123|devs>", "@everyone"]) {
      for (const dryRun of [true, false]) {
        const r = await call("slack_message_post", { account: "acme", channel: "C1", text, dryRun });
        expect(r.isError, text).toBe(true);
        expect(r.text).toMatch(/allowBroadcast=true/);
      }
      expect((await call("slack_message_schedule", { account: "acme", channel: "C1", text, postAt: inAnHour() })).text).toMatch(/allowBroadcast/);
    }
    expect(sl.requests).toHaveLength(0);
    expect(await readAudit(5)).toEqual([]);
    const ok = await call("slack_message_post", { account: "acme", channel: "C1", text: "<!here> standup", allowBroadcast: true });
    expect(ok.json?.done).toBe(true);
  });

  it("does not treat e-mail addresses or plain words as broadcasts", () => {
    expect(hasBroadcast("mail me at here@example.com about the channel")).toBe(false);
    expect(hasBroadcast("everyone is welcome")).toBe(false);
  });

  it("posts, replies in a thread with a permalink, refuses archived channels and unknown threads", async () => {
    const r = await call("slack_message_post", { account: "acme", channel: "C1", text: "Thanks", threadTs: "1730000000.000100", format: "plain" });
    expect(r.json?.result).toMatchObject({ channel: "C1", where: "C1 (#general)", threadTs: "1730000000.000100", permalink: expect.stringContaining("https://acme.slack.com/") });
    expect(sl.writes()[0]?.body).toMatchObject({ thread_ts: "1730000000.000100", mrkdwn: false });
    expect((await call("slack_message_post", { account: "acme", channel: "C3", text: "x" })).text).toMatch(/archived/);
    expect((await call("slack_message_post", { account: "acme", channel: "C1", text: "x", threadTs: "1730000000.999999" })).text).toMatch(/no message with (that )?ts/);
    expect(sl.writes()).toHaveLength(1);
  });

  it("audits channel and ts only, never the text", async () => {
    const secret = "The acquisition closes Friday, keep it quiet";
    const r = await call("slack_message_post", { account: "acme", channel: "C1", text: secret });
    const [e] = await readAudit(5);
    expect(e).toMatchObject({ tool: "slack_message_post", service: "slack", target: `C1 (#general)@${String((r.json!.result as { ts: string }).ts)}`, summary: "posted a message" });
    expect(JSON.stringify(await readAuditAll(5))).not.toContain("acquisition");
    expect(JSON.stringify(await readAuditAll(5))).not.toContain(SLACK_USER_TOKEN);
  });

  it("slack_message_schedule: future window, user token only, says the person can cancel it", async () => {
    expect((await call("slack_message_schedule", { account: "acme", channel: "C1", text: "x", postAt: "2020-01-01T00:00:00Z" })).text).toMatch(/not at least a minute in the future/);
    expect((await call("slack_message_schedule", { account: "acme", channel: "C1", text: "x", postAt: new Date(Date.now() + 200 * 86400_000).toISOString() })).text).toMatch(/120 days/);
    const bot = await call("slack_message_schedule", { account: "acme-bot", channel: "C1", text: "x", postAt: inAnHour() });
    expect(bot.text).toMatch(/needs a user token/);
    expect(sl.requests).toHaveLength(0);
    const r = await call("slack_message_schedule", { account: "acme", channel: "C1", text: "Reminder for tomorrow", postAt: inAnHour() });
    expect(r.json?.result).toMatchObject({ scheduledMessageId: expect.stringMatching(/^Q/), note: expect.stringMatching(/cancel it in Slack/) });
    expect(sl.scheduled).toHaveLength(1);
    expect((await readAudit(5))[0]).toMatchObject({ tool: "slack_message_schedule", target: expect.stringMatching(/^C1 \(#general\) scheduled Q/) });
  });

  it("slack_reaction_add strips colons, checks the message, and treats an existing reaction as no change", async () => {
    const r = await call("slack_reaction_add", { account: "acme", channel: "C1", ts: "1730000000.000100", name: ":thumbsup:" });
    expect(r.json?.result).toMatchObject({ added: true, name: "thumbsup" });
    const again = await call("slack_reaction_add", { account: "acme", channel: "C1", ts: "1730000000.000100", name: "thumbsup" });
    expect(again.json?.result).toMatchObject({ added: false });
    expect((await call("slack_reaction_add", { account: "acme", channel: "C1", ts: "1730000000.999999", name: "eyes" })).text).toMatch(/no message with (that )?ts/);
    const reply = await call("slack_reaction_add", { account: "acme", channel: "C1", ts: "1730000000.000200", name: "eyes", dryRun: true });
    expect(reply.json?.wouldDo).toMatch(/Add :eyes: to message 1730000000.000200 in C1 \(#general\)/);
  });

  it("a bot posting where it was not invited gets the invite hint; a level change applies at once", async () => {
    sl.channels.push({ id: "C7", name: "ops", is_channel: true, is_member: true, is_archived: false });
    expect((await call("slack_message_post", { account: "acme-bot", channel: "C7", text: "x" })).text).toMatch(/not found, or this token cannot see it/);
    await setAccountMode("acme", "read", "owner@example.com");
    sl.requests.length = 0;
    expect((await call("slack_message_post", { account: "acme", channel: "C1", text: "hi" })).text).toMatch(/read only/);
    expect(sl.requests).toHaveLength(0);
  });

  it("has no tool that edits, deletes, uploads, invites, archives or touches settings", () => {
    const names = slack.tools.map((t) => t.name).join(" ");
    expect(names).not.toMatch(/delete|edit|update|upload|invite|kick|archive|setting|admin|remove/);
  });
});

describe("Slack accounts", () => {
  it("connects a user or bot token at level read and records workspace, identity and token kind", async () => {
    await connectTokenService(slack, new URLSearchParams({ label: "ws-a", token: SLACK_USER_TOKEN }), "o@example.com");
    expect(await getAccount("ws-a")).toMatchObject({ provider: "slack", mode: "read", mail: "off", email: "alice (user token)", service: { identity: "alice (user token)", detail: "Acme (T0ACME, acme.slack.com)" } });
    await connectTokenService(slack, new URLSearchParams({ label: "ws-b", token: SLACK_BOT_TOKEN }), "o@example.com");
    expect((await getAccount("ws-b")).service).toMatchObject({ identity: "crossdrive (bot token)" });
  });

  it("refuses a malformed or rejected token without echoing it", async () => {
    await expect(connectTokenService(slack, new URLSearchParams({ label: "ws-x", token: fakeToken("-", "xoxa", "2", "app", "token") }), "o@example.com")).rejects.toThrow(/does not look right/);
    const wrong = "xoxp-" + "9".repeat(40);
    const err = await connectTokenService(slack, new URLSearchParams({ label: "ws-x", token: wrong }), "o@example.com").catch((e: Error) => e.message);
    expect(err).toMatch(/did not accept these credentials.*invalid_auth/);
    expect(err).not.toContain(wrong);
    expect((await loadAccounts(true)).some((a) => a.label === "ws-x")).toBe(false);
  });

  it("status reports a revoked token without leaking it", async () => {
    sl.tokens.clear();
    const st = await accountStatus("acme");
    expect(st.accounts[0]).toMatchObject({ provider: "slack", token: { ok: false } });
    expect(JSON.stringify(st)).not.toContain(SLACK_USER_TOKEN);
  });

  it("toSlackTs accepts ISO 8601 and Slack timestamps", () => {
    expect(toSlackTs("2024-10-27T03:33:20Z")).toBe("1730000000.000000");
    expect(toSlackTs("1730000000.000100")).toBe("1730000000.000100");
    expect(toSlackTs("next week")).toBeUndefined();
  });
});
