/**
 * Stripe REST helpers for the stripe_* tools: argument schemas, GET with Stripe's error format, cursor and search
 * pagination, money and time formatting, and result shaping. Docs: https://docs.stripe.com/api (API version
 * 2026-11-18.endive, pinned with the Stripe-Version header). Every helper here only reads.
 *
 * Shaping never returns full card or bank account numbers, client secrets, the confirmation secret of an invoice,
 * dispute evidence or Connect/identity details: payment methods are reduced to type, brand and last4.
 */
import { z } from "zod";
import { ServiceHttpError, type ServiceApi } from "../http";

export const API_VERSION = "2026-11-18.endive";
export const STRIPE_API = "https://api.stripe.com";

/** Restricted keys only: rk_live_… (live mode) or rk_test_… (sandbox / test mode). */
export const RESTRICTED_KEY_RE = /^rk_(live|test)_[A-Za-z0-9]{16,247}$/;
const ANY_KEY_RE = /\b(?:rk|sk|pk|mk|ek)_(?:org_)?(?:live|test)?_?[A-Za-z0-9*]{4,}/g;

/** Why a pasted key is refused (by prefix), or undefined when it is a restricted key. Never echoes the key. */
export function keyProblem(key: string): string | undefined {
  const k = key.trim();
  if (RESTRICTED_KEY_RE.test(k)) return undefined;
  const why = "Crossdrive only accepts a restricted key (rk_live_… or rk_test_…) whose permissions are all Read or None; create one in the Stripe Dashboard under Developers, API keys, Create restricted key.";
  if (/^sk_org_/.test(k)) return `This is an organization API key (sk_org_…), which works across all your accounts with full access. ${why}`;
  if (/^sk_/.test(k)) return `This is a secret key (sk_…) with full access to the account, including moving money. ${why}`;
  if (/^pk_/.test(k)) return `This is a publishable key (pk_…), which cannot read account data. ${why}`;
  if (/^whsec_/.test(k)) return `This is a webhook signing secret, not an API key. ${why}`;
  return `This does not look like a Stripe restricted key. ${why}`;
}

export const keyMode = (key: string): "live" | "test" => (key.startsWith("rk_live_") ? "live" : "test");

// --- arguments --------------------------------------------------------------------------------------------------

export const idArg = (what: string, example: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{3,255}$/, `${what} id must be letters, digits, _ or -, e.g. ${example}`)
    .describe(`${what} id, e.g. ${example}`);
export const limitArg = z.number().int().min(1).max(100).default(20).describe("Items per page (max 100)");
export const cursorArg = z
  .string()
  .min(1)
  .max(2000)
  .regex(/^[A-Za-z0-9_\-+/=.:]+$/, "not a cursor returned by this tool")
  .optional()
  .describe("The next value from the previous page");
export const searchArg = z
  .string()
  .min(1)
  .max(1000)
  .optional()
  .describe("Stripe search query, e.g. email~\"amy\" or metadata[\"order\"]:\"6735\" (https://docs.stripe.com/search). Search results can lag about a minute behind; not available to accounts in India.");
const DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;
export const dateArg = z.string().regex(DATE_RE, "use YYYY-MM-DD or an ISO 8601 date-time").describe("YYYY-MM-DD (UTC) or ISO 8601 date-time");
export const currencyArg = z
  .string()
  .regex(/^[A-Za-z]{3}$/, "three-letter ISO currency code")
  .transform((c) => c.toLowerCase())
  .describe("Three-letter currency code, e.g. usd");

/** Unix seconds for a date argument. A date-only `to` means the end of that UTC day. */
export function toUnix(s: string, end = false): number {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const t = Date.parse(dateOnly ? `${s}T00:00:00Z` : /[zZ]|[+-]\d{2}:\d{2}$/.test(s) ? s : `${s}Z`);
  if (Number.isNaN(t)) throw new Error(`"${s}" is not a valid date`);
  const sec = Math.floor(t / 1000);
  return dateOnly && end ? sec + 86_399 : sec;
}

/** `field[gte]` / `field[lte]` query parameters for a date range; refuses a reversed range. */
export function rangeQuery(field: string, from?: string, to?: string): Record<string, number> {
  const q: Record<string, number> = {};
  if (from) q[`${field}[gte]`] = toUnix(from);
  if (to) q[`${field}[lte]`] = toUnix(to, true);
  const lo = q[`${field}[gte]`];
  const hi = q[`${field}[lte]`];
  if (lo !== undefined && hi !== undefined && lo > hi) throw new Error(`from (${from}) is after to (${to})`);
  return q;
}

export const iso = (t: unknown): string | null => (typeof t === "number" && t > 0 ? new Date(t * 1000).toISOString() : null);

// --- money ------------------------------------------------------------------------------------------------------

/**
 * Stripe's zero-decimal currencies (https://docs.stripe.com/currencies#zero-decimal). ISK and UGX are left out on
 * purpose: Stripe's special-cases table says both are represented as two-decimal amounts in the API (500 = 5 ISK).
 */
const ZERO_DECIMAL = new Set(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "vnd", "vuv", "xaf", "xof", "xpf"]);
/** Three-decimal currencies (amounts in thousandths). */
const THREE_DECIMAL = new Set(["bhd", "jod", "kwd", "omr", "tnd"]);

export function currencyDecimals(currency: string): number {
  const c = currency.toLowerCase();
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
}

/** A minor-unit integer as a plain decimal string ("1234.56", "-0.05", "500"). */
export function minorToDecimal(amount: number, currency: string): string {
  if (!Number.isSafeInteger(amount)) return String(amount);
  const d = currencyDecimals(currency);
  const neg = amount < 0;
  const digits = String(Math.abs(amount)).padStart(d + 1, "0");
  const whole = d ? digits.slice(0, -d) : digits;
  return `${neg ? "-" : ""}${whole}${d ? `.${digits.slice(-d)}` : ""}`;
}

export interface Money {
  /** As Stripe sends it: an integer in the currency's smallest unit. */
  amount: number;
  currency: string;
  /** The same amount in major units, as a string. */
  decimal: string;
  /** For people: "1,234.56 USD". */
  formatted: string;
}

export function money(amount: unknown, currency: unknown): Money | null {
  if (typeof amount !== "number" || typeof currency !== "string" || !currency) return null;
  const decimal = minorToDecimal(amount, currency);
  const [w, f] = decimal.split(".");
  const grouped = w!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return { amount, currency, decimal, formatted: `${grouped}${f !== undefined ? `.${f}` : ""} ${currency.toUpperCase()}` };
}

// --- requests ---------------------------------------------------------------------------------------------------

export type Obj = Record<string, unknown>;
export type Query = Record<string, string | number | boolean | undefined | readonly string[]>;

const scrub = (s: string) => s.replace(ANY_KEY_RE, "[key]");

function stripeError(res: Response, text: string, path: string): ServiceHttpError {
  let msg = "";
  let code = "";
  let param = "";
  try {
    const e = ((JSON.parse(text) as { error?: Obj }).error ?? {}) as Obj;
    msg = typeof e.message === "string" ? e.message : "";
    code = typeof e.code === "string" ? e.code : typeof e.type === "string" ? e.type : "";
    param = typeof e.param === "string" ? e.param : "";
  } catch {
    msg = text.replace(/\s+/g, " ").trim().slice(0, 200);
  }
  msg = scrub(msg).slice(0, 400);
  const s = res.status;
  const tail = msg ? `: ${msg}` : "";
  let out: string;
  if (s === 401) out = `Stripe: token rejected (401)${tail}. Replace it on /connect with a new restricted key.`;
  else if (s === 403) {
    const perm = /'(rak_[a-z0-9_]+)'/.exec(msg)?.[1];
    out = `Stripe: the restricted key is missing a permission (403)${perm ? `: it needs ${perm}` : ""}${tail}. In the Stripe Dashboard open Developers, API keys, edit this restricted key and set that resource to Read.`;
  } else if (s === 404) out = `Stripe: not found (404) at ${path}${tail}`;
  else if (s === 429) {
    const ra = res.headers.get("retry-after");
    out = `Stripe: rate limited (429)${ra ? `; try again in ${ra} s` : "; try again shortly"}${tail}`;
  } else if (s === 400) out = `Stripe rejected the request (400${code ? ` ${code}` : ""}${param ? `, parameter ${param}` : ""})${tail}`;
  else out = `Stripe GET ${path} failed (${s})${tail}`;
  return new ServiceHttpError(out, s);
}

/** GET with repeated `key[]` parameters for arrays; throws Stripe's own message (keys scrubbed) on a non-2xx. */
export async function stripeGet<T = Obj>(api: ServiceApi, path: string, query: Query = {}): Promise<T> {
  const u = api.url(path);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) u.searchParams.append(`${k}[]`, x);
    else u.searchParams.set(k, String(v));
  }
  const res = await api.fetch(u.toString());
  const text = await res.text();
  if (!res.ok) throw stripeError(res, text, path);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ServiceHttpError(`Stripe GET ${path}: the response was not JSON`, res.status);
  }
}

export interface Page {
  items: Obj[];
  hasMore: boolean;
  next?: string;
}

/** One page of a list endpoint (cursor = starting_after, the last id of the previous page). */
export async function listPage(api: ServiceApi, path: string, query: Query, limit: number, cursor?: string): Promise<Page> {
  const r = await stripeGet<{ data?: Obj[]; has_more?: boolean }>(api, path, { ...query, limit, starting_after: cursor });
  const items = r.data ?? [];
  const last = items.at(-1)?.id;
  const hasMore = r.has_more === true && typeof last === "string";
  return { items, hasMore, ...(hasMore ? { next: last as string } : {}) };
}

/** One page of a Search API endpoint (cursor = next_page). */
export async function searchPage(api: ServiceApi, path: string, query: string, limit: number, cursor?: string): Promise<Page> {
  const r = await stripeGet<{ data?: Obj[]; has_more?: boolean; next_page?: string | null }>(api, `${path}/search`, { query, limit, page: cursor });
  const hasMore = r.has_more === true && typeof r.next_page === "string";
  return { items: r.data ?? [], hasMore, ...(hasMore ? { next: r.next_page as string } : {}) };
}

export const pageFields = (p: Page) => ({ hasMore: p.hasMore, ...(p.next ? { next: p.next } : {}) });

export const enc = encodeURIComponent;

// --- shaping ----------------------------------------------------------------------------------------------------

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
/** The id of an expandable field, whether it came back as an id or as an object. */
export const idOf = (v: unknown): string | null => (typeof v === "string" ? v : v && typeof v === "object" ? str((v as Obj).id) : null);
const cap = (v: unknown, n = 500): string | null => (typeof v === "string" && v ? (v.length > n ? `${v.slice(0, n)}…` : v) : null);

/** Type, brand and last4 of a payment method (or a charge's payment_method_details); nothing else. */
export function shapePaymentMethod(pm: unknown): { type: string; brand?: string; last4?: string; wallet?: string } | null {
  if (!pm || typeof pm !== "object") return null;
  const o = pm as Obj;
  const type = str(o.type);
  if (!type) return null;
  const d = (o[type] ?? {}) as Obj;
  const brand = str(d.display_brand) ?? str(d.brand) ?? str(d.bank_name) ?? undefined;
  const last4 = typeof d.last4 === "string" && /^\d{4}$/.test(d.last4) ? d.last4 : undefined;
  const wallet = d.wallet && typeof d.wallet === "object" ? (str((d.wallet as Obj).type) ?? undefined) : undefined;
  return { type, ...(brand ? { brand } : {}), ...(last4 ? { last4 } : {}), ...(wallet ? { wallet } : {}) };
}

export function shapeAccount(a: Obj, mode: "live" | "test" | null) {
  const bp = (a.business_profile ?? {}) as Obj;
  const settings = (a.settings ?? {}) as Obj;
  const dash = (settings.dashboard ?? {}) as Obj;
  const payouts = ((settings.payouts ?? {}) as Obj).schedule as Obj | undefined;
  const req = (a.requirements ?? {}) as Obj;
  return {
    id: a.id,
    businessName: str(bp.name) ?? str(dash.display_name),
    displayName: str(dash.display_name),
    country: a.country ?? null,
    defaultCurrency: a.default_currency ?? null,
    email: a.email ?? null,
    mode,
    chargesEnabled: a.charges_enabled ?? null,
    payoutsEnabled: a.payouts_enabled ?? null,
    payoutSchedule: payouts ? { interval: payouts.interval ?? null, delayDays: payouts.delay_days ?? null } : null,
    timezone: str(dash.timezone),
    requirementsDue: Array.isArray(req.currently_due) ? req.currently_due.length : 0,
    disabledReason: req.disabled_reason ?? null,
    website: str(bp.url),
  };
}

export const shapeBalanceAmounts = (list: unknown) =>
  Array.isArray(list) ? list.map((b: Obj) => ({ ...money(b.amount, b.currency), sourceTypes: b.source_types ?? null })) : [];

export function shapeBalanceTransaction(t: Obj) {
  return {
    id: t.id,
    type: t.type,
    reportingCategory: t.reporting_category ?? null,
    status: t.status,
    amount: money(t.amount, t.currency),
    fee: money(t.fee, t.currency),
    net: money(t.net, t.currency),
    exchangeRate: t.exchange_rate ?? null,
    description: cap(t.description),
    source: idOf(t.source),
    created: iso(t.created),
    availableOn: iso(t.available_on),
  };
}

export function shapePayout(p: Obj) {
  return {
    id: p.id,
    amount: money(p.amount, p.currency),
    status: p.status,
    type: p.type ?? null,
    method: p.method ?? null,
    automatic: p.automatic ?? null,
    arrivalDate: iso(p.arrival_date),
    created: iso(p.created),
    description: cap(p.description),
    statementDescriptor: p.statement_descriptor ?? null,
    failureCode: p.failure_code ?? null,
    failureMessage: cap(p.failure_message),
    reconciliationStatus: p.reconciliation_status ?? null,
  };
}

export function shapeCustomer(c: Obj) {
  return {
    id: c.id,
    name: c.name ?? null,
    email: c.email ?? null,
    phone: c.phone ?? null,
    description: cap(c.description),
    currency: c.currency ?? null,
    balance: money(c.balance, c.currency),
    delinquent: c.delinquent ?? null,
    created: iso(c.created),
    metadata: c.metadata ?? {},
  };
}

export function shapeInvoice(i: Obj) {
  const st = (i.status_transitions ?? {}) as Obj;
  return {
    id: i.id,
    number: i.number ?? null,
    status: i.status,
    customer: idOf(i.customer),
    customerName: i.customer_name ?? null,
    customerEmail: i.customer_email ?? null,
    total: money(i.total, i.currency),
    amountDue: money(i.amount_due, i.currency),
    amountPaid: money(i.amount_paid, i.currency),
    amountRemaining: money(i.amount_remaining, i.currency),
    collectionMethod: i.collection_method ?? null,
    billingReason: i.billing_reason ?? null,
    subscription: idOf(i.subscription) ?? idOf(((i.parent as Obj | null)?.subscription_details as Obj | undefined)?.subscription),
    created: iso(i.created),
    dueDate: iso(i.due_date),
    paidAt: iso(st.paid_at),
    finalizedAt: iso(st.finalized_at),
    periodStart: iso(i.period_start),
    periodEnd: iso(i.period_end),
    hostedInvoiceUrl: i.hosted_invoice_url ?? null,
    invoicePdf: i.invoice_pdf ?? null,
  };
}

export function shapeInvoiceLine(l: Obj) {
  const price = (((l.pricing ?? {}) as Obj).price_details ?? {}) as Obj;
  const period = (l.period ?? {}) as Obj;
  return {
    id: l.id,
    description: cap(l.description),
    amount: money(l.amount, l.currency),
    quantity: l.quantity ?? null,
    price: idOf(price.price),
    product: idOf(price.product),
    periodStart: iso(period.start),
    periodEnd: iso(period.end),
  };
}

export function shapeSubscription(s: Obj) {
  const items = Array.isArray((s.items as Obj | undefined)?.data) ? ((s.items as Obj).data as Obj[]) : [];
  return {
    id: s.id,
    status: s.status,
    customer: idOf(s.customer),
    currency: s.currency ?? null,
    items: items.map((it) => {
      const p = (it.price ?? {}) as Obj;
      const r = (p.recurring ?? {}) as Obj;
      return {
        id: it.id,
        price: p.id ?? null,
        product: idOf(p.product),
        nickname: p.nickname ?? null,
        unitAmount: money(p.unit_amount, p.currency),
        interval: r.interval ? `${r.interval_count && r.interval_count !== 1 ? `${String(r.interval_count)} ` : ""}${String(r.interval)}` : null,
        quantity: it.quantity ?? null,
        currentPeriodStart: iso(it.current_period_start),
        currentPeriodEnd: iso(it.current_period_end),
      };
    }),
    collectionMethod: s.collection_method ?? null,
    cancelAtPeriodEnd: s.cancel_at_period_end ?? null,
    cancelAt: iso(s.cancel_at),
    canceledAt: iso(s.canceled_at),
    endedAt: iso(s.ended_at),
    trialEnd: iso(s.trial_end),
    startDate: iso(s.start_date),
    created: iso(s.created),
    latestInvoice: idOf(s.latest_invoice),
    pausedCollection: s.pause_collection ? ((s.pause_collection as Obj).behavior ?? true) : null,
    description: cap(s.description),
  };
}

export function shapeCharge(c: Obj) {
  const o = (c.outcome ?? {}) as Obj;
  return {
    id: c.id,
    amount: money(c.amount, c.currency),
    amountCaptured: money(c.amount_captured, c.currency),
    amountRefunded: money(c.amount_refunded, c.currency),
    status: c.status,
    paid: c.paid ?? null,
    captured: c.captured ?? null,
    refunded: c.refunded ?? null,
    disputed: c.disputed ?? null,
    customer: idOf(c.customer),
    paymentIntent: idOf(c.payment_intent),
    description: cap(c.description),
    paymentMethod: shapePaymentMethod(c.payment_method_details),
    failureCode: c.failure_code ?? null,
    failureMessage: cap(c.failure_message),
    outcome: c.outcome ? { type: o.type ?? null, reason: o.reason ?? null, sellerMessage: cap(o.seller_message), networkStatus: o.network_status ?? null } : null,
    receiptEmail: c.receipt_email ?? null,
    created: iso(c.created),
  };
}

export function shapePaymentIntent(p: Obj) {
  const e = p.last_payment_error as Obj | null | undefined;
  return {
    id: p.id,
    amount: money(p.amount, p.currency),
    amountReceived: money(p.amount_received, p.currency),
    status: p.status,
    customer: idOf(p.customer),
    description: cap(p.description),
    latestCharge: idOf(p.latest_charge),
    paymentMethodTypes: p.payment_method_types ?? [],
    captureMethod: p.capture_method ?? null,
    lastPaymentError: e ? { type: e.type ?? null, code: e.code ?? null, declineCode: e.decline_code ?? null, message: cap(e.message) } : null,
    cancellationReason: p.cancellation_reason ?? null,
    canceledAt: iso(p.canceled_at),
    created: iso(p.created),
  };
}

export function shapeRefund(r: Obj) {
  return {
    id: r.id,
    amount: money(r.amount, r.currency),
    status: r.status,
    reason: r.reason ?? null,
    failureReason: r.failure_reason ?? null,
    pendingReason: r.pending_reason ?? null,
    charge: idOf(r.charge),
    paymentIntent: idOf(r.payment_intent),
    description: cap(r.description),
    created: iso(r.created),
  };
}

export function shapeDispute(d: Obj) {
  const ev = (d.evidence_details ?? {}) as Obj;
  return {
    id: d.id,
    amount: money(d.amount, d.currency),
    status: d.status,
    reason: d.reason ?? null,
    charge: idOf(d.charge),
    paymentIntent: idOf(d.payment_intent),
    evidenceDueBy: iso(ev.due_by),
    pastDue: ev.past_due ?? null,
    hasEvidence: ev.has_evidence ?? null,
    submissionCount: ev.submission_count ?? null,
    isChargeRefundable: d.is_charge_refundable ?? null,
    created: iso(d.created),
  };
}

export function shapeProduct(p: Obj) {
  return {
    id: p.id,
    name: p.name ?? null,
    active: p.active ?? null,
    type: p.type ?? null,
    description: cap(p.description),
    defaultPrice: idOf(p.default_price),
    unitLabel: p.unit_label ?? null,
    url: p.url ?? null,
    created: iso(p.created),
    updated: iso(p.updated),
    metadata: p.metadata ?? {},
  };
}

export function shapePrice(p: Obj) {
  const r = p.recurring as Obj | null | undefined;
  return {
    id: p.id,
    product: idOf(p.product),
    active: p.active ?? null,
    nickname: p.nickname ?? null,
    lookupKey: p.lookup_key ?? null,
    type: p.type ?? null,
    unitAmount: money(p.unit_amount, p.currency),
    unitAmountDecimal: p.unit_amount === null || p.unit_amount === undefined ? (p.unit_amount_decimal ?? null) : undefined,
    billingScheme: p.billing_scheme ?? null,
    recurring: r ? { interval: r.interval ?? null, intervalCount: r.interval_count ?? null, usageType: r.usage_type ?? null } : null,
    taxBehavior: p.tax_behavior ?? null,
    created: iso(p.created),
  };
}
