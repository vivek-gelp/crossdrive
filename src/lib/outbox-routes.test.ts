import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAudit } from "./audit";
import { jwtEnv } from "./config";
import { csrfToken } from "./csrf";
import { ADMIN_COOKIE } from "./http";
import { issueAdminSession } from "./jwt";
import { setProviderFetch, setProviderSleep } from "./providers/env";
import { enqueue, listOutbox } from "./services/outbox";
import { slack } from "./services/slack/service";
import { fakeSlack, SLACK_USER_TOKEN, type FakeSlack } from "./services/slack/testing/fakeSlack";
import { slackMessagePost } from "./services/slack/tools-write";
import { telegram } from "./services/telegram/service";
import { TELEGRAM_TOKEN } from "./services/telegram/testing/fakeTelegram";
import { telegramPhotoSend } from "./services/telegram/tools-write";
import { setStore, upsertAccount, type Account } from "./store";
import { memoryStore } from "./testing/fakeDrive";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

const { default: OutboxPage } = await import("../../app/outbox/page");
const { POST } = await import("../../app/outbox/action/route");

const BASE = "http://crossdrive.test";
let sl: FakeSlack;

const acct = (label: string, provider: string, secrets: Record<string, string>): Account =>
  ({ label, email: "x", refresh_token: "", connectedAt: "2026-11-01T00:00:00Z", scopes: [provider], provider, mode: "approve", mail: "off", secrets, service: { config: {}, identity: "alice" } }) as Account;

beforeEach(async () => {
  process.env.VAULT_ALLOWED_EMAILS = "owner@example.com,alex@example.com";
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 9).toString("base64");
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_BASE_URL = BASE;
  jar.clear();
  setStore(memoryStore());
  sl = fakeSlack();
  setProviderFetch(sl.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(acct("acme", "slack", { token: SLACK_USER_TOKEN }));
});
afterEach(() => {
  delete process.env.VAULT_ALLOWED_EMAILS;
  setStore(undefined);
  setProviderFetch(undefined);
  setProviderSleep(undefined);
});

async function signIn(): Promise<string> {
  const session = await issueAdminSession(jwtEnv(), { email: "owner@example.com" });
  jar.set(ADMIN_COOKIE, session);
  return session;
}

async function page(): Promise<string> {
  return renderToStaticMarkup((await OutboxPage({ searchParams: Promise.resolve({}) })) as ReactElement);
}

function post(session: string, form: Record<string, string>, headers: Record<string, string> = {}) {
  return POST(
    new Request(`${BASE}/outbox/action`, {
      method: "POST",
      headers: { cookie: `${ADMIN_COOKIE}=${session}`, origin: BASE, "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(form).toString(),
    }),
  );
}

const queue = (text: string) => enqueue({ def: slack, tool: slackMessagePost, label: "acme", args: { channel: "C1", text, format: "mrkdwn", allowBroadcast: false }, plan: { summary: "Post a message (n characters) to #general." }, requestedBy: "agent@example.com", client: "claude-client" });

describe("/outbox", () => {
  it("asks to sign in without an admin session and shows no item", async () => {
    await queue("Private text");
    const html = await page();
    expect(html).toContain("/connect/login?next=/outbox");
    expect(html).not.toContain("Private text");
  });

  it("shows the full preview as escaped text, media as text, never an embed", async () => {
    await signIn();
    await queue('<img src="https://tracker.example.com/p.gif"> **Launch** & <script>alert(1)</script>');
    await upsertAccount(acct("news", "telegram", { token: TELEGRAM_TOKEN }));
    await enqueue({ def: telegram, tool: telegramPhotoSend, label: "news", args: { chat: "@acmenews", photoUrl: "https://images.example.com/launch.jpg", caption: "Launch day" }, plan: { summary: "Send the photo" }, requestedBy: "agent@example.com" });
    const html = await page();
    expect(html).toContain("&lt;img src=&quot;https://tracker.example.com/p.gif&quot;&gt;");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toMatch(/<img|<script|<iframe/);
    expect(html).toContain('<code class="ob-url" translate="no">https://images.example.com/launch.jpg</code>');
    expect(html).not.toContain('href="https://images.example.com');
    expect(html).toContain("agent@example.com");
    expect(html).toContain("claude-client");
    expect(html).toContain("Approve and send");
    expect(html).toMatch(/<code>acme<\/code>.*Slack/);
    expect(html).toMatch(/<code>news<\/code>.*Telegram bots/);
  });

  it("approve needs the session, the CSRF token and the own origin; then sends once and audits", async () => {
    const session = await signIn();
    const { approvalId } = await queue("Approved text for the channel");
    const csrf = csrfToken(session, process.env.VAULT_JWT_SECRET!);
    const noToken = await post(session, { action: "approve", label: "acme", id: approvalId });
    expect(decodeURIComponent(noToken.headers.get("location") ?? "")).toMatch(/error=Form token/);
    const foreign = await post(session, { action: "approve", label: "acme", id: approvalId, csrf }, { origin: "https://evil.example.com" });
    expect(decodeURIComponent(foreign.headers.get("location") ?? "")).toMatch(/error=Request came from another site/);
    jar.clear();
    const signedOut = await post("", { action: "approve", label: "acme", id: approvalId, csrf });
    expect(decodeURIComponent(signedOut.headers.get("location") ?? "")).toMatch(/session expired/);
    expect(sl.writes()).toEqual([]);
    jar.set(ADMIN_COOKIE, session);
    const ok = await post(session, { action: "approve", label: "acme", id: approvalId, csrf });
    expect(ok.status).toBe(303);
    expect(decodeURIComponent(ok.headers.get("location") ?? "")).toMatch(/notice=Sent from acme/);
    const again = await post(session, { action: "approve", label: "acme", id: approvalId, csrf });
    expect(decodeURIComponent(again.headers.get("location") ?? "")).toMatch(/error=This item is no longer waiting/);
    expect(sl.writes()).toHaveLength(1);
    expect((await readAudit(5))[0]).toMatchObject({ tool: "slack_message_post", actor: "owner@example.com", requestedBy: "agent@example.com", approvalId });
  });

  it("an item whose last try may have been sent: shown prominently, plain approve refused, the second confirmation sends", async () => {
    const session = await signIn();
    const csrf = csrfToken(session, process.env.VAULT_JWT_SECRET!);
    const { approvalId } = await queue("Lost answer text");
    setProviderFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await sl.fetch(input, init);
      if (String(input).includes("chat.postMessage")) throw new Error("socket hang up");
      return res;
    }) as typeof fetch);
    const first = await post(session, { action: "approve", label: "acme", id: approvalId, csrf });
    expect(decodeURIComponent(first.headers.get("location") ?? "")).toMatch(/error=This may have been sent/);
    setProviderFetch(sl.fetch);
    const html = await page();
    expect(html).toContain("May have been sent");

    expect(html).toContain("may have been sent already.");
    expect(html).toContain("Check Slack before you retry.");
    expect(html).toContain('name="confirm" value="unknown"');
    expect(html).not.toContain("Try again: approve and send");
    const plain = await post(session, { action: "approve", label: "acme", id: approvalId, csrf });
    expect(decodeURIComponent(plain.headers.get("location") ?? "")).toMatch(/may have been sent already/);
    expect(sl.writes()).toHaveLength(1);
    const confirmed = await post(session, { action: "approve", label: "acme", id: approvalId, csrf, confirm: "unknown" });
    expect(decodeURIComponent(confirmed.headers.get("location") ?? "")).toMatch(/notice=Sent from acme/);
    expect(sl.writes()).toHaveLength(2);
  });

  it("reject and reject all send nothing", async () => {
    const session = await signIn();
    const csrf = csrfToken(session, process.env.VAULT_JWT_SECRET!);
    const a = await queue("first");
    await queue("second");
    await queue("third");
    await post(session, { action: "reject", label: "acme", id: a.approvalId, csrf });
    expect(await listOutbox()).toHaveLength(2);
    const all = await post(session, { action: "reject-all", label: "acme", csrf });
    expect(decodeURIComponent(all.headers.get("location") ?? "")).toMatch(/Rejected 2 items/);
    expect(await listOutbox()).toEqual([]);
    expect(sl.writes()).toEqual([]);
    const bad = await post(session, { action: "reject-all", label: "../accounts", csrf });
    expect(decodeURIComponent(bad.headers.get("location") ?? "")).toMatch(/Invalid label/);
  });
});
