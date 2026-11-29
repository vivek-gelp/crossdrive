import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAccountMode } from "../accounts";
import { readAudit } from "../audit";
import { setProviderFetch, setProviderSleep } from "../providers/env";
import { accountMode, getStore, removeAccount, setStore, updateAccount, upsertAccount, type Account } from "../store";
import { memoryStore } from "../testing/fakeDrive";
import { registerAllTools } from "../tools";
import { approveItem, enqueue, listOutbox, OUTBOX_MAX_PENDING, outboxOverview, pendingCount, pendingForAdmin, rejectAll, rejectItem } from "./outbox";
import { OUTBOX_TOOL, registerServiceTools, writeNote } from "./registrar";
import { slack } from "./slack/service";
import { fakeSlack, SLACK_USER_TOKEN, type FakeSlack } from "./slack/testing/fakeSlack";
import { slackMessagePost, slackReactionAdd } from "./slack/tools-write";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType; annotations?: Record<string, unknown>; description?: string }; handler: Handler };

const CTX = { http: { authInfo: { token: "t", clientId: "client-1", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
const OWNER = "owner@example.com";
const TEXT = "Hello team, the quarterly numbers are in the shared folder";
let tools: Record<string, Tool>;
let sl: FakeSlack;

function collect(register: (s: McpServer) => void): Record<string, Tool> {
  const reg: Record<string, Tool> = {};
  register({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer);
  return reg;
}

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
}

const acct = (label: string, mode: Account["mode"]): Account => ({
  label,
  email: "alice (user token)",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["slack-user"],
  provider: "slack",
  mode,
  mail: "off",
  secrets: { token: SLACK_USER_TOKEN },
  service: { config: {}, identity: "alice (user token)" },
});

async function queuePost(text = TEXT): Promise<string> {
  const r = await call("slack_message_post", { account: "acme", channel: "C1", text });
  expect(r.isError, r.text).toBe(false);
  expect(r.json?.queued).toBe(true);
  return r.json!.approvalId as string;
}

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  sl = fakeSlack();
  setProviderFetch(sl.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(acct("acme", "approve"));
  await upsertAccount({ label: "personal", email: "alex@example.com", refresh_token: "rt", connectedAt: "2026-01-01T00:00:00Z", scopes: ["drive"], provider: "google", mode: "write", mail: "draft" });
  sl.requests.length = 0;
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["slack"] }));
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
});

describe("levels", () => {
  it('"approve" is a kit level only: refused for Google and for services without write tools, read as read on core providers', async () => {
    await expect(setAccountMode("personal", "approve", OWNER)).rejects.toThrow(/services with write tools only/);
    await upsertAccount({ ...acct("pay", "read"), provider: "stripe", secrets: { key: "x" } });
    await expect(setAccountMode("pay", "approve", OWNER)).rejects.toThrow(/services with write tools only/);
    expect((await setAccountMode("acme", "approve", OWNER)).mode).toBe("approve");
    expect(accountMode({ mode: "approve", provider: "google" })).toBe("read");
    expect(accountMode({ mode: "approve" })).toBe("read");
    expect(accountMode({ mode: "approve", provider: "supabase" })).toBe("read");
    expect(accountMode({ mode: "approve", provider: "slack" })).toBe("approve");
  });

  it("write tool descriptions name the approve level, and publishing tools recommend it", () => {
    expect(writeNote(slackReactionAdd)).toMatch(/"approve"/);
    expect(writeNote(slackReactionAdd)).not.toMatch(/recommended/);
    expect(writeNote(slackMessagePost)).toMatch(/Publishes.*"approve" is the recommended level/);
    expect(tools.slack_message_post!.def.description).toMatch(/recommended level/);
  });
});

describe("queueing", () => {
  it("dryRun on an approve-level account previews and queues nothing", async () => {
    const r = await call("slack_message_post", { account: "acme", channel: "C1", text: TEXT, dryRun: true });
    expect(r.json).toMatchObject({ dryRun: true });
    expect(String(r.json?.note)).toMatch(/queued for the owner's approval/);
    expect(await listOutbox()).toEqual([]);
  });

  it("refusals in plan() happen at queueing time and queue nothing", async () => {
    const r = await call("slack_message_post", { account: "acme", channel: "C1", text: "hi @channel" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/allowBroadcast/);
    expect(await listOutbox()).toEqual([]);
  });

  it("returns what the assistant needs to tell the user", async () => {
    const r = await call("slack_message_post", { account: "acme", channel: "C1", text: TEXT });
    expect(r.json).toMatchObject({ queued: true, account: "acme", service: "slack" });
    expect(String(r.json?.note)).toMatch(/\/outbox/);
    expect(Date.parse(String(r.json?.expiresAt)) - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    expect(r.text).not.toContain(TEXT);
  });

  it(`caps pending items per account at ${OUTBOX_MAX_PENDING}`, async () => {
    const plan = { summary: "Post a message" };
    for (let i = 0; i < OUTBOX_MAX_PENDING; i++) await enqueue({ def: slack, tool: slackMessagePost, label: "acme", args: { channel: "C1", text: `n${i}` }, plan, requestedBy: "agent" });
    await expect(enqueue({ def: slack, tool: slackMessagePost, label: "acme", args: { channel: "C1", text: "one more" }, plan, requestedBy: "agent" })).rejects.toThrow(/limit is 50/);
  });

  it("refuses items over the size limit with a clear message", async () => {
    await expect(enqueue({ def: slack, tool: slackMessagePost, label: "acme", args: { channel: "C1", text: "x".repeat(210_000) }, plan: { summary: "s" }, requestedBy: "agent" })).rejects.toThrow(
      /too large to queue.*200 KB/,
    );
    expect(await listOutbox()).toEqual([]);
  });

  it("keeps only metadata in the path", async () => {
    const id = await queuePost();
    const [row] = await listOutbox();
    expect(row!.path).toMatch(new RegExp(`^outbox/acme/${id}~slack~slack_message_post~\\d+~pending$`));
    expect(row!.path).not.toContain("C1");
  });
});

describe("approving", () => {
  it("re-reads the account: back at read only keeps the item (failed, with the error) and sends nothing; raising it again lets it go", async () => {
    const id = await queuePost();
    await updateAccount("acme", { mode: "read" });
    await expect(approveItem("acme", id, OWNER)).rejects.toThrow(/back at Read only/);
    expect(sl.writes()).toEqual([]);
    const [row] = await listOutbox();
    expect(row).toMatchObject({ id, state: "failed" });
    const [view] = await pendingForAdmin();
    expect(view!.item.error).toMatch(/back at Read only/);
    await updateAccount("acme", { mode: "approve" });
    await approveItem("acme", id, OWNER);
    expect(sl.writes().map((w) => w.method)).toEqual(["chat.postMessage"]);
    expect(await listOutbox()).toEqual([]);
  });

  it("refuses when the label is gone or now belongs to another service", async () => {
    const id = await queuePost();
    await removeAccount("acme");
    await expect(approveItem("acme", id, OWNER)).rejects.toThrow(/no longer connected/);
    await upsertAccount({ ...acct("acme", "write"), provider: "github" });
    await expect(approveItem("acme", id, OWNER)).rejects.toThrow(/different service/);
    expect(sl.writes()).toEqual([]);
  });

  it("re-runs plan() at approval time: a precondition that no longer holds stops it", async () => {
    const id = await queuePost();
    (sl.channels.find((c) => c.id === "C1") as Record<string, unknown>).is_archived = true;
    await expect(approveItem("acme", id, OWNER)).rejects.toThrow(/archived/);
    expect(sl.writes()).toEqual([]);
  });

  it("a failure before any write request: the item stays failed and can simply be approved again", async () => {
    const id = await queuePost();
    (sl.channels.find((c) => c.id === "C1") as Record<string, unknown>).is_archived = true;
    await expect(approveItem("acme", id, OWNER)).rejects.toThrow(/archived/);
    const [row] = await listOutbox();
    expect(row).toMatchObject({ id, state: "failed" });
    (sl.channels.find((c) => c.id === "C1") as Record<string, unknown>).is_archived = false;
    await approveItem("acme", id, OWNER);
    expect(sl.writes()).toHaveLength(1);
  });

  it("a failure during or after the write request: state unknown, never re-sent without a second confirmation", async () => {
    const id = await queuePost();
    // The service accepts the message, then the answer is lost (a timeout after the send).
    setProviderFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await sl.fetch(input, init);
      if (String(input).includes("chat.postMessage")) throw new Error("socket hang up");
      return res;
    }) as typeof fetch);
    await expect(approveItem("acme", id, OWNER)).rejects.toThrow(/may have been sent/);
    expect(sl.writes()).toHaveLength(1);
    const [row] = await listOutbox();
    expect(row).toMatchObject({ id, state: "unknown" });
    const [view] = await pendingForAdmin();
    expect(view!.item.uncertain).toBe(true);
    // A plain approve is refused and sends nothing.
    setProviderFetch(sl.fetch);
    await expect(approveItem("acme", id, OWNER)).rejects.toThrow(/check .* before/i);
    expect(sl.writes()).toHaveLength(1);
    const overview = await outboxOverview();
    expect(overview.find((e) => e.approvalId === id)?.state).toBe("unknown");
    // Only the explicit confirmation sends it again.
    await approveItem("acme", id, OWNER, { confirmUnknown: true });
    expect(sl.writes()).toHaveLength(2);
    expect(await listOutbox()).toEqual([]);
  });

  it("an unknown item can still be rejected (nothing more is sent)", async () => {
    const id = await queuePost();
    setProviderFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("chat.postMessage")) throw new Error("socket hang up");
      return sl.fetch(input, init);
    }) as typeof fetch);
    await expect(approveItem("acme", id, OWNER)).rejects.toThrow(/may have been sent/);
    await rejectItem("acme", id, OWNER);
    expect(await listOutbox()).toEqual([]);
  });

  it("two approvals at once send once", async () => {
    const id = await queuePost();
    const rs = await Promise.allSettled([approveItem("acme", id, OWNER), approveItem("acme", id, OWNER)]);
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(sl.writes()).toHaveLength(1);
  });

  it("reject all for one account leaves other accounts alone", async () => {
    await upsertAccount(acct("other", "approve"));
    await queuePost();
    await queuePost("Second message for the same workspace");
    await call("slack_message_post", { account: "other", channel: "C1", text: TEXT });
    expect(await pendingCount()).toBe(3);
    expect(await rejectAll("acme", OWNER)).toBe(2);
    expect((await listOutbox()).map((r) => r.label)).toEqual(["other"]);
    expect(sl.writes()).toEqual([]);
  });
});

describe("the outbox tool", () => {
  it("is registered once any service is connected, is read only, and never shows item text", async () => {
    expect(tools[OUTBOX_TOOL]?.def.annotations?.readOnlyHint).toBe(true);
    expect(collect((s) => registerServiceTools(s, { full: false, services: ["slack"] }))[OUTBOX_TOOL]).toBeDefined();
    expect(collect((s) => registerServiceTools(s, { full: true, services: [] }))[OUTBOX_TOOL]).toBeUndefined();
    const a = await queuePost();
    const b = await queuePost("Another message that must stay private");
    const c = await queuePost("Third message, rejected by the owner");
    await approveItem("acme", a, OWNER);
    await rejectItem("acme", c, OWNER);
    const r = await call(OUTBOX_TOOL, {});
    expect(r.text).not.toContain(TEXT);
    expect(r.text).not.toContain("must stay private");
    const items = (r.json?.items ?? []) as { approvalId: string; state: string; tool: string }[];
    expect(items.find((i) => i.approvalId === b)?.state).toBe("pending");
    expect(items.find((i) => i.approvalId === a)).toMatchObject({ state: "approved", tool: "slack_message_post" });
    expect(items.find((i) => i.approvalId === c)).toMatchObject({ state: "rejected", tool: "slack_message_post" });
    expect((await outboxOverview({ account: "nobody" })).length).toBe(0);
  });

  it("no MCP tool approves, rejects or changes a level", () => {
    const all = { ...collect(registerAllTools), ...collect((s) => registerServiceTools(s, { full: true })) };
    const names = Object.keys(all);
    expect(names).toContain(OUTBOX_TOOL);
    for (const n of names) expect(n, n).not.toMatch(/approv|reject|level|mode|outbox_/);
    for (const [n, t] of Object.entries(all)) {
      const shape = (t.def.inputSchema as unknown as { shape?: Record<string, unknown> } | undefined)?.shape ?? {};
      for (const k of Object.keys(shape)) expect(`${n}.${k}`).not.toMatch(/\.(approvalId|approve|level|mode)$/);
    }
  });

  it("the store never holds the text in clear", async () => {
    await queuePost();
    const [row] = await listOutbox();
    expect((await getStore().read(row!.path)) ?? "").not.toContain("quarterly");
    expect(JSON.stringify(await readAudit(10))).not.toContain("quarterly");
  });
});
