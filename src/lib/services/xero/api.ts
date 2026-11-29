/**
 * Xero Accounting API helpers for the xero_* tools: argument schemas, the request helper (tenant header, error
 * mapping, rate-limit words), Xero's JSON date form, money as decimal strings, masking, report flattening.
 * API: https://api.xero.com/api.xro/2.0 (Accounting API), tenants from https://api.xero.com/connections.
 */
import { z } from "zod";
import { ServiceHttpError, type ServiceApi } from "../http";
import type { ServiceCtx } from "../types";

export const XERO_API = "https://api.xero.com";
export const ACCOUNTING = "/api.xro/2.0";
/** Largest page the tools ask for (Xero allows pageSize up to 1000 on the paged endpoints). */
export const MAX_PAGE = 100;
export const MAX_TEXT = 2000;
export const MAX_REPORT_ROWS = 2000;

type Obj = Record<string, unknown>;

// ---- arguments ----------------------------------------------------------------------

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const dateArg = z
  .string()
  .regex(DATE_RE, "use YYYY-MM-DD")
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), "not a real date");
export const uuidArg = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "a Xero id looks like 8-4-4-4-12 hex digits");
export const limitArg = z.number().int().min(1).max(MAX_PAGE).default(50).describe(`Items per page (max ${MAX_PAGE})`);
export const pageArg = z.number().int().min(1).max(1000).default(1).describe("Page number, from 1");
export const modifiedSinceArg = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/, "use YYYY-MM-DD or an ISO date-time")
  .refine((s) => !Number.isNaN(Date.parse(s)), "not a real date")
  .describe("Only records created or changed since this date or date-time (UTC); sent as If-Modified-Since");

/** `Date>=DateTime(2026,01,31)` from a validated YYYY-MM-DD. */
export function whereDate(field: string, op: ">=" | "<=" | "<", d: string): string {
  const [, y, m, day] = DATE_RE.exec(d)!;
  return `${field}${op}DateTime(${y},${m},${day})`;
}
export const whereGuid = (field: string, id: string) => `${field}==Guid("${id.toLowerCase()}")`;
export const whereEnum = (field: string, v: string) => `${field}=="${v}"`;
export const joinWhere = (parts: (string | undefined | false)[]) => parts.filter(Boolean).join(" && ") || undefined;

// ---- values ---------------------------------------------------------------------------

/** Xero's `/Date(1573755038314+0000)/` (or an ISO string) as ISO; `dateOnly` gives YYYY-MM-DD. */
export function xeroDate(v: unknown, dateOnly = false): string | null {
  if (typeof v !== "string" || !v) return null;
  const m = /^\/Date\((-?\d+)([+-]\d{4})?\)\/$/.exec(v);
  let iso: string;
  if (m) iso = new Date(Number(m[1])).toISOString();
  else if (/^\d{4}-\d{2}-\d{2}/.test(v)) iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(v) || v.length === 10 ? new Date(v.length === 10 ? `${v}T00:00:00Z` : v).toISOString() : new Date(`${v}Z`).toISOString();
  else return null;
  return dateOnly ? iso.slice(0, 10) : iso;
}

/** A JSON number (or numeric string) as a decimal string: at least 2 and at most 4 decimals. */
export function money(v: unknown): string | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return null;
  return n.toFixed(4).replace(/(\.\d\d\d*?)0+$/, "$1");
}

/** Last 4 characters only (bank account numbers, tax and registration numbers). */
export function mask(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).replace(/[\s-]/g, "");
  if (!s) return null;
  return s.length <= 4 ? "••••" : `••••${s.slice(-4)}`;
}

export const cap = (v: unknown, max = MAX_TEXT): string | null => (typeof v === "string" && v ? (v.length > max ? `${v.slice(0, max)}…` : v) : null);

// ---- requests -------------------------------------------------------------------------

function detailOf(text: string): string {
  try {
    const j = JSON.parse(text) as Obj;
    const parts: string[] = [];
    for (const k of ["Title", "Detail", "Message", "message", "error", "error_description"]) if (typeof j[k] === "string") parts.push(j[k] as string);
    for (const el of (j.Elements as Obj[] | undefined) ?? []) for (const ve of (el.ValidationErrors as Obj[] | undefined) ?? []) if (typeof ve.Message === "string") parts.push(ve.Message);
    return [...new Set(parts)].join(": ");
  } catch {
    return text.replace(/\s+/g, " ").trim();
  }
}

const stripTokens = (s: string) => s.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[redacted]");

/** Turn a non-2xx Xero answer into a specific, loud error. `need` names the scope the call depends on. */
export async function xeroError(res: Response, what: string, need?: string): Promise<ServiceHttpError> {
  const detail = stripTokens(detailOf(await res.text().catch(() => ""))).slice(0, 300);
  const d = detail ? `: ${detail}` : "";
  const s = res.status;
  let msg: string;
  if (s === 401) msg = `Xero rejected the authorisation (401${d}); reconnect this label on /connect.`;
  else if (s === 403)
    msg = `Xero refused ${what} (403${d}). The authorisation is missing ${need ? `the ${need} scope` : "a permission"} or the organisation's connection was removed; reconnect this label on /connect.`;
  else if (s === 404) msg = `Xero: ${what} not found (404${d}). Check the id.`;
  else if (s === 429) {
    const which = res.headers.get("x-rate-limit-problem");
    const after = res.headers.get("retry-after");
    msg = `Xero rate limit reached (429${which ? `, ${which} limit` : ""})${after ? `; retry after ${after} seconds` : ""}. Limits are per organisation: 60 calls a minute and 5,000 a day.`;
  } else msg = `Xero ${what} failed (${s}${d}).`;
  return new ServiceHttpError(msg, s);
}

/** A refused token refresh (the kit's message) gets the way out appended. */
export function reconnectHint(e: unknown): never {
  if (e instanceof Error && /token refresh failed \((400|401)/.test(e.message)) throw new Error(`${e.message}; the authorisation has expired or was revoked (Xero refresh tokens lapse after 60 days unused): reconnect this label on /connect.`);
  throw e;
}

export interface XeroConnection {
  id: string;
  authEventId?: string;
  tenantId: string;
  tenantType?: string;
  tenantName?: string;
  createdDateUtc?: string;
  updatedDateUtc?: string;
}

export async function listConnections(api: ServiceApi): Promise<XeroConnection[]> {
  const res = await api.fetch(api.url("/connections").toString(), { headers: { Accept: "application/json" } }).catch(reconnectHint);
  if (!res.ok) throw await xeroError(res, "listing connected organisations");
  const list = (await res.json()) as XeroConnection[];
  return Array.isArray(list) ? list.filter((c) => (c.tenantType ?? "ORGANISATION") === "ORGANISATION") : [];
}

/**
 * The tenant this label is bound to. Normally from config (set at connect time). An account without one (an old or
 * hand-made record) falls back to the only organisation the grant reaches, and fails loudly otherwise.
 */
export async function tenantOf(ctx: Pick<ServiceCtx, "api" | "config">): Promise<string> {
  if (ctx.config.tenantId) return ctx.config.tenantId;
  const orgs = await listConnections(ctx.api);
  if (orgs.length === 1) return orgs[0]!.tenantId;
  throw new Error(`This Xero label is not bound to an organisation${orgs.length ? ` and the authorisation reaches several (${orgs.map((o) => o.tenantName ?? o.tenantId).join(", ")})` : ""}; reconnect it on /connect.`);
}

export interface XeroGetOpts {
  query?: Record<string, string | number | boolean | undefined>;
  modifiedSince?: string;
  /** Scope named in a 403 message. */
  need?: string;
  what: string;
}

/** GET an Accounting API path for the label's organisation. */
export async function xget<T = Obj>(ctx: Pick<ServiceCtx, "api" | "config">, path: string, o: XeroGetOpts): Promise<T> {
  const tenant = await tenantOf(ctx);
  const headers: Record<string, string> = { "Xero-tenant-id": tenant, Accept: "application/json" };
  if (o.modifiedSince) headers["If-Modified-Since"] = new Date(o.modifiedSince).toUTCString();
  const res = await ctx.api.fetch(ctx.api.url(`${ACCOUNTING}${path}`, o.query).toString(), { headers }).catch(reconnectHint);
  if (res.status === 304) return {} as T;
  if (!res.ok) throw await xeroError(res, o.what, o.need);
  return (await res.json()) as T;
}

/** Paging fields from Xero's `pagination` object, else from the page being full. */
export function pageInfo(body: Obj, count: number, limit: number, page: number) {
  const p = body.pagination as { pageCount?: number; itemCount?: number } | undefined;
  const more = typeof p?.pageCount === "number" ? page < p.pageCount : count >= limit;
  return { page, ...(typeof p?.itemCount === "number" ? { total: p.itemCount } : {}), hasMore: more, ...(more ? { nextPage: page + 1 } : {}) };
}

// ---- shapes ---------------------------------------------------------------------------

const ref = (o: unknown, id: string, name: string) => (o && typeof o === "object" ? { id: ((o as Obj)[id] as string) ?? null, name: ((o as Obj)[name] as string) ?? null } : null);
export const contactRef = (c: unknown) => ref(c, "ContactID", "Name");

export function shapeOrganisation(o: Obj) {
  const addr = ((o.Addresses as Obj[] | undefined) ?? [])[0];
  return {
    id: o.OrganisationID,
    name: o.Name,
    legalName: o.LegalName ?? null,
    shortCode: o.ShortCode ?? null,
    type: o.OrganisationType ?? null,
    entityType: o.OrganisationEntityType ?? null,
    countryCode: o.CountryCode ?? null,
    baseCurrency: o.BaseCurrency ?? null,
    timezone: o.Timezone ?? null,
    financialYearEnd: o.FinancialYearEndDay && o.FinancialYearEndMonth ? `${String(o.FinancialYearEndMonth).padStart(2, "0")}-${String(o.FinancialYearEndDay).padStart(2, "0")}` : null,
    salesTaxBasis: o.SalesTaxBasis ?? null,
    salesTaxPeriod: o.SalesTaxPeriod ?? null,
    periodLockDate: xeroDate(o.PeriodLockDate, true),
    taxNumber: mask(o.TaxNumber),
    registrationNumber: mask(o.RegistrationNumber),
    isDemoCompany: o.IsDemoCompany ?? false,
    edition: o.Edition ?? null,
    city: addr ? (addr.City ?? null) : null,
    createdAt: xeroDate(o.CreatedDateUTC),
  };
}

export function shapeAccount(a: Obj) {
  return {
    id: a.AccountID,
    code: a.Code ?? null,
    name: a.Name,
    type: a.Type,
    class: a.Class ?? null,
    status: a.Status ?? null,
    taxType: a.TaxType ?? null,
    currency: a.CurrencyCode ?? null,
    bankAccountNumber: mask(a.BankAccountNumber),
    bankAccountType: a.BankAccountType ?? null,
    description: cap(a.Description, 500),
    updatedAt: xeroDate(a.UpdatedDateUTC),
  };
}

export function shapeContact(c: Obj) {
  const bal = (c.Balances as Obj | undefined) ?? {};
  const b = (k: string) => {
    const x = bal[k] as Obj | undefined;
    return x ? { outstanding: money(x.Outstanding), overdue: money(x.Overdue) } : null;
  };
  return {
    id: c.ContactID,
    name: c.Name,
    number: c.ContactNumber ?? null,
    accountNumber: c.AccountNumber ?? null,
    status: c.ContactStatus ?? null,
    email: c.EmailAddress ?? null,
    firstName: c.FirstName ?? null,
    lastName: c.LastName ?? null,
    isCustomer: c.IsCustomer ?? false,
    isSupplier: c.IsSupplier ?? false,
    currency: c.DefaultCurrency ?? null,
    taxNumber: mask(c.TaxNumber),
    companyNumber: mask(c.CompanyNumber),
    bankAccount: mask(c.BankAccountDetails),
    receivable: b("AccountsReceivable"),
    payable: b("AccountsPayable"),
    updatedAt: xeroDate(c.UpdatedDateUTC),
  };
}

export function shapeInvoice(i: Obj) {
  return {
    id: i.InvoiceID,
    number: i.InvoiceNumber ?? null,
    type: i.Type,
    status: i.Status,
    contact: contactRef(i.Contact),
    date: xeroDate(i.DateString ?? i.Date, true),
    dueDate: xeroDate(i.DueDateString ?? i.DueDate, true),
    reference: cap(i.Reference, 500),
    currency: i.CurrencyCode ?? null,
    subTotal: money(i.SubTotal),
    totalTax: money(i.TotalTax),
    total: money(i.Total),
    amountDue: money(i.AmountDue),
    amountPaid: money(i.AmountPaid),
    amountCredited: money(i.AmountCredited),
    fullyPaidOn: xeroDate(i.FullyPaidOnDate, true),
    lineAmountTypes: i.LineAmountTypes ?? null,
    updatedAt: xeroDate(i.UpdatedDateUTC),
  };
}

export function shapeLine(l: Obj) {
  return {
    description: cap(l.Description),
    itemCode: l.ItemCode ?? null,
    quantity: money(l.Quantity),
    unitAmount: money(l.UnitAmount),
    discountRate: money(l.DiscountRate),
    accountCode: l.AccountCode ?? null,
    taxType: l.TaxType ?? null,
    taxAmount: money(l.TaxAmount),
    lineAmount: money(l.LineAmount),
    tracking: ((l.Tracking as Obj[] | undefined) ?? []).map((t) => ({ category: t.Name ?? null, option: t.Option ?? null })),
  };
}

export function shapePayment(p: Obj) {
  const inv = p.Invoice as Obj | undefined;
  const cn = p.CreditNote as Obj | undefined;
  const acct = p.Account as Obj | undefined;
  return {
    id: p.PaymentID,
    date: xeroDate(p.Date, true),
    status: p.Status ?? null,
    type: p.PaymentType ?? null,
    amount: money(p.Amount),
    currency: (inv?.CurrencyCode as string | undefined) ?? (cn?.CurrencyCode as string | undefined) ?? null,
    currencyRate: money(p.CurrencyRate),
    reference: cap(p.Reference, 500),
    isReconciled: p.IsReconciled ?? null,
    invoice: inv ? { id: inv.InvoiceID ?? null, number: inv.InvoiceNumber ?? null, type: inv.Type ?? null, contact: contactRef(inv.Contact) } : null,
    creditNote: cn ? { id: cn.CreditNoteID ?? null, number: cn.CreditNoteNumber ?? null } : null,
    account: acct ? { id: acct.AccountID ?? null, code: acct.Code ?? null, name: acct.Name ?? null } : null,
    updatedAt: xeroDate(p.UpdatedDateUTC),
  };
}

export function shapeBankTransaction(t: Obj) {
  const ba = t.BankAccount as Obj | undefined;
  return {
    id: t.BankTransactionID,
    type: t.Type,
    status: t.Status ?? null,
    date: xeroDate(t.DateString ?? t.Date, true),
    contact: contactRef(t.Contact),
    bankAccount: ba ? { id: ba.AccountID ?? null, code: ba.Code ?? null, name: ba.Name ?? null } : null,
    reference: cap(t.Reference, 500),
    currency: t.CurrencyCode ?? null,
    subTotal: money(t.SubTotal),
    totalTax: money(t.TotalTax),
    total: money(t.Total),
    isReconciled: t.IsReconciled ?? null,
    updatedAt: xeroDate(t.UpdatedDateUTC),
  };
}

export function shapeCreditNote(c: Obj) {
  return {
    id: c.CreditNoteID,
    number: c.CreditNoteNumber ?? null,
    type: c.Type,
    status: c.Status,
    contact: contactRef(c.Contact),
    date: xeroDate(c.DateString ?? c.Date, true),
    reference: cap(c.Reference, 500),
    currency: c.CurrencyCode ?? null,
    subTotal: money(c.SubTotal),
    totalTax: money(c.TotalTax),
    total: money(c.Total),
    remainingCredit: money(c.RemainingCredit),
    updatedAt: xeroDate(c.UpdatedDateUTC),
  };
}

// ---- reports --------------------------------------------------------------------------

export interface FlatRow {
  section: string | null;
  label: string;
  values: string[];
  kind: "row" | "total";
  accountId?: string;
}

/** Xero's nested Header/Section/Row/SummaryRow tree as one header line plus flat rows. */
export function flattenReport(report: Obj) {
  const columns: string[] = [];
  const rows: FlatRow[] = [];
  let truncated = false;
  const cellValues = (r: Obj) => ((r.Cells as Obj[] | undefined) ?? []).map((c) => (typeof c.Value === "string" ? c.Value : c.Value == null ? "" : String(c.Value)));
  const walk = (list: Obj[], section: string | null) => {
    for (const r of list) {
      if (rows.length >= MAX_REPORT_ROWS) {
        truncated = true;
        return;
      }
      const type = r.RowType;
      if (type === "Header") {
        if (!columns.length) columns.push(...cellValues(r));
      } else if (type === "Section") {
        const title = typeof r.Title === "string" && r.Title ? r.Title : section;
        walk((r.Rows as Obj[] | undefined) ?? [], title);
      } else if (type === "Row" || type === "SummaryRow") {
        const [label = "", ...values] = cellValues(r);
        const first = ((r.Cells as Obj[] | undefined) ?? [])[0];
        const acct = ((first?.Attributes as Obj[] | undefined) ?? []).find((a) => a.Id === "account")?.Value;
        rows.push({ section, label, values, kind: type === "SummaryRow" ? "total" : "row", ...(typeof acct === "string" ? { accountId: acct } : {}) });
      }
    }
  };
  walk((report.Rows as Obj[] | undefined) ?? [], null);
  return {
    name: report.ReportName ?? null,
    titles: report.ReportTitles ?? [],
    date: report.ReportDate ?? null,
    updatedAt: xeroDate(report.UpdatedDateUTC),
    columns,
    rows,
    ...(truncated ? { truncated: true } : {}),
  };
}

// ---- computed aged summary -------------------------------------------------------------

const BUCKETS = ["current", "days1to30", "days31to60", "days61to90", "over90"] as const;
type Bucket = (typeof BUCKETS)[number];
/** Money in ten-thousandths, so sums stay exact. */
const units = (v: unknown) => Math.round((typeof v === "number" ? v : Number(v)) * 10_000) || 0;
const fromUnits = (u: number) => money(u / 10_000)!;

export function bucketOf(due: string | null, asAt: string): Bucket {
  if (!due) return "current";
  const days = Math.floor((Date.parse(`${asAt}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000);
  if (days <= 0) return "current";
  if (days <= 30) return "days1to30";
  if (days <= 60) return "days31to60";
  if (days <= 90) return "days61to90";
  return "over90";
}

/** Group outstanding invoices or bills by contact and currency into ageing buckets by due date. */
export function agedSummary(invoices: Obj[], asAt: string) {
  const key = (i: Obj) => `${(i.Contact as Obj | undefined)?.ContactID ?? "?"}|${i.CurrencyCode ?? ""}`;
  const groups = new Map<string, { contact: ReturnType<typeof contactRef>; currency: string | null; sums: Record<Bucket, number>; invoices: number }>();
  const totals = new Map<string, Record<Bucket, number>>();
  for (const i of invoices) {
    const due = units(i.AmountDue);
    if (due === 0) continue;
    const date = xeroDate(i.DateString ?? i.Date, true);
    if (date && date > asAt) continue;
    const b = bucketOf(xeroDate(i.DueDateString ?? i.DueDate, true), asAt);
    const k = key(i);
    const g = groups.get(k) ?? { contact: contactRef(i.Contact), currency: (i.CurrencyCode as string) ?? null, sums: Object.fromEntries(BUCKETS.map((x) => [x, 0])) as Record<Bucket, number>, invoices: 0 };
    g.sums[b] += due;
    g.invoices++;
    groups.set(k, g);
    const cur = (i.CurrencyCode as string) ?? "";
    const t = totals.get(cur) ?? (Object.fromEntries(BUCKETS.map((x) => [x, 0])) as Record<Bucket, number>);
    t[b] += due;
    totals.set(cur, t);
  }
  const fmt = (s: Record<Bucket, number>) => ({ ...Object.fromEntries(BUCKETS.map((b) => [b, fromUnits(s[b])])), total: fromUnits(BUCKETS.reduce((n, b) => n + s[b], 0)) });
  const contacts = [...groups.values()].map((g) => ({ contact: g.contact, currency: g.currency, invoices: g.invoices, ...fmt(g.sums) })).sort((a, b) => Number(b.total) - Number(a.total));
  return { contacts, totals: [...totals.entries()].map(([currency, s]) => ({ currency: currency || null, ...fmt(s) })) };
}

/** Decode a JWT's payload without verifying it (only to read Xero's authentication_event_id claim). */
export function jwtClaims(token: string): Obj {
  const part = token.split(".")[1];
  if (!part) return {};
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Obj;
  } catch {
    return {};
  }
}

/**
 * Pick the organisation a fresh consent should bind: the kit cannot pass a form field through the OAuth round trip,
 * so the connections made in this consent (same authEventId as the access token) win, most recent first; with no
 * match, the only organisation; otherwise a loud failure naming them.
 */
export function pickTenant(conns: XeroConnection[], authEventId: string | undefined): XeroConnection {
  const orgs = conns.filter((c) => (c.tenantType ?? "ORGANISATION") === "ORGANISATION");
  const t = (c: XeroConnection) => Date.parse(c.updatedDateUtc ?? c.createdDateUtc ?? "") || 0;
  const mine = authEventId ? orgs.filter((c) => c.authEventId === authEventId).sort((a, b) => t(b) - t(a)) : [];
  if (mine.length) return mine[0]!;
  if (orgs.length === 1) return orgs[0]!;
  if (!orgs.length) throw new Error("no organisation was connected; in Xero's consent screen pick one organisation and allow access");
  throw new Error(`could not tell which organisation this consent was for (${orgs.map((o) => o.tenantName ?? o.tenantId).join(", ")}); connect again and pick exactly one organisation`);
}
