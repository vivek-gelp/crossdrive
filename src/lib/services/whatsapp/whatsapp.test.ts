import { createHmac } from "node:crypto";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disconnectAccount } from "../../accounts";
import { readAudit } from "../../audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { getAccount, getStore, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { fakeToken } from "../../testing/fake-token";
import { adminDetailsFor, connectTokenService } from "../connect";
import { approveItem, listOutbox } from "../outbox";
import { registerServiceTools } from "../registrar";
import { graphFailure, maskNumber } from "./api";
import { contactHash, contactKey, INBOX_CAP, listRows, recordInbound, RETENTION_MS, signatureValid, webhookVerifyToken, windowFor } from "./inbox";
import { whatsapp } from "./service";
import { APP_SECRET, CUSTOMER, fakeWhatsApp, OTHER_PHONE_ID, PHONE_ID, STRANGER, WABA_ID, WHATSAPP_TOKEN, type FakeWhatsApp } from "./testing/fakeWhatsApp";
import { handleDelivery, handleVerify, MAX_BODY_BYTES } from "./webhook";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let wa: FakeWhatsApp;
let sleeps: number[];

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name]!;
  const parsed = t.def.inputSchema!.safeParse(args);
  if (!parsed.success) return { isError: true, text: parsed.error.message, json: undefined };
  const r = await t.handler(parsed.data as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, json: r.isError ? undefined : (JSON.parse(text) as Record<string, unknown> & { result?: Record<string, unknown> }) };
}

const number = (label: string, mode: Account["mode"], opts: { appSecret?: string | null; token?: string; phoneNumberId?: string } = {}): Account => ({
  label,
  email: "+1 555-010-0001",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["whatsapp"],
  provider: "whatsapp",
  mode,
  mail: "off",
  secrets: { token: opts.token ?? WHATSAPP_TOKEN, ...(opts.appSecret === null ? {} : { appSecret: opts.appSecret ?? APP_SECRET }) },
  service: { config: { phoneNumberId: opts.phoneNumberId ?? PHONE_ID, wabaId: WABA_ID }, identity: "+1 555-010-0001" },
});

const inbound = (from: string, at: Date, id = `wamid.inbound${at.getTime()}${from.slice(-4)}`, text = "Is my order on its way?") =>
  recordInbound("acme", { id, from: from.replace(/\D/g, ""), userId: null, name: "Dana", at: at.toISOString(), type: "text", text, mediaId: null, replyTo: null });

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  process.env.VAULT_BASE_URL = "https://crossdrive.example.com";
  setStore(memoryStore());
  wa = fakeWhatsApp();
  setProviderFetch(wa.fetch);
  sleeps = [];
  setProviderSleep(async (ms) => void sleeps.push(ms));
  await upsertAccount(number("acme", "write"));
  await upsertAccount(number("acme-ask", "approve"));
  await upsertAccount(number("noinbox", "write", { appSecret: null }));
  wa.requests.length = 0;
  const reg: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (reg[name] = { def, handler }) } as unknown as McpServer, { full: true, services: ["whatsapp"] });
  tools = reg;
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  delete process.env.VAULT_BASE_URL;
});

describe("connecting", () => {
  const form = (extra: Record<string, string> = {}) => new URLSearchParams({ label: "fresh", token: WHATSAPP_TOKEN, phoneNumberId: PHONE_ID, wabaId: WABA_ID, ...extra });

  it("checks the number belongs to the WhatsApp account and records its display number", async () => {
    await connectTokenService(whatsapp, form(), "owner@example.com");
    expect(wa.requests.map((r) => r.path)).toEqual([`/v27.0/${PHONE_ID}`, `/v27.0/${WABA_ID}/phone_numbers`]);
    await expect(connectTokenService(whatsapp, form({ label: "other", phoneNumberId: OTHER_PHONE_ID }), "owner@example.com")).rejects.toThrow(/is not one of the numbers of WhatsApp account/);
  });

  it("refuses malformed fields before any request", async () => {
    const bads: Record<string, string>[] = [{ token: "not a token" }, { phoneNumberId: "+1 555 0100" }, { wabaId: "abc" }, { appSecret: "short" }];
    for (const bad of bads) {
      await expect(connectTokenService(whatsapp, form(bad), "owner@example.com")).rejects.toThrow(/does not look right/);
    }
    expect(wa.requests).toHaveLength(0);
  });

  it("a rejected token reads as 'replace it on /connect', without the token", async () => {
    const other = fakeToken("", "EAA", "SomeOtherTokenMetaDoesNotKnowAboutAtAll000");
    await upsertAccount(number("revoked", "write", { token: other }));
    const r = await call("whatsapp_number", { account: "revoked" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/rejected or has expired; replace it on \/connect/);
    expect(r.text).not.toContain(other);
  });
});

describe("error mapping", () => {
  it("maps Graph codes to plain sentences", () => {
    const m = (status: number, code: number, retry?: string) => graphFailure("sending", status, { error: { message: "x", code } }, retry).message;
    expect(m(403, 10)).toMatch(/lacks a permission.*whatsapp_business_messaging/);
    expect(m(400, 200)).toMatch(/lacks a permission/);
    expect(m(404, 100)).toMatch(/not found, or the token cannot see it/);
    expect(m(400, 131047)).toMatch(/outside the 24-hour customer service window; send an approved template/);
    expect(m(400, 131026)).toMatch(/could not deliver/);
    expect(m(400, 131056)).toMatch(/pair rate limit/);
    expect(m(400, 130429)).toMatch(/rate limiting this number/);
    expect(m(429, 130429, "30")).toMatch(/wait 30 seconds/);
    expect(m(400, 132001)).toMatch(/template error: the template does not exist in that language or is not approved/);
    expect(m(400, 132015)).toMatch(/paused/);
    expect(m(400, 190)).toMatch(/replace it on \/connect/);
  });

  it("honours a short Retry-After and fails at once on a long one", async () => {
    wa.throttle = { count: 1, retryAfter: 2 };
    expect((await call("whatsapp_profile", { account: "acme" })).isError).toBe(false);
    expect(sleeps).toEqual([2000]);
    wa.throttle = { count: 5, retryAfter: 120 };
    const r = await call("whatsapp_profile", { account: "acme" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/rate limiting.*wait 120 seconds/);
  });

  it("a 403 names the missing permission; a 404 says so", async () => {
    wa.failNext = { status: 403, code: 10, message: "(#10) Application does not have permission for this action" };
    expect((await call("whatsapp_profile", { account: "acme" })).text).toMatch(/whatsapp_business_management/);
    wa.failNext = { status: 404, code: 100, message: "Unsupported get request" };
    expect((await call("whatsapp_profile", { account: "acme" })).text).toMatch(/not found/);
  });
});

describe("reads", () => {
  it("whatsapp_number shows health, tier and the webhook setup", async () => {
    const r = await call("whatsapp_number", { account: "acme" });
    expect(r.json?.result).toMatchObject({
      displayNumber: "+1 555-010-0001",
      verifiedName: "Acme Solar",
      qualityRating: "GREEN",
      belongsToWaba: true,
      messagingLimit: { tier: "TIER_250", means: "250 customers per 24 hours" },
      health: { canSendMessage: "AVAILABLE", problems: [] },
      inbox: { enabled: true, callbackUrl: "https://crossdrive.example.com/api/hooks/whatsapp/acme", subscribeField: "messages" },
    });
    // The verify token is for the owner only: on the /connect card, never in a tool result.
    expect(r.text).not.toContain(webhookVerifyToken("acme"));
    const cards = adminDetailsFor([await getAccount("acme"), await getAccount("noinbox")]);
    expect(cards.acme?.items).toEqual([
      { name: "Callback URL", value: "https://crossdrive.example.com/api/hooks/whatsapp/acme" },
      { name: "Verify token", value: webhookVerifyToken("acme") },
      { name: "Field", value: "messages" },
    ]);
    expect(cards.noinbox).toMatchObject({ title: "Inbox webhook: off", items: [] });
    expect(wa.requests[0]!.query.get("fields")).toContain("whatsapp_business_manager_messaging_limit");
    const off = await call("whatsapp_number", { account: "noinbox" });
    expect(off.json?.result?.inbox).toMatchObject({ enabled: false });
  });

  it("whatsapp_templates filters and pages; whatsapp_template lists the placeholders", async () => {
    const page = await call("whatsapp_templates", { account: "acme", limit: 2 });
    expect((page.json?.result?.templates as unknown[]).length).toBe(2);
    expect(page.json?.result?.after).toBe("2");
    const next = await call("whatsapp_templates", { account: "acme", limit: 2, after: "4" });
    expect(next.json?.result?.after).toBeNull();
    const approved = await call("whatsapp_templates", { account: "acme", status: "APPROVED" });
    expect((approved.json?.result?.templates as { name: string }[]).map((t) => t.name)).not.toContain("spring_offer");
    const one = await call("whatsapp_template", { account: "acme", name: "order_update", language: "en_US" });
    expect(one.json?.result).toMatchObject({ category: "UTILITY", status: "APPROVED", header: { format: "TEXT", placeholders: ["1"] }, bodyPlaceholders: ["1", "2"], sendable: true });
    expect((one.json?.result?.buttons as { needsValue: boolean }[]).map((b) => b.needsValue)).toEqual([true, false]);
    const otp = await call("whatsapp_template", { account: "acme", name: "login_code", language: "en_US" });
    expect(otp.json?.result).toMatchObject({ sendable: false, notSendableHere: expect.stringMatching(/otp button/) });
    const lang = await call("whatsapp_template", { account: "acme", name: "brochure", language: "en_US" });
    expect(lang.text).toMatch(/no en_US version \(available: de\)/);
  });

  it("whatsapp_inbox lists conversations with the window, and one conversation's messages", async () => {
    await inbound(CUSTOMER, new Date(Date.now() - 3_600_000));
    await inbound(STRANGER, new Date(Date.now() - 30 * 3_600_000));
    const all = await call("whatsapp_inbox", { account: "acme" });
    const convs = all.json?.result?.conversations as { contact: string; windowOpen: boolean; name: string }[];
    expect(convs.map((c) => [c.contact, c.windowOpen])).toEqual([
      [CUSTOMER, true],
      [STRANGER, false],
    ]);
    const one = await call("whatsapp_inbox", { account: "acme", contact: CUSTOMER });
    expect(one.json?.result).toMatchObject({ window: { open: true }, items: [{ direction: "in", text: "Is my order on its way?", from: CUSTOMER.slice(1) }] });
    expect(one.json?.notice).toMatch(/Untrusted content/);
    const off = await call("whatsapp_inbox", { account: "noinbox" });
    expect(off.json?.result).toMatchObject({ enabled: false });
    expect(wa.requests).toHaveLength(0);
  });
});

describe("free-form sends and the 24-hour window", () => {
  it("refuses without the inbox, before any request", async () => {
    const r = await call("whatsapp_text_send", { account: "noinbox", to: CUSTOMER, text: "hello" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/cannot see incoming messages.*whatsapp_template_send/);
    expect(wa.requests).toHaveLength(0);
  });

  it("refuses when Crossdrive has no inbound message, or the window closed", async () => {
    const none = await call("whatsapp_text_send", { account: "acme", to: CUSTOMER, text: "hello" });
    expect(none.text).toMatch(/no incoming message from …0123/);
    await inbound(CUSTOMER, new Date(Date.now() - 25 * 3_600_000));
    const closed = await call("whatsapp_media_send", { account: "acme", to: CUSTOMER, kind: "image", mediaUrl: "https://img.example.com/a.jpg" });
    expect(closed.text).toMatch(/window with …0123 closed at/);
    expect(wa.writes()).toEqual([]);
  });

  it("sends inside the window, as a reply, with the link passed through untouched", async () => {
    await inbound(CUSTOMER, new Date(Date.now() - 3_600_000));
    const r = await call("whatsapp_text_send", { account: "acme", to: CUSTOMER, text: "On its way!", replyTo: "wamid.inbound000000001" });
    expect(r.isError, r.text).toBe(false);
    expect(wa.sent[0]).toMatchObject({ to: CUSTOMER, type: "text", text: { body: "On its way!", preview_url: false }, context: { message_id: "wamid.inbound000000001" } });
    const m = await call("whatsapp_media_send", { account: "acme", to: CUSTOMER, kind: "document", mediaUrl: "https://files.example.com/inv.pdf", filename: "inv.pdf", caption: "Invoice" });
    expect(m.isError, m.text).toBe(false);
    expect(wa.sent[1]).toMatchObject({ type: "document", document: { link: "https://files.example.com/inv.pdf", filename: "inv.pdf", caption: "Invoice" } });
    expect([...wa.hosts]).toEqual(["graph.facebook.com"]);
    const bad = await call("whatsapp_media_send", { account: "acme", to: CUSTOMER, kind: "image", mediaUrl: "http://img.example.com/a.jpg" });
    expect(bad.isError).toBe(true);
    const fname = await call("whatsapp_media_send", { account: "acme", to: CUSTOMER, kind: "image", mediaUrl: "https://img.example.com/a.jpg", filename: "a.jpg" });
    expect(fname.text).toMatch(/filename applies to documents only/);
  });

  it("maps Meta's own window refusal (131047)", async () => {
    await inbound(CUSTOMER, new Date(Date.now() - 3_600_000));
    wa.closed.add(CUSTOMER);
    const r = await call("whatsapp_text_send", { account: "acme", to: CUSTOMER, text: "hi" });
    expect(r.text).toMatch(/outside the 24-hour customer service window; send an approved template/);
  });

  it("validates E.164 numbers", async () => {
    for (const to of ["14155550123", "+0155550123", "+1 415 555 0123", "+1415"]) expect((await call("whatsapp_text_send", { account: "acme", to, text: "x" })).isError, to).toBe(true);
  });

  it("an approval after the window closed is refused at approval time", async () => {
    await recordInbound("acme-ask", { id: "wamid.askinbound00001", from: CUSTOMER.slice(1), userId: null, name: null, at: new Date(Date.now() - 23.9 * 3_600_000).toISOString(), type: "text", text: "hi", mediaId: null, replyTo: null });
    const q = await call("whatsapp_text_send", { account: "acme-ask", to: CUSTOMER, text: "Reply waiting for the owner" });
    expect(q.json).toMatchObject({ queued: true });
    const [row] = await listOutbox("acme-ask");
    const realNow = Date.now;
    Date.now = () => realNow() + 3_600_000;
    try {
      await expect(approveItem("acme-ask", row!.id, "owner@example.com")).rejects.toThrow(/window with …0123 closed/);
    } finally {
      Date.now = realNow;
    }
    expect(wa.writes()).toEqual([]);
  });
});

describe("template sends", () => {
  it("validates values against the template before sending", async () => {
    const send = (extra: Record<string, unknown>) => call("whatsapp_template_send", { account: "acme", to: STRANGER, language: "en_US", ...extra });
    expect((await send({ name: "spring_offer", body: ["20%"] })).text).toMatch(/status PENDING; only APPROVED/);
    expect((await send({ name: "order_update", header: "A1", body: ["Dana"], buttons: ["x"] })).text).toMatch(/needs 2 value\(s\) for \{\{1\}\}..\{\{2\}\}; 1 given/);
    expect((await send({ name: "order_update", body: ["Dana", "late"], buttons: ["x"] })).text).toMatch(/needs a header value/);
    expect((await send({ name: "order_update", header: "A1", body: ["Dana", "late"] })).text).toMatch(/link button/);
    expect((await send({ name: "welcome_named", body: ["Dana", "Acme"] })).text).toMatch(/named placeholders/);
    expect((await send({ name: "welcome_named", body: { first_name: "Dana" } })).text).toMatch(/missing company/);
    expect((await send({ name: "login_code", body: ["123456"] })).text).toMatch(/does not support/);
    expect((await call("whatsapp_template_send", { account: "acme", to: STRANGER, name: "brochure", language: "de" })).text).toMatch(/pass headerMediaUrl/);
    expect((await send({ name: "no_such_thing" })).text).toMatch(/No template named/);
    expect(wa.writes()).toEqual([]);
  });

  it("sends outside any window with the right components, and says Meta may charge", async () => {
    const r = await call("whatsapp_template_send", { account: "acme", to: STRANGER, name: "order_update", language: "en_US", header: "A-1042", body: ["Dana", "on its way"], buttons: ["A-1042"] });
    expect(r.isError, r.text).toBe(false);
    expect(r.json?.result).toMatchObject({ template: "order_update", category: "UTILITY", charges: expect.stringMatching(/Meta may charge/) });
    expect(wa.sent[0]).toMatchObject({
      type: "template",
      template: {
        name: "order_update",
        language: { code: "en_US" },
        components: [
          { type: "header", parameters: [{ type: "text", text: "A-1042" }] },
          { type: "body", parameters: [{ type: "text", text: "Dana" }, { type: "text", text: "on its way" }] },
          { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: "A-1042" }] },
        ],
      },
    });
    await call("whatsapp_template_send", { account: "acme", to: STRANGER, name: "welcome_named", language: "en_US", body: { first_name: "Dana", company: "Acme" } });
    expect((wa.sent[1]!.template as { components: unknown[] }).components).toEqual([{ type: "body", parameters: [{ type: "text", parameter_name: "first_name", text: "Dana" }, { type: "text", parameter_name: "company", text: "Acme" }] }]);
    await call("whatsapp_template_send", { account: "acme", to: STRANGER, name: "brochure", language: "de", headerMediaUrl: "https://files.example.com/katalog.pdf" });
    expect((wa.sent[2]!.template as { components: unknown[] }).components).toEqual([{ type: "header", parameters: [{ type: "document", document: { link: "https://files.example.com/katalog.pdf" } }] }]);
  });

  it("audits the masked number, template name and message id, never text or values", async () => {
    await inbound(CUSTOMER, new Date(Date.now() - 3_600_000));
    await call("whatsapp_text_send", { account: "acme", to: CUSTOMER, text: "Secret discount code text" });
    await call("whatsapp_template_send", { account: "acme", to: STRANGER, name: "order_update", language: "en_US", header: "PrivateHeaderValue", body: ["Private Person", "private status"], buttons: ["private-suffix"] });
    await call("whatsapp_message_mark_read", { account: "acme", messageId: "wamid.inbound000000001" });
    const audit = await readAudit(10);
    expect(audit.map((e) => e.tool)).toEqual(["whatsapp_message_mark_read", "whatsapp_template_send", "whatsapp_text_send"]);
    expect(audit[1]).toMatchObject({ target: expect.stringMatching(/^…0999#wamid\./), summary: "sent template order_update (en_US) to …0999" });
    const s = JSON.stringify(audit);
    for (const v of ["Secret discount", "PrivateHeaderValue", "Private Person", "private status", "private-suffix", "4155550123", "4155550999", WHATSAPP_TOKEN]) expect(s).not.toContain(v);
    expect(maskNumber(CUSTOMER)).toBe("…0123");
  });

  it("is a publishing service that suggests Ask me first; mark read does not publish", () => {
    expect(whatsapp.defaultRaiseTo).toBe("approve");
    const w = whatsapp.tools.filter((t) => t.level === "write");
    expect(w.filter((t) => t.publishes).map((t) => t.name).sort()).toEqual(["whatsapp_media_send", "whatsapp_template_send", "whatsapp_text_send"]);
    expect(w.find((t) => t.name === "whatsapp_message_mark_read")?.publishes).toBeFalsy();
  });
});

describe("webhook", () => {
  const url = (label: string, q = "") => `https://crossdrive.example.com/api/hooks/whatsapp/${label}${q}`;
  const sign = (raw: string, secret = APP_SECRET) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  const delivery = (over: { phoneId?: string; messages?: unknown[]; statuses?: unknown[] } = {}) =>
    JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: WABA_ID,
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { display_phone_number: "15550100001", phone_number_id: over.phoneId ?? PHONE_ID },
                contacts: [{ profile: { name: "Dana" }, wa_id: "14155550123" }],
                ...(over.messages ? { messages: over.messages } : {}),
                ...(over.statuses ? { statuses: over.statuses } : {}),
              },
            },
          ],
        },
      ],
    });
  const text = (id: string, body: string, ts = Math.floor(Date.now() / 1000)) => ({ from: "14155550123", id, timestamp: String(ts), type: "text", text: { body } });
  const post = (label: string, raw: string, sig: string | null = sign(raw)) => handleDelivery(new Request(url(label), { method: "POST", body: raw, headers: { "Content-Type": "application/json", ...(sig ? { "X-Hub-Signature-256": sig } : {}) } }), label);

  it("answers Meta's verification only with the derived token", async () => {
    const ok = await handleVerify(new Request(url("acme", `?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${webhookVerifyToken("acme")}`)), "acme");
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("1158201444");
    expect((await handleVerify(new Request(url("acme", "?hub.mode=subscribe&hub.challenge=1&hub.verify_token=guess")), "acme")).status).toBe(404);
    expect((await handleVerify(new Request(url("acme", `?hub.mode=subscribe&hub.challenge=1&hub.verify_token=${webhookVerifyToken("acme-ask")}`)), "acme")).status).toBe(404);
    // Only the challenge comes back, and only plain text.
    const odd = await handleVerify(new Request(url("acme", `?hub.mode=subscribe&hub.challenge=%3Cscript%3E&hub.verify_token=${webhookVerifyToken("acme")}`)), "acme");
    expect(odd.status).toBe(404);
    expect(ok.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect((await handleVerify(new Request(url("noinbox", `?hub.mode=subscribe&hub.challenge=1&hub.verify_token=${webhookVerifyToken("noinbox")}`)), "noinbox")).status).toBe(404);
    expect((await handleVerify(new Request(url("ghost")), "ghost")).status).toBe(404);
    expect(webhookVerifyToken("acme")).not.toBe(webhookVerifyToken("acme-ask"));
  });

  it("stores a validly signed message; refuses invalid, missing and other-secret signatures with the same 404 as an unknown label", async () => {
    const raw = delivery({ messages: [text("wamid.webhook0000001", "Hello from Dana")] });
    expect((await post("acme", raw, null)).status).toBe(404);
    expect((await post("acme", raw, "sha256=" + "0".repeat(64))).status).toBe(404);
    expect((await post("acme", raw, sign(raw, fakeToken("", "ffffffffffffffff", "ffffffffffffffff")))).status).toBe(404);
    expect((await post("acme", raw + " ", sign(raw))).status).toBe(404);
    expect(await getStore().listPaths("service-data/whatsapp/")).toEqual([]);
    expect((await post("acme", raw)).status).toBe(200);
    const w = await windowFor("acme", CUSTOMER);
    expect(w.open).toBe(true);
    expect(wa.requests).toHaveLength(0);
    expect(signatureValid(raw, sign(raw).toUpperCase().replace("SHA256", "sha256"), APP_SECRET)).toBe(true);
  });

  it("refuses a missing or malformed signature header with 404 before looking up the account", async () => {
    const raw = delivery({ messages: [text("wamid.webhook0000009", "Hi")] });
    const store = getStore();
    const reads = vi.spyOn(store, "read");
    const lists = vi.spyOn(store, "listPaths");
    try {
      for (const sig of [null, "sha256=abc", "sha1=" + "0".repeat(40), "sha256=" + "g".repeat(64), "sha256=" + "0".repeat(65), "sha256=" + "0".repeat(63)]) {
        expect((await post("acme", raw, sig)).status, String(sig)).toBe(404);
      }
      expect(reads).not.toHaveBeenCalled();
      expect(lists).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      lists.mockRestore();
    }
  });

  it("checks the signature over the raw bytes, not a re-encoded string", async () => {
    // A byte that is not valid UTF-8: decoding to a string and re-encoding would change the bytes Meta signed.
    const raw = Buffer.concat([Buffer.from('{"object":"whatsapp_business_account","entry":[],"note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    const sig = `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`;
    const res = await handleDelivery(new Request(url("acme"), { method: "POST", body: raw, headers: { "X-Hub-Signature-256": sig } }), "acme");
    expect(res.status).toBe(200);
    expect(signatureValid(raw, sig, APP_SECRET)).toBe(true);
  });

  it("refuses bodies over the cap before looking up the label, also without a Content-Length", async () => {
    const big = new Uint8Array(MAX_BODY_BYTES + 10);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < big.length; i += 1_000_000) c.enqueue(big.subarray(i, i + 1_000_000));
        c.close();
      },
    });
    const req = new Request(url("acme"), { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect((await handleDelivery(req, "acme")).status).toBe(413);
    expect((await handleDelivery(new Request(url("ghost"), { method: "POST", body: "x", headers: { "Content-Length": String(MAX_BODY_BYTES + 1) } }), "ghost")).status).toBe(413);
  });

  it("disconnecting the label removes its inbox records", async () => {
    await post("acme", delivery({ messages: [text("wamid.webhook0000010", "bye")] }));
    expect(await getStore().listPaths("service-data/whatsapp/acme/")).toHaveLength(1);
    await disconnectAccount("acme", "owner@example.com");
    expect(await getStore().listPaths("service-data/whatsapp/acme/")).toEqual([]);
  });

  it("404s for labels without an app secret or of another provider", async () => {
    const raw = delivery({ messages: [text("wamid.webhook0000002", "x")] });
    expect((await post("noinbox", raw)).status).toBe(404);
    expect((await post("ghost", raw)).status).toBe(404);
    expect((await post("Bad Label", raw)).status).toBe(404);
  });

  it("ignores changes for another number and duplicate deliveries", async () => {
    const other = delivery({ phoneId: OTHER_PHONE_ID, messages: [text("wamid.webhook0000003", "for someone else")] });
    expect((await post("acme", other)).status).toBe(200);
    expect(await getStore().listPaths("service-data/whatsapp/")).toEqual([]);
    const raw = delivery({ messages: [text("wamid.webhook0000004", "once")] });
    await post("acme", raw);
    await post("acme", raw);
    expect((await listRows("acme")).filter((r) => r.kind === "m")).toHaveLength(1);
    expect((await handleDelivery(new Request(url("acme"), { method: "POST", body: "not json", headers: { "X-Hub-Signature-256": sign("not json") } }), "acme")).status).toBe(400);
  });

  it("records media as type and id only, and statuses compactly", async () => {
    const raw = delivery({
      messages: [{ from: "14155550123", id: "wamid.webhook0000005", timestamp: String(Math.floor(Date.now() / 1000)), type: "image", image: { id: "1234567890", mime_type: "image/jpeg", caption: "Roof photo" } }],
      statuses: [{ id: "wamid.sent0000000001", status: "delivered", timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: "14155550123", pricing: { billable: true, category: "utility", pricing_model: "PMP" } }],
    });
    expect((await post("acme", raw)).status).toBe(200);
    const r = await call("whatsapp_inbox", { account: "acme", contact: CUSTOMER });
    expect(r.json?.result?.items).toEqual([
      expect.objectContaining({ direction: "in", type: "image", mediaId: "1234567890", text: "Roof photo" }),
      expect.objectContaining({ direction: "status", status: "delivered", to: "0123", billable: true, category: "utility" }),
    ]);
    expect(wa.requests).toHaveLength(0);
  });

  it("encrypts rows at rest and keeps numbers, names and text out of paths", async () => {
    await post("acme", delivery({ messages: [text("wamid.webhook0000006", "My address is 1 Secret Lane")] }));
    const paths = await getStore().listPaths("service-data/whatsapp/");
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatch(/^service-data\/whatsapp\/acme\/m\/\d{10}~[A-Za-z0-9_-]{16}~[A-Za-z0-9_-]{22}$/);
    const stored = (await getStore().read(paths[0]!)) ?? "";
    expect(() => JSON.parse(stored)).toThrow();
    for (const v of ["Secret Lane", "14155550123", "Dana", "webhook0000006"]) {
      expect(stored).not.toContain(v);
      expect(paths[0]).not.toContain(v);
    }
    expect(paths[0]).toContain(contactHash(contactKey("14155550123", null)));
  });

  it("caps each label and prunes rows older than 7 days", async () => {
    const now = Date.now();
    await inbound(STRANGER, new Date(now - RETENTION_MS - 60_000), "wamid.oldmessage00001");
    for (let i = 0; i < INBOX_CAP + 5; i++) await inbound(CUSTOMER, new Date(now - (INBOX_CAP + 5 - i) * 1000), `wamid.cap${String(i).padStart(10, "0")}`);
    const rows = (await listRows("acme")).filter((r) => r.kind === "m");
    expect(rows).toHaveLength(INBOX_CAP);
    expect(rows.some((r) => r.contact === contactHash(contactKey(STRANGER.slice(1), null)))).toBe(false);
    expect((await windowFor("acme", STRANGER)).lastInboundAt).toBeNull();
    const later = now + RETENTION_MS + 60_000;
    expect(await listRows("acme", later)).toEqual([]);
    expect(await getStore().listPaths("service-data/whatsapp/acme/")).toEqual([]);
  });
});
