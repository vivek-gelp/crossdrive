/** Read tools of the Stripe service. Every one runs with a client that may only GET; the service has no write tools. */
import { z } from "zod";
import type { ServiceApi } from "../http";
import { readTool } from "../types";
import {
  currencyArg,
  cursorArg,
  dateArg,
  enc,
  idArg,
  limitArg,
  listPage,
  money,
  pageFields,
  rangeQuery,
  searchArg,
  searchPage,
  shapeAccount,
  shapeBalanceAmounts,
  shapeBalanceTransaction,
  shapeCharge,
  shapeCustomer,
  shapeDispute,
  shapeInvoice,
  shapeInvoiceLine,
  shapePaymentIntent,
  shapePaymentMethod,
  shapePayout,
  shapePrice,
  shapeProduct,
  shapeRefund,
  shapeSubscription,
  stripeGet,
  type Obj,
  type Page,
  type Query,
} from "./api";

/** "live" / "test" from the identity recorded at connect time (verify writes "… · test mode" or "… · live mode"). */
export function modeOf(identity: string | undefined): "live" | "test" | null {
  if (!identity) return null;
  if (/· test mode$/.test(identity)) return "test";
  if (/· live mode$/.test(identity)) return "live";
  return null;
}

const createdArgs = {
  createdFrom: dateArg.optional().describe("Created on or after (YYYY-MM-DD UTC or ISO date-time)"),
  createdTo: dateArg.optional().describe("Created on or before (a date means the whole UTC day)"),
};
const PAGING = "Use a smaller limit and follow next.";

/** List or search, shaped. With `query`, the Search API is used and list filters are not applied. */
async function listOrSearch(api: ServiceApi, path: string, a: { query?: string; limit: number; cursor?: string }, filters: Query): Promise<Page> {
  return a.query ? searchPage(api, path, a.query, a.limit, a.cursor) : listPage(api, path, filters, a.limit, a.cursor);
}

export const stripeAccount = readTool({
  name: "stripe_account",
  title: "Account summary",
  description: "The Stripe account behind this label: business name, account id, country, default currency, live or test mode, whether charges and payouts are enabled, payout schedule and how many verification items are due.",
  input: {},
  async run({ api, identity }) {
    return shapeAccount(await stripeGet(api, "/v1/account"), modeOf(identity));
  },
});

export const stripeBalance = readTool({
  name: "stripe_balance",
  title: "Balance",
  description: "Current balance per currency: available (can be paid out), pending (not yet available) and instant-available where offered. Amounts come as the raw integer in the currency's smallest unit plus a decimal string.",
  input: {},
  async run({ api }) {
    const b = await stripeGet(api, "/v1/balance");
    return { mode: b.livemode === true ? "live" : b.livemode === false ? "test" : null, available: shapeBalanceAmounts(b.available), pending: shapeBalanceAmounts(b.pending), instantAvailable: shapeBalanceAmounts(b.instant_available) };
  },
});

export const stripeBalanceTransactions = readTool({
  name: "stripe_balance_transactions",
  title: "Balance transactions",
  description:
    "Movements of the Stripe balance (charges, refunds, fees, payouts, adjustments), newest first, with amount, fee and net. Filter by type (e.g. charge, refund, payout, stripe_fee, adjustment), currency, payout id or a created date range. With id, one transaction.",
  input: {
    id: idArg("Balance transaction", "txn_1MiN3gLkdIwHu7ix").optional(),
    type: z.string().regex(/^[a-z_]{2,64}$/).optional().describe("Transaction type, e.g. charge, refund, payout, stripe_fee"),
    currency: currencyArg.optional(),
    payout: idArg("Payout", "po_1Abc").optional().describe("Only transactions paid out in this automatic payout"),
    ...createdArgs,
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) return shapeBalanceTransaction(await stripeGet(api, `/v1/balance_transactions/${enc(a.id)}`));
    const p = await listPage(api, "/v1/balance_transactions", { type: a.type, currency: a.currency, payout: a.payout, ...rangeQuery("created", a.createdFrom, a.createdTo) }, a.limit, a.cursor);
    return { transactions: p.items.map(shapeBalanceTransaction), ...pageFields(p) };
  },
});

export const stripePayouts = readTool({
  name: "stripe_payouts",
  title: "Payouts",
  description: "Payouts to the bank account or card on file, newest first, with amount, status, arrival date and failure reason. Filter by status (pending, in_transit, paid, failed, canceled) or created date range. With id, one payout. Bank details are never returned.",
  input: {
    id: idArg("Payout", "po_1Abc").optional(),
    status: z.enum(["pending", "in_transit", "paid", "failed", "canceled"]).optional(),
    ...createdArgs,
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) return shapePayout(await stripeGet(api, `/v1/payouts/${enc(a.id)}`));
    const p = await listPage(api, "/v1/payouts", { status: a.status, ...rangeQuery("created", a.createdFrom, a.createdTo) }, a.limit, a.cursor);
    return { payouts: p.items.map(shapePayout), ...pageFields(p) };
  },
});

export const stripeCustomers = readTool({
  name: "stripe_customers",
  title: "Customers",
  description:
    "Customers, newest first; filter by exact email or created date range, or search with query (e.g. name~\"acme\", email~\"@acme.com\"). With id, one customer with the brand and last 4 digits of their default payment method (never the full number).",
  input: {
    id: idArg("Customer", "cus_NeGfPRiPKxeBi1").optional(),
    query: searchArg,
    email: z.string().email().max(512).optional().describe("Exact e-mail address (case-sensitive in Stripe)"),
    ...createdArgs,
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) {
      const c = await stripeGet(api, `/v1/customers/${enc(a.id)}`, { expand: ["invoice_settings.default_payment_method"] });
      if (c.deleted === true) return { id: c.id, deleted: true };
      const pm = ((c.invoice_settings ?? {}) as Obj).default_payment_method;
      const addr = (c.address ?? null) as Obj | null;
      return { ...shapeCustomer(c), defaultPaymentMethod: shapePaymentMethod(pm), country: addr?.country ?? null, taxExempt: c.tax_exempt ?? null };
    }
    const p = await listOrSearch(api, "/v1/customers", a, { email: a.email, ...rangeQuery("created", a.createdFrom, a.createdTo) });
    return { customers: p.items.map(shapeCustomer), ...pageFields(p) };
  },
});

export const stripeInvoices = readTool({
  name: "stripe_invoices",
  title: "Invoices",
  description:
    "Invoices, newest first, with totals, amount paid and remaining, due date and the hosted invoice link. Filter by status (draft, open, paid, uncollectible, void), customer, subscription or created date range, or search with query (e.g. number:\"ACME-0042\", total>10000). With id, one invoice with its line items.",
  input: {
    id: idArg("Invoice", "in_1MtHbELkdIwHu7ix").optional(),
    query: searchArg,
    status: z.enum(["draft", "open", "paid", "uncollectible", "void"]).optional(),
    customer: idArg("Customer", "cus_NeZwdNtLEOXuvB").optional(),
    subscription: idArg("Subscription", "sub_1MowQVLkdIwHu7ix").optional(),
    ...createdArgs,
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) {
      const inv = await stripeGet(api, `/v1/invoices/${enc(a.id)}`);
      const lines = await listPage(api, `/v1/invoices/${enc(a.id)}/lines`, {}, 100);
      return { ...shapeInvoice(inv), subtotal: money(inv.subtotal, inv.currency), tax: money(Array.isArray(inv.total_taxes) ? (inv.total_taxes as Obj[]).reduce((s, t) => s + (typeof t.amount === "number" ? t.amount : 0), 0) : undefined, inv.currency), description: inv.description ?? null, lines: lines.items.map(shapeInvoiceLine), linesTruncated: lines.hasMore };
    }
    const p = await listOrSearch(api, "/v1/invoices", a, { status: a.status, customer: a.customer, subscription: a.subscription, ...rangeQuery("created", a.createdFrom, a.createdTo) });
    return { invoices: p.items.map(shapeInvoice), ...pageFields(p) };
  },
});

export const stripeSubscriptions = readTool({
  name: "stripe_subscriptions",
  title: "Subscriptions",
  description:
    "Subscriptions with their prices, quantities and current period. Stripe lists non-canceled ones by default; status=all includes canceled. Filter by customer, price or created date range, or search with query (e.g. status:\"active\" AND metadata[\"plan\"]:\"pro\"). With id, one subscription.",
  input: {
    id: idArg("Subscription", "sub_1MowQVLkdIwHu7ix").optional(),
    query: searchArg,
    status: z.enum(["active", "all", "canceled", "ended", "incomplete", "incomplete_expired", "past_due", "paused", "trialing", "unpaid"]).optional(),
    customer: idArg("Customer", "cus_NeZwdNtLEOXuvB").optional(),
    price: idArg("Price", "price_1MoBy5LkdIwHu7ix").optional(),
    ...createdArgs,
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) return shapeSubscription(await stripeGet(api, `/v1/subscriptions/${enc(a.id)}`));
    const p = await listOrSearch(api, "/v1/subscriptions", a, { status: a.status, customer: a.customer, price: a.price, ...rangeQuery("created", a.createdFrom, a.createdTo) });
    return { subscriptions: p.items.map(shapeSubscription), ...pageFields(p) };
  },
});

export const stripeCharges = readTool({
  name: "stripe_charges",
  title: "Charges",
  description:
    "Charges (payment attempts), newest first, with status, amounts captured and refunded, card brand and last 4, and the failure code, message and outcome for failed ones. Filter by customer, payment intent or created date range, or search with query (e.g. status:\"failed\", amount>5000, payment_method_details.card.last4:4242). With id, one charge.",
  input: {
    id: idArg("Charge", "ch_3MmlLrLkdIwHu7ix").optional(),
    query: searchArg,
    customer: idArg("Customer", "cus_NeZwdNtLEOXuvB").optional(),
    paymentIntent: idArg("Payment intent", "pi_3MtwBwLkdIwHu7ix").optional(),
    ...createdArgs,
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) return shapeCharge(await stripeGet(api, `/v1/charges/${enc(a.id)}`));
    const p = await listOrSearch(api, "/v1/charges", a, { customer: a.customer, payment_intent: a.paymentIntent, ...rangeQuery("created", a.createdFrom, a.createdTo) });
    return { charges: p.items.map(shapeCharge), ...pageFields(p) };
  },
});

export const stripePaymentIntents = readTool({
  name: "stripe_payment_intents",
  title: "Payment intents",
  description:
    "Payment intents (a payment from start to finish), newest first, with status, amount received and the last payment error for failed or incomplete ones. Filter by customer or created date range, or search with query (e.g. status:\"requires_payment_method\"). With id, one payment intent. The client secret is never returned.",
  input: {
    id: idArg("Payment intent", "pi_3MtwBwLkdIwHu7ix").optional(),
    query: searchArg,
    customer: idArg("Customer", "cus_NeZwdNtLEOXuvB").optional(),
    ...createdArgs,
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) return shapePaymentIntent(await stripeGet(api, `/v1/payment_intents/${enc(a.id)}`));
    const p = await listOrSearch(api, "/v1/payment_intents", a, { customer: a.customer, ...rangeQuery("created", a.createdFrom, a.createdTo) });
    return { paymentIntents: p.items.map(shapePaymentIntent), ...pageFields(p) };
  },
});

export const stripeRefunds = readTool({
  name: "stripe_refunds",
  title: "Refunds",
  description: "Refunds, newest first, with amount, status, reason and failure reason. Filter by charge, payment intent or created date range. With id, one refund. Reading only: Crossdrive cannot create refunds.",
  input: {
    id: idArg("Refund", "re_1Nispe2eZvKYlo2C").optional(),
    charge: idArg("Charge", "ch_3MmlLrLkdIwHu7ix").optional(),
    paymentIntent: idArg("Payment intent", "pi_3MtwBwLkdIwHu7ix").optional(),
    ...createdArgs,
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) return shapeRefund(await stripeGet(api, `/v1/refunds/${enc(a.id)}`));
    const p = await listPage(api, "/v1/refunds", { charge: a.charge, payment_intent: a.paymentIntent, ...rangeQuery("created", a.createdFrom, a.createdTo) }, a.limit, a.cursor);
    return { refunds: p.items.map(shapeRefund), ...pageFields(p) };
  },
});

export const stripeDisputes = readTool({
  name: "stripe_disputes",
  title: "Disputes",
  description:
    "Disputes (chargebacks), newest first, with amount, status, reason and the evidence due date (evidenceDueBy; past due when pastDue=true). Filter by charge, payment intent, created date range, or needsResponse=true for the ones on this page still waiting for evidence. With id, one dispute. Evidence contents are not returned.",
  input: {
    id: idArg("Dispute", "dp_1MtJUT2eZvKYlo2C").optional(),
    charge: idArg("Charge", "ch_3MmlLrLkdIwHu7ix").optional(),
    paymentIntent: idArg("Payment intent", "pi_3MtwBwLkdIwHu7ix").optional(),
    needsResponse: z.boolean().default(false).describe("Keep only disputes whose status is needs_response or warning_needs_response (filters this page)"),
    ...createdArgs,
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) return shapeDispute(await stripeGet(api, `/v1/disputes/${enc(a.id)}`));
    const p = await listPage(api, "/v1/disputes", { charge: a.charge, payment_intent: a.paymentIntent, ...rangeQuery("created", a.createdFrom, a.createdTo) }, a.limit, a.cursor);
    const items = a.needsResponse ? p.items.filter((d) => d.status === "needs_response" || d.status === "warning_needs_response") : p.items;
    return { disputes: items.map(shapeDispute), ...pageFields(p) };
  },
});

export const stripeProducts = readTool({
  name: "stripe_products",
  title: "Products",
  description: "Products in the catalogue, newest first; filter by active, or search with query (e.g. name~\"pro\"). With id, one product with its prices (up to 100).",
  input: {
    id: idArg("Product", "prod_NWjs8kKbJWmuuc").optional(),
    query: searchArg,
    active: z.boolean().optional(),
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) {
      const prod = await stripeGet(api, `/v1/products/${enc(a.id)}`);
      const prices = await listPage(api, "/v1/prices", { product: a.id }, 100);
      return { ...shapeProduct(prod), prices: prices.items.map(shapePrice), pricesTruncated: prices.hasMore };
    }
    const p = await listOrSearch(api, "/v1/products", a, { active: a.active });
    return { products: p.items.map(shapeProduct), ...pageFields(p) };
  },
});

export const stripePrices = readTool({
  name: "stripe_prices",
  title: "Prices",
  description: "Prices (amount, currency, one-time or recurring interval), newest first; filter by product, active, type or currency, or search with query (e.g. lookup_key:\"pro_monthly\"). With id, one price.",
  input: {
    id: idArg("Price", "price_1MoBy5LkdIwHu7ix").optional(),
    query: searchArg,
    product: idArg("Product", "prod_NWjs8kKbJWmuuc").optional(),
    active: z.boolean().optional(),
    type: z.enum(["one_time", "recurring"]).optional(),
    currency: currencyArg.optional(),
    limit: limitArg,
    cursor: cursorArg,
  },
  pagingHint: PAGING,
  async run({ api }, a) {
    if (a.id) return shapePrice(await stripeGet(api, `/v1/prices/${enc(a.id)}`));
    const p = await listOrSearch(api, "/v1/prices", a, { product: a.product, active: a.active, type: a.type, currency: a.currency });
    return { prices: p.items.map(shapePrice), ...pageFields(p) };
  },
});

/** Pages the revenue summary reads at most per call, 100 objects each. */
export const REVENUE_MAX_PAGES = 25;

interface Bucket {
  count: number;
  gross: number;
  refunded: number;
}

export const stripeRevenueSummary = readTool({
  name: "stripe_revenue_summary",
  title: "Revenue summary (approximate)",
  description:
    "Totals per currency for a created-date range, paged on the server (at most maxPages × 100 objects; truncated=true when there was more). basis=charges (default): charges with status succeeded, gross = amount captured, refunded = amount refunded on those charges, net = gross − refunded; failed, pending and uncaptured charges are counted separately and not summed. basis=invoices: invoices with status paid, gross = amount_paid, refunded = post-payment credit notes, net = gross − refunded. Stripe fees, disputes, taxes and currency conversion are NOT taken into account: an approximation for a quick answer, not accounting. Use stripe_balance_transactions for fees and net settlement.",
  input: {
    from: dateArg.describe("Start (created on or after), YYYY-MM-DD UTC or ISO date-time"),
    to: dateArg.describe("End (created on or before; a date means the whole UTC day)"),
    basis: z.enum(["charges", "invoices"]).default("charges"),
    currency: currencyArg.optional().describe("Only this currency (filtered after reading)"),
    maxPages: z.number().int().min(1).max(REVENUE_MAX_PAGES).default(10).describe(`Pages of 100 to read at most (max ${REVENUE_MAX_PAGES})`),
  },
  async run({ api }, a) {
    const range = rangeQuery("created", a.from, a.to);
    const path = a.basis === "charges" ? "/v1/charges" : "/v1/invoices";
    const filters: Query = a.basis === "invoices" ? { status: "paid", ...range } : range;
    const buckets = new Map<string, Bucket>();
    const skipped = { failed: 0, pending: 0, uncaptured: 0 };
    let cursor: string | undefined;
    let pages = 0;
    let read = 0;
    let more = true;
    while (more && pages < a.maxPages) {
      const p = await listPage(api, path, filters, 100, cursor);
      pages++;
      read += p.items.length;
      for (const o of p.items) {
        const cur = typeof o.currency === "string" ? o.currency : "";
        if (!cur || (a.currency && cur !== a.currency)) continue;
        let gross: number;
        let refunded: number;
        if (a.basis === "charges") {
          if (o.status === "failed") {
            skipped.failed++;
            continue;
          }
          if (o.status !== "succeeded") {
            skipped.pending++;
            continue;
          }
          if (o.captured === false) {
            skipped.uncaptured++;
            continue;
          }
          gross = typeof o.amount_captured === "number" ? o.amount_captured : Number(o.amount ?? 0);
          refunded = Number(o.amount_refunded ?? 0);
        } else {
          gross = Number(o.amount_paid ?? 0);
          refunded = Number(o.post_payment_credit_notes_amount ?? 0);
        }
        const b = buckets.get(cur) ?? { count: 0, gross: 0, refunded: 0 };
        b.count++;
        b.gross += gross;
        b.refunded += refunded;
        buckets.set(cur, b);
      }
      more = p.hasMore;
      cursor = p.next;
    }
    const totals = [...buckets.entries()]
      .sort(([x], [y]) => x.localeCompare(y))
      .map(([cur, b]) => ({ currency: cur, count: b.count, gross: money(b.gross, cur), refunded: money(b.refunded, cur), net: money(b.gross - b.refunded, cur) }));
    return {
      basis: a.basis,
      from: new Date(range["created[gte]"]! * 1000).toISOString(),
      to: new Date(range["created[lte]"]! * 1000).toISOString(),
      totals,
      objectsRead: read,
      pagesRead: pages,
      truncated: more,
      ...(a.basis === "charges" ? { notSummed: skipped } : {}),
      note: `Approximation, not accounting: ${a.basis === "charges" ? "succeeded charges, captured amount minus refunds on them" : "paid invoices, amount paid minus post-payment credit notes"}, by creation date; no fees, disputes, tax or currency conversion.${more ? " truncated=true: more objects exist; narrow the date range or raise maxPages." : ""}`,
    };
  },
});

export const STRIPE_READ_TOOLS = [
  stripeAccount,
  stripeBalance,
  stripeBalanceTransactions,
  stripePayouts,
  stripeCustomers,
  stripeInvoices,
  stripeSubscriptions,
  stripeCharges,
  stripePaymentIntents,
  stripeRefunds,
  stripeDisputes,
  stripeProducts,
  stripePrices,
  stripeRevenueSummary,
];
