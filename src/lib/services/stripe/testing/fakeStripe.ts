/**
 * In-memory fake of the Stripe REST surface the stripe_* tools use (api.stripe.com only, GET only). Bearer keys in
 * `keys` are accepted; anything else is 401 with Stripe's error shape. Every request is recorded.
 *
 * Lists are newest first with `starting_after` / `has_more`; `/search` endpoints understand one `field:"value"` or
 * `field~"value"` clause (else return everything) and page with `next_page`. `deny` maps a path prefix to the RAK
 * permission Stripe would name in its 403.
 */
import { fakeToken } from "../../../testing/fake-token";
type Obj = Record<string, unknown>;

export const STRIPE_KEY = fakeToken("_", "rk", "test", "51FakeRestrictedKeyForTests0123456789abcdefGHIJ");
export const STRIPE_LIVE_KEY = fakeToken("_", "rk", "live", "51FakeRestrictedLiveKeyForTests0123456789abcd");

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  auth: string | null;
  headers: Record<string, string>;
}

export interface FakeStripe {
  keys: Set<string>;
  data: Record<string, Obj[]>;
  account: Obj;
  deny: Map<string, string>;
  requests: FakeRequest[];
  hosts: Set<string>;
  writes(): FakeRequest[];
  fetch: typeof fetch;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

const err = (status: number, message: string, extra: Obj = {}) => json(status, { error: { type: "invalid_request_error", message, ...extra } });

const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const card = (brand: string, last4: string) => ({ type: "card", card: { brand, last4, exp_month: 12, exp_year: 2030, fingerprint: "fpSECRETfp", iin: "424242", country: "GB", funding: "credit" } });

export function fakeStripe(): FakeStripe {
  const keys = new Set([STRIPE_KEY, STRIPE_LIVE_KEY]);
  const requests: FakeRequest[] = [];
  const hosts = new Set<string>();
  const deny = new Map<string, string>();
  const account: Obj = {
    id: "acct_1FakeAcme",
    object: "account",
    business_profile: { name: "Acme Robotics Ltd", url: "https://acme.example.com" },
    settings: { dashboard: { display_name: "Acme", timezone: "Europe/London" }, payouts: { schedule: { interval: "daily", delay_days: 3 } } },
    country: "GB",
    default_currency: "gbp",
    email: "finance@acme.example.com",
    charges_enabled: true,
    payouts_enabled: true,
    requirements: { currently_due: [], disabled_reason: null },
    external_accounts: { data: [{ id: "ba_1", account_number: "00012345678", last4: "5678" }] },
    individual: { dob: { day: 1, month: 1, year: 1980 } },
  };
  const data: Record<string, Obj[]> = {
    balance_transactions: [
      { id: "txn_3", object: "balance_transaction", type: "payout", reporting_category: "payout", status: "available", amount: -50000, fee: 0, net: -50000, currency: "gbp", source: "po_1", created: T("2026-11-20T09:00:00Z"), available_on: T("2026-11-20T09:00:00Z"), description: "STRIPE PAYOUT" },
      { id: "txn_2", object: "balance_transaction", type: "refund", reporting_category: "refund", status: "available", amount: -2500, fee: 0, net: -2500, currency: "gbp", source: "re_1", created: T("2026-11-12T10:00:00Z"), available_on: T("2026-11-12T10:00:00Z") },
      { id: "txn_1", object: "balance_transaction", type: "charge", reporting_category: "charge", status: "available", amount: 10000, fee: 170, net: 9830, currency: "gbp", source: "ch_1", created: T("2026-11-10T10:00:00Z"), available_on: T("2026-11-13T00:00:00Z") },
    ],
    payouts: [
      { id: "po_2", object: "payout", amount: 7000, currency: "gbp", status: "failed", type: "bank_account", method: "standard", automatic: true, arrival_date: T("2026-11-25T00:00:00Z"), created: T("2026-11-24T00:00:00Z"), failure_code: "account_closed", failure_message: "The bank account has been closed.", destination: { id: "ba_1", account_number: "00012345678" } },
      { id: "po_1", object: "payout", amount: 50000, currency: "gbp", status: "paid", type: "bank_account", method: "standard", automatic: true, arrival_date: T("2026-11-21T00:00:00Z"), created: T("2026-11-20T09:00:00Z"), destination: "ba_1" },
    ],
    customers: [
      { id: "cus_C", object: "customer", name: "Globex", email: "ap@globex.example.com", currency: "usd", balance: 0, created: T("2026-11-05T00:00:00Z"), invoice_settings: { default_payment_method: null }, metadata: {} },
      { id: "cus_B", object: "customer", name: "Initech", email: "billing@initech.example.com", currency: "jpy", balance: -1500, created: T("2026-10-05T00:00:00Z"), invoice_settings: { default_payment_method: null }, metadata: {} },
      { id: "cus_A", object: "customer", name: "Wayne Enterprises", email: "pay@wayne.example.com", currency: "gbp", balance: 0, created: T("2026-09-05T00:00:00Z"), invoice_settings: { default_payment_method: "pm_1" }, address: { country: "GB", line1: "1 Secret Street" }, metadata: { tier: "gold" }, tax_exempt: "none" },
    ],
    payment_methods: [{ id: "pm_1", object: "payment_method", ...card("visa", "4242"), billing_details: { name: "Bruce", address: { line1: "1 Secret Street" } } }],
    invoices: [
      { id: "in_3", object: "invoice", number: "ACME-0003", status: "paid", customer: "cus_B", customer_name: "Initech", currency: "jpy", total: 5000, subtotal: 5000, amount_due: 5000, amount_paid: 5000, amount_remaining: 0, post_payment_credit_notes_amount: 0, created: T("2026-11-15T00:00:00Z"), status_transitions: { paid_at: T("2026-11-15T01:00:00Z") }, confirmation_secret: { client_secret: "in_3_secret_NOPE" }, total_taxes: [] },
      { id: "in_2", object: "invoice", number: "ACME-0002", status: "open", customer: "cus_C", customer_name: "Globex", currency: "usd", total: 120000, subtotal: 100000, amount_due: 120000, amount_paid: 0, amount_remaining: 120000, post_payment_credit_notes_amount: 0, created: T("2026-11-12T00:00:00Z"), due_date: T("2026-12-12T00:00:00Z"), hosted_invoice_url: "https://invoice.stripe.com/i/acct_1FakeAcme/in_2", status_transitions: {}, total_taxes: [{ amount: 20000 }] },
      { id: "in_1", object: "invoice", number: "ACME-0001", status: "paid", customer: "cus_A", customer_name: "Wayne Enterprises", currency: "gbp", total: 10000, subtotal: 10000, amount_due: 10000, amount_paid: 10000, amount_remaining: 0, post_payment_credit_notes_amount: 1000, created: T("2026-11-10T00:00:00Z"), status_transitions: { paid_at: T("2026-11-10T10:00:00Z") }, parent: { subscription_details: { subscription: "sub_1" } }, total_taxes: [] },
    ],
    invoice_lines: [
      { id: "il_1", object: "line_item", invoice: "in_1", description: "1 × Pro plan (at £100.00 / month)", amount: 10000, currency: "gbp", quantity: 1, pricing: { price_details: { price: "price_1", product: "prod_1" } }, period: { start: T("2026-11-10T00:00:00Z"), end: T("2026-12-10T00:00:00Z") } },
    ],
    subscriptions: [
      {
        id: "sub_1",
        object: "subscription",
        status: "active",
        customer: "cus_A",
        currency: "gbp",
        collection_method: "charge_automatically",
        cancel_at_period_end: false,
        start_date: T("2026-09-10T00:00:00Z"),
        created: T("2026-09-10T00:00:00Z"),
        latest_invoice: "in_1",
        items: { data: [{ id: "si_1", quantity: 1, current_period_start: T("2026-11-10T00:00:00Z"), current_period_end: T("2026-12-10T00:00:00Z"), price: { id: "price_1", product: "prod_1", unit_amount: 10000, currency: "gbp", recurring: { interval: "month", interval_count: 1 } } }] },
      },
    ],
    charges: [
      { id: "ch_4", object: "charge", amount: 3000, amount_captured: 0, amount_refunded: 0, currency: "gbp", status: "succeeded", paid: true, captured: false, refunded: false, disputed: false, created: T("2026-11-14T00:00:00Z"), payment_method_details: card("mastercard", "4444") },
      { id: "ch_3", object: "charge", amount: 5000, amount_captured: 5000, amount_refunded: 0, currency: "jpy", status: "succeeded", paid: true, captured: true, refunded: false, disputed: false, customer: "cus_B", created: T("2026-11-13T00:00:00Z"), payment_method_details: card("jcb", "0000") },
      { id: "ch_2", object: "charge", amount: 2000, amount_captured: 0, amount_refunded: 0, currency: "gbp", status: "failed", paid: false, captured: false, refunded: false, disputed: false, customer: "cus_A", failure_code: "card_declined", failure_message: "Your card was declined.", outcome: { type: "issuer_declined", reason: "insufficient_funds", seller_message: "The bank returned the decline code insufficient_funds.", network_status: "declined_by_network", risk_score: 12 }, created: T("2026-11-11T00:00:00Z"), payment_method_details: card("visa", "0341") },
      { id: "ch_1", object: "charge", amount: 10000, amount_captured: 10000, amount_refunded: 2500, currency: "gbp", status: "succeeded", paid: true, captured: true, refunded: false, disputed: true, customer: "cus_A", payment_intent: "pi_1", created: T("2026-11-10T10:00:00Z"), payment_method_details: card("visa", "4242"), billing_details: { address: { line1: "1 Secret Street" } } },
    ],
    payment_intents: [
      { id: "pi_2", object: "payment_intent", amount: 2000, amount_received: 0, currency: "gbp", status: "requires_payment_method", customer: "cus_A", client_secret: "pi_2_secret_DONOTLEAK", last_payment_error: { type: "card_error", code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds.", payment_method: card("visa", "0341") }, payment_method_types: ["card"], created: T("2026-11-11T00:00:00Z") },
      { id: "pi_1", object: "payment_intent", amount: 10000, amount_received: 10000, currency: "gbp", status: "succeeded", customer: "cus_A", client_secret: "pi_1_secret_DONOTLEAK", latest_charge: "ch_1", payment_method_types: ["card"], created: T("2026-11-10T10:00:00Z") },
    ],
    refunds: [{ id: "re_1", object: "refund", amount: 2500, currency: "gbp", status: "succeeded", reason: "requested_by_customer", charge: "ch_1", payment_intent: "pi_1", created: T("2026-11-12T10:00:00Z") }],
    disputes: [
      { id: "dp_2", object: "dispute", amount: 1000, currency: "gbp", status: "won", reason: "fraudulent", charge: "ch_1", created: T("2026-11-01T00:00:00Z"), evidence_details: { due_by: T("2026-11-10T23:59:59Z"), past_due: false, has_evidence: true, submission_count: 1 } },
      { id: "dp_1", object: "dispute", amount: 10000, currency: "gbp", status: "needs_response", reason: "product_not_received", charge: "ch_1", payment_intent: "pi_1", created: T("2026-11-16T00:00:00Z"), evidence: { customer_communication: "file_123", uncategorized_text: "Private note" }, evidence_details: { due_by: T("2026-12-01T23:59:59Z"), past_due: false, has_evidence: false, submission_count: 0 } },
    ],
    products: [{ id: "prod_1", object: "product", name: "Pro plan", active: true, type: "service", default_price: "price_1", created: T("2026-09-01T00:00:00Z"), updated: T("2026-09-01T00:00:00Z"), metadata: {} }],
    prices: [
      { id: "price_2", object: "price", product: "prod_1", active: true, type: "one_time", currency: "jpy", unit_amount: 1200, billing_scheme: "per_unit", created: T("2026-09-02T00:00:00Z") },
      { id: "price_1", object: "price", product: "prod_1", active: true, type: "recurring", currency: "gbp", unit_amount: 10000, lookup_key: "pro_monthly", billing_scheme: "per_unit", recurring: { interval: "month", interval_count: 1, usage_type: "licensed" }, created: T("2026-09-01T00:00:00Z") },
    ],
  };

  const FILTERS: Record<string, string> = { customer: "customer", status: "status", payment_intent: "payment_intent", charge: "charge", product: "product", type: "type", currency: "currency", email: "email", subscription: "subscription", payout: "payout" };

  function list(items: Obj[], q: URLSearchParams): Response {
    let rows = [...items];
    for (const [param, field] of Object.entries(FILTERS)) {
      const v = q.get(param);
      if (v === null) continue;
      if (param === "status" && v === "all") continue;
      if (param === "payout") rows = rows.filter((r) => r.type === "charge" || r.source === v);
      else rows = rows.filter((r) => String(r[field] ?? "") === v);
    }
    const active = q.get("active");
    if (active !== null) rows = rows.filter((r) => String(r.active) === active);
    const gte = q.get("created[gte]");
    const lte = q.get("created[lte]");
    if (gte) rows = rows.filter((r) => Number(r.created) >= Number(gte));
    if (lte) rows = rows.filter((r) => Number(r.created) <= Number(lte));
    const after = q.get("starting_after");
    if (after) {
      const i = rows.findIndex((r) => r.id === after);
      if (i < 0) return err(400, `No such object: '${after}'`, { param: "starting_after" });
      rows = rows.slice(i + 1);
    }
    const limit = Number(q.get("limit") ?? 10);
    if (!(limit >= 1 && limit <= 100)) return err(400, "Invalid integer: limit", { param: "limit" });
    return json(200, { object: "list", data: rows.slice(0, limit), has_more: rows.length > limit, url: "/v1/x" });
  }

  function search(items: Obj[], q: URLSearchParams): Response {
    const query = q.get("query") ?? "";
    const m = /^([a-z_.]+)\s*(:|~)\s*"([^"]*)"$/.exec(query.trim());
    let rows = [...items];
    if (m) {
      const [, field, op, value] = m;
      rows = rows.filter((r) => {
        const v = String(field!.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Obj)[k] : undefined), r) ?? "").toLowerCase();
        return op === ":" ? v === value!.toLowerCase() : v.includes(value!.toLowerCase());
      });
    }
    const page = q.get("page");
    const off = page ? Number(/^off_(\d+)$/.exec(page)?.[1] ?? NaN) : 0;
    if (Number.isNaN(off)) return err(400, "Invalid page", { param: "page" });
    const limit = Number(q.get("limit") ?? 10);
    const data = rows.slice(off, off + limit);
    const more = rows.length > off + limit;
    return json(200, { object: "search_result", data, has_more: more, next_page: more ? `off_${off + limit}` : null, url: "/v1/x/search" });
  }

  const one = (items: Obj[] | undefined, id: string) => items?.find((x) => x.id === id);

  function handle(req: FakeRequest): Response {
    const auth = req.auth ?? "";
    const key = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!keys.has(key)) return err(401, `Invalid API Key provided: ${key.slice(0, 8)}****${key.slice(-4)}`);
    for (const [prefix, perm] of deny) {
      if (req.path.startsWith(prefix)) return err(403, `The provided key '${key.slice(0, 8)}***${key.slice(-4)}' does not have the required permissions for this endpoint on account '${String(account.id)}'. Having the '${perm}' permission would allow this request to continue.`);
    }
    if (req.method !== "GET") return err(405, "Unexpected method");
    const p = req.path;
    const q = req.query;
    if (p === "/v1/account") return json(200, account);
    if (p === "/v1/balance") return json(200, { object: "balance", livemode: key.startsWith("rk_live_"), available: [{ amount: 123456, currency: "gbp", source_types: { card: 123456 } }, { amount: 5000, currency: "jpy" }], pending: [{ amount: 9830, currency: "gbp" }], instant_available: [] });
    let m: RegExpExecArray | null;
    if ((m = /^\/v1\/invoices\/([^/]+)\/lines$/.exec(p))) {
      if (!one(data.invoices, decodeURIComponent(m[1]!))) return err(404, `No such invoice: '${m[1]}'`, { code: "resource_missing" });
      return list(data.invoice_lines!.filter((l) => l.invoice === decodeURIComponent(m![1]!)), q);
    }
    if ((m = /^\/v1\/([a-z_]+)\/search$/.exec(p)) && data[m[1]!]) return search(data[m[1]!]!, q);
    if ((m = /^\/v1\/([a-z_]+)$/.exec(p)) && data[m[1]!]) return list(data[m[1]!]!, q);
    if ((m = /^\/v1\/([a-z_]+)\/([^/]+)$/.exec(p)) && data[m[1]!]) {
      const id = decodeURIComponent(m[2]!);
      const o = one(data[m[1]!], id);
      if (!o) return err(404, `No such ${m[1]!.replace(/s$/, "")}: '${id}'`, { code: "resource_missing", param: "id" });
      const out: Obj = structuredClone(o);
      if (m[1] === "customers" && q.getAll("expand[]").includes("invoice_settings.default_payment_method")) {
        const settings = out.invoice_settings as Obj;
        const pm = typeof settings.default_payment_method === "string" ? one(data.payment_methods, settings.default_payment_method) : null;
        settings.default_payment_method = pm ?? null;
      }
      return json(200, out);
    }
    return err(404, `Unrecognized request URL (GET: ${p}).`);
  }

  return {
    keys,
    data,
    account,
    deny,
    requests,
    hosts,
    writes: () => requests.filter((r) => r.method !== "GET" && r.method !== "HEAD"),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      hosts.add(url.hostname);
      const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const req: FakeRequest = { method: (init?.method ?? "GET").toUpperCase(), path: url.pathname, query: url.searchParams, auth: headers.authorization ?? null, headers };
      requests.push(req);
      if (url.hostname !== "api.stripe.com") return new Response("wrong host", { status: 599 });
      return handle(req);
    }) as typeof fetch,
  };
}
