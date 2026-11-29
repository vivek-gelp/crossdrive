import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAudit } from "../../audit";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { accountStatus } from "../../status";
import { getAccount, loadAccounts, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { connectTokenService } from "../connect";
import { registerServiceTools } from "../registrar";
import { currencyDecimals, keyProblem, minorToDecimal, money, toUnix } from "./api";
import { stripe } from "./service";
import { fakeStripe, STRIPE_KEY, STRIPE_LIVE_KEY, type FakeStripe } from "./testing/fakeStripe";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
type R = Record<string, unknown>;

function collect(register: (s: McpServer) => void): Record<string, Tool> {
  const tools: Record<string, Tool> = {};
  register({ registerTool: (name: string, def: Tool["def"], handler: Handler) => void (tools[name] = { def, handler }) } as unknown as McpServer);
  return tools;
}

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let st: FakeStripe;

async function call(name: string, args: R) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const r = await t.handler(t.def.inputSchema!.parse({ account: "acme", ...args }) as R, CTX);
  const text = r.content[0]?.text ?? "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result: any = r.isError ? undefined : (JSON.parse(text) as { result: R }).result;
  return { isError: r.isError === true, text, result };
}

const stripeAccount = (label: string, key = STRIPE_KEY, mode: Account["mode"] = "read"): Account => ({
  label,
  email: "Acme Robotics Ltd (acct_1FakeAcme) · test mode",
  refresh_token: "",
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["restricted-key", "test"],
  provider: "stripe",
  mode,
  mail: "off",
  secrets: { apiKey: key },
  service: { config: {}, identity: `Acme Robotics Ltd (acct_1FakeAcme) · ${key.startsWith("rk_live_") ? "live" : "test"} mode` },
});

beforeEach(async () => {
  process.env.VAULT_ENC_KEY = Buffer.alloc(32, 3).toString("base64");
  process.env.VAULT_JWT_SECRET = Buffer.alloc(32, 7).toString("base64");
  setStore(memoryStore());
  st = fakeStripe();
  setProviderFetch(st.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(stripeAccount("acme"));
  st.requests.length = 0;
  tools = collect((s) => registerServiceTools(s, { full: true, services: ["stripe"] }));
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  delete process.env.VAULT_ENC_KEY;
  delete process.env.VAULT_JWT_SECRET;
});

describe("Stripe money and dates", () => {
  it("formats minor units for two-, zero- and three-decimal currencies", () => {
    expect(minorToDecimal(1234, "usd")).toBe("12.34");
    expect(minorToDecimal(5, "eur")).toBe("0.05");
    expect(minorToDecimal(-5, "usd")).toBe("-0.05");
    expect(minorToDecimal(5000, "jpy")).toBe("5000");
    expect(minorToDecimal(5000, "JPY")).toBe("5000");
    expect(minorToDecimal(-1500, "krw")).toBe("-1500");
    expect(minorToDecimal(1234, "kwd")).toBe("1.234");
    expect(minorToDecimal(500, "isk")).toBe("5.00");
    expect(minorToDecimal(500, "ugx")).toBe("5.00");
    expect(currencyDecimals("xof")).toBe(0);
    expect(money(123456789, "usd")).toEqual({ amount: 123456789, currency: "usd", decimal: "1234567.89", formatted: "1,234,567.89 USD" });
    expect(money(1234567, "jpy")?.formatted).toBe("1,234,567 JPY");
    expect(money(undefined, "usd")).toBeNull();
  });

  it("reads date-only ends as the whole UTC day", () => {
    expect(toUnix("2026-11-01")).toBe(Date.UTC(2026, 10, 1) / 1000);
    expect(toUnix("2026-11-01", true)).toBe(Date.UTC(2026, 10, 1, 23, 59, 59) / 1000);
    expect(toUnix("2026-11-01T12:00:00+01:00")).toBe(Date.UTC(2026, 10, 1, 11) / 1000);
  });
});

describe("Stripe keys", () => {
  it("refuses secret, organization and publishable keys by prefix, without echoing them", () => {
    for (const [k, re] of [
      ["sk_live_" + "a".repeat(30), /secret key \(sk_…\)/],
      ["sk_test_" + "a".repeat(30), /secret key/],
      ["sk_org_live_" + "a".repeat(30), /organization API key/],
      ["pk_live_" + "a".repeat(30), /publishable key/],
      ["whsec_" + "a".repeat(30), /webhook signing secret/],
      ["hello", /does not look like/],
    ] as const) {
      const p = keyProblem(k);
      expect(p).toMatch(re);
      expect(p).toMatch(/restricted key \(rk_live_… or rk_test_…\)/);
      expect(p).not.toContain(k);
    }
    expect(keyProblem(STRIPE_KEY)).toBeUndefined();
    expect(keyProblem(STRIPE_LIVE_KEY)).toBeUndefined();
  });

  it("connect refuses a non-restricted key before any request and stores nothing", async () => {
    for (const k of ["sk_live_" + "b".repeat(40), "sk_org_live_" + "b".repeat(40), "pk_test_" + "b".repeat(40)]) {
      const e = await connectTokenService(stripe, new URLSearchParams({ label: "acme2", apiKey: k }), "o@example.com").catch((x: Error) => x.message);
      expect(e).toMatch(/only accepts a restricted key/);
      expect(e).not.toContain(k);
    }
    expect(st.requests).toHaveLength(0);
    expect((await loadAccounts(true)).map((a) => a.label)).not.toContain("acme2");
  });

  it("connects a test key at level read and shows test mode in the identity; a live key says live", async () => {
    await connectTokenService(stripe, new URLSearchParams({ label: "acme-test", apiKey: STRIPE_KEY }), "o@example.com");
    expect(await getAccount("acme-test")).toMatchObject({ provider: "stripe", mode: "read", mail: "off", service: { identity: "Acme Robotics Ltd (acct_1FakeAcme) · test mode", detail: "TEST MODE: sandbox data, no real money" } });
    await connectTokenService(stripe, new URLSearchParams({ label: "acme-live", apiKey: STRIPE_LIVE_KEY }), "o@example.com");
    expect(await getAccount("acme-live")).toMatchObject({ service: { identity: "Acme Robotics Ltd (acct_1FakeAcme) · live mode", detail: "Live mode, GB" } });
    expect(st.requests.every((r) => r.path === "/v1/account" && r.method === "GET")).toBe(true);
    expect(JSON.stringify(await readAudit(10))).not.toContain(STRIPE_KEY);
  });

  it("connect reports a rejected key or a missing Accounts permission without leaking the key", async () => {
    const wrong = "rk_live_" + "Z".repeat(40);
    const e = await connectTokenService(stripe, new URLSearchParams({ label: "acme2", apiKey: wrong }), "o@example.com").catch((x: Error) => x.message);
    expect(e).toMatch(/did not accept these credentials.*token rejected \(401\)/);
    expect(e).not.toContain(wrong);
    st.deny.set("/v1/account", "rak_connected_account_read");
    const e2 = await connectTokenService(stripe, new URLSearchParams({ label: "acme2", apiKey: STRIPE_KEY }), "o@example.com").catch((x: Error) => x.message);
    expect(e2).toMatch(/missing a permission \(403\): it needs rak_connected_account_read/);
    expect(e2).not.toContain(STRIPE_KEY);
    expect((await loadAccounts(true)).map((a) => a.label)).not.toContain("acme2");
  });
});

describe("Stripe requests and errors", () => {
  it("sends the pinned Stripe-Version, a bearer restricted key and a generic User-Agent, to api.stripe.com only", async () => {
    await call("stripe_account", {});
    const r = st.requests[0]!;
    expect(r.headers["stripe-version"]).toBe("2026-11-18.endive");
    expect(r.auth).toBe(`Bearer ${STRIPE_KEY}`);
    expect(r.headers["user-agent"]).toMatch(/^crossdrive-mcp/);
    expect([...st.hosts]).toEqual(["api.stripe.com"]);
  });

  it("maps 401, 403, 404 and 429 to plain messages without the key", async () => {
    st.keys.clear();
    const a = await call("stripe_balance", {});
    expect(a.text).toMatch(/token rejected \(401\).*replace it on \/connect/i);
    expect(a.text).not.toContain(STRIPE_KEY);
    expect(a.text).not.toMatch(/rk_test_51/);

    st.keys.add(STRIPE_KEY);
    st.deny.set("/v1/customers", "rak_customer_read");
    const b = await call("stripe_customers", {});
    expect(b.text).toMatch(/missing a permission \(403\): it needs rak_customer_read/);
    expect(b.text).toMatch(/Developers, API keys/);
    expect(b.text).not.toContain(STRIPE_KEY);
    st.deny.clear();

    const c = await call("stripe_invoices", { id: "in_nope" });
    expect(c.text).toMatch(/not found \(404\).*No such invoice/);

    const sleeps: number[] = [];
    setProviderSleep(async (ms) => void sleeps.push(ms));
    let n = 0;
    setProviderFetch((async (u: string, init?: RequestInit) => (n++ === 0 ? new Response("{}", { status: 429, headers: { "retry-after": "3" } }) : st.fetch(u, init))) as typeof fetch);
    expect((await call("stripe_balance", {})).isError).toBe(false);
    expect(sleeps).toEqual([3000]);
    setProviderFetch((async () => new Response(JSON.stringify({ error: { message: "Too many requests" } }), { status: 429, headers: { "retry-after": "7" } })) as typeof fetch);
    const d = await call("stripe_balance", {});
    expect(d.text).toMatch(/rate limited \(429\); try again in 7 s/);
  });

  it("rejects malformed ids and reversed date ranges before any request", async () => {
    await expect(call("stripe_customers", { id: "../v1/account" })).rejects.toThrow();
    await expect(call("stripe_charges", { createdFrom: "yesterday" })).rejects.toThrow();
    const r = await call("stripe_charges", { createdFrom: "2026-11-20", createdTo: "2026-11-01" });
    expect(r.text).toMatch(/after to/);
    expect(st.requests).toHaveLength(0);
  });

  it("has no write tools; nothing but GET ever reaches Stripe, even at level write", async () => {
    expect(stripe.tools.every((t) => t.level === "read")).toBe(true);
    await upsertAccount(stripeAccount("acme", STRIPE_KEY, "write"));
    for (const t of stripe.tools) await call(t.name, (await import("./testing/conformance")).conformance.samples[t.name]!);
    expect(st.writes()).toHaveLength(0);
    expect(st.requests.every((r) => r.method === "GET")).toBe(true);
  });
});

describe("Stripe read tools", () => {
  it("stripe_account summarises the account and the mode, without bank or identity details", async () => {
    const r = await call("stripe_account", {});
    expect(r.result).toMatchObject({ id: "acct_1FakeAcme", businessName: "Acme Robotics Ltd", country: "GB", defaultCurrency: "gbp", mode: "test", chargesEnabled: true, payoutSchedule: { interval: "daily", delayDays: 3 } });
    expect(r.text).not.toMatch(/00012345678|dob|account_number/);
  });

  it("stripe_balance returns raw and decimal amounts per currency, zero-decimal JPY included", async () => {
    const r = await call("stripe_balance", {});
    expect(r.result.mode).toBe("test");
    expect(r.result.available).toEqual([expect.objectContaining({ amount: 123456, currency: "gbp", decimal: "1234.56", formatted: "1,234.56 GBP" }), expect.objectContaining({ amount: 5000, currency: "jpy", decimal: "5000", formatted: "5,000 JPY" })]);
  });

  it("lists page with next/cursor; search pages with next_page", async () => {
    const p1 = await call("stripe_customers", { limit: 2 });
    expect(p1.result.customers.map((c: R) => c.id)).toEqual(["cus_C", "cus_B"]);
    expect(p1.result).toMatchObject({ hasMore: true, next: "cus_B" });
    const p2 = await call("stripe_customers", { limit: 2, cursor: p1.result.next });
    expect(p2.result.customers.map((c: R) => c.id)).toEqual(["cus_A"]);
    expect(p2.result.hasMore).toBe(false);
    expect(p2.result.next).toBeUndefined();
    expect(st.requests[1]!.query.get("starting_after")).toBe("cus_B");

    const s1 = await call("stripe_customers", { query: 'email~"example.com"', limit: 2 });
    expect(st.requests.at(-1)!.path).toBe("/v1/customers/search");
    expect(s1.result).toMatchObject({ hasMore: true, next: "off_2" });
    const s2 = await call("stripe_customers", { query: 'email~"example.com"', limit: 2, cursor: s1.result.next });
    expect(s2.result.customers.map((c: R) => c.id)).toEqual(["cus_A"]);
    expect(st.requests.at(-1)!.query.get("page")).toBe("off_2");
  });

  it("stripe_customers with id gives brand and last4 of the default payment method only", async () => {
    const r = await call("stripe_customers", { id: "cus_A" });
    expect(r.result).toMatchObject({ id: "cus_A", name: "Wayne Enterprises", defaultPaymentMethod: { type: "card", brand: "visa", last4: "4242" }, country: "GB" });
    expect(st.requests[0]!.query.getAll("expand[]")).toEqual(["invoice_settings.default_payment_method"]);
    expect(r.text).not.toMatch(/fpSECRETfp|424242|Secret Street|exp_year/);
  });

  it("stripe_invoices filters by status and returns one invoice with its lines", async () => {
    const l = await call("stripe_invoices", { status: "paid" });
    expect(l.result.invoices.map((i: R) => i.id)).toEqual(["in_3", "in_1"]);
    const one = await call("stripe_invoices", { id: "in_2" });
    expect(one.result).toMatchObject({ number: "ACME-0002", status: "open", amountRemaining: { amount: 120000, decimal: "1200.00" }, tax: { amount: 20000 }, dueDate: "2026-12-12T00:00:00.000Z" });
    const paid = await call("stripe_invoices", { id: "in_1" });
    expect(paid.result).toMatchObject({ subscription: "sub_1", paidAt: "2026-11-10T10:00:00.000Z", lines: [{ id: "il_1", price: "price_1", product: "prod_1", amount: { amount: 10000 } }], linesTruncated: false });
    expect((await call("stripe_invoices", { id: "in_3" })).text).not.toContain("in_3_secret");
  });

  it("stripe_charges shows failure reasons and card brand/last4; payment intents never show the client secret", async () => {
    const f = await call("stripe_charges", { query: 'status:"failed"' });
    expect(f.result.charges).toEqual([expect.objectContaining({ id: "ch_2", failureCode: "card_declined", failureMessage: "Your card was declined.", outcome: expect.objectContaining({ reason: "insufficient_funds" }), paymentMethod: { type: "card", brand: "visa", last4: "0341" } })]);
    expect(f.text).not.toMatch(/fpSECRETfp|risk_score|riskScore/);
    const pi = await call("stripe_payment_intents", {});
    expect(pi.text).not.toMatch(/_secret_/);
    expect(pi.result.paymentIntents[0]).toMatchObject({ id: "pi_2", lastPaymentError: { code: "card_declined", declineCode: "insufficient_funds" } });
    expect(pi.text).not.toContain("0341");
  });

  it("stripe_disputes gives due dates and keeps only those needing a response on request", async () => {
    const all = await call("stripe_disputes", {});
    expect(all.result.disputes).toHaveLength(2);
    const due = await call("stripe_disputes", { needsResponse: true });
    expect(due.result.disputes).toEqual([expect.objectContaining({ id: "dp_1", status: "needs_response", evidenceDueBy: "2026-12-01T23:59:59.000Z", hasEvidence: false })]);
    expect(due.text).not.toMatch(/Private note|file_123/);
  });

  it("payouts never show bank details; refunds, subscriptions, products and prices shape their fields", async () => {
    const po = await call("stripe_payouts", {});
    expect(po.result.payouts[0]).toMatchObject({ id: "po_2", status: "failed", failureCode: "account_closed" });
    expect(po.text).not.toMatch(/00012345678|ba_1/);
    expect((await call("stripe_refunds", { charge: "ch_1" })).result.refunds).toEqual([expect.objectContaining({ id: "re_1", amount: expect.objectContaining({ decimal: "25.00" }), reason: "requested_by_customer" })]);
    const sub = await call("stripe_subscriptions", { id: "sub_1" });
    expect(sub.result.items).toEqual([expect.objectContaining({ price: "price_1", interval: "month", unitAmount: expect.objectContaining({ formatted: "100.00 GBP" }), currentPeriodEnd: "2026-12-10T00:00:00.000Z" })]);
    const prod = await call("stripe_products", { id: "prod_1" });
    expect(prod.result.prices.map((p: R) => p.id)).toEqual(["price_2", "price_1"]);
    expect(prod.result.prices[0].unitAmount).toMatchObject({ amount: 1200, decimal: "1200" });
    const bt = await call("stripe_balance_transactions", { type: "charge" });
    expect(bt.result.transactions).toEqual([expect.objectContaining({ id: "txn_1", fee: expect.objectContaining({ decimal: "1.70" }), net: expect.objectContaining({ decimal: "98.30" }) })]);
  });

  it("date filters go to Stripe as created[gte]/created[lte]", async () => {
    const r = await call("stripe_charges", { createdFrom: "2026-11-12", createdTo: "2026-11-13" });
    expect(r.result.charges.map((c: R) => c.id)).toEqual(["ch_3"]);
    expect(st.requests[0]!.query.get("created[gte]")).toBe(String(Date.UTC(2026, 10, 12) / 1000));
    expect(st.requests[0]!.query.get("created[lte]")).toBe(String(Date.UTC(2026, 10, 13, 23, 59, 59) / 1000));
  });
});

describe("stripe_revenue_summary", () => {
  it("sums succeeded captured charges net of refunds per currency, JPY without decimals", async () => {
    const r = await call("stripe_revenue_summary", { from: "2026-11-01", to: "2026-11-30" });
    expect(r.result.totals).toEqual([
      { currency: "gbp", count: 1, gross: expect.objectContaining({ amount: 10000 }), refunded: expect.objectContaining({ amount: 2500 }), net: expect.objectContaining({ amount: 7500, decimal: "75.00", formatted: "75.00 GBP" }) },
      { currency: "jpy", count: 1, gross: expect.objectContaining({ amount: 5000 }), refunded: expect.objectContaining({ amount: 0 }), net: expect.objectContaining({ amount: 5000, decimal: "5000", formatted: "5,000 JPY" }) },
    ]);
    expect(r.result).toMatchObject({ basis: "charges", truncated: false, pagesRead: 1, objectsRead: 4, notSummed: { failed: 1, pending: 0, uncaptured: 1 } });
    expect(r.result.note).toMatch(/Approximation, not accounting/);
  });

  it("basis=invoices sums paid invoices minus post-payment credit notes; currency filters", async () => {
    const r = await call("stripe_revenue_summary", { from: "2026-11-01", to: "2026-11-30", basis: "invoices" });
    expect(st.requests[0]!.query.get("status")).toBe("paid");
    expect(r.result.totals.map((t: R) => [t.currency, (t.net as R).amount])).toEqual([
      ["gbp", 9000],
      ["jpy", 5000],
    ]);
    const g = await call("stripe_revenue_summary", { from: "2026-11-01", to: "2026-11-30", basis: "invoices", currency: "JPY" });
    expect(g.result.totals.map((t: R) => t.currency)).toEqual(["jpy"]);
  });

  it("stops at maxPages with truncated=true", async () => {
    const base = Date.UTC(2026, 10, 20) / 1000;
    for (let i = 0; i < 250; i++) st.data.charges!.unshift({ id: `ch_bulk${i}`, amount: 100, amount_captured: 100, amount_refunded: 0, currency: "usd", status: "succeeded", captured: true, created: base + i });
    const r = await call("stripe_revenue_summary", { from: "2026-11-01", to: "2026-11-30", maxPages: 2 });
    expect(r.result).toMatchObject({ truncated: true, pagesRead: 2, objectsRead: 200 });
    expect(r.result.totals).toEqual([expect.objectContaining({ currency: "usd", count: 200, net: expect.objectContaining({ amount: 20000, decimal: "200.00" }) })]);
    expect(st.requests).toHaveLength(2);
    expect(st.requests.every((q) => q.query.get("limit") === "100")).toBe(true);
    await expect(call("stripe_revenue_summary", { from: "2026-11-01", to: "2026-11-30", maxPages: 26 })).rejects.toThrow();
  });
});

describe("Stripe accounts", () => {
  it("status checks the key and reports a revoked one without leaking it", async () => {
    expect((await accountStatus("acme")).accounts[0]).toMatchObject({ provider: "stripe", token: { ok: true } });
    st.keys.clear();
    const s = await accountStatus("acme");
    expect(s.accounts[0]).toMatchObject({ token: { ok: false } });
    expect(JSON.stringify(s)).not.toContain(STRIPE_KEY);
  });
});
