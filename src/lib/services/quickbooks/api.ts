/**
 * QuickBooks Online Accounting API helpers for the quickbooks_* tools: the request helper (company path, minorversion,
 * error mapping), the query builder (whitelisted entities and fields, escaped literals: assistant text never becomes
 * query syntax), money, masking, report flattening.
 * API: https://quickbooks.api.intuit.com/v3/company/<realmId>/... (sandbox: sandbox-quickbooks.api.intuit.com).
 */
import { z } from "zod";
import { ServiceHttpError, type ServiceApi } from "../http";
import type { ServiceCtx } from "../types";

export const QB_PRODUCTION = "https://quickbooks.api.intuit.com";
export const QB_SANDBOX = "https://sandbox-quickbooks.api.intuit.com";
/** Pinned: minor versions 1-74 were retired on 1 August 2025; 75 is the base and current version. */
export const MINOR_VERSION = "75";
export const MAX_PAGE = 100;
export const MAX_TEXT = 2000;
export const MAX_REPORT_ROWS = 2000;
/** Path segment used when an account record has no realm id (never the case after a connect). */
export const UNBOUND_REALM = "unbound";

type Obj = Record<string, unknown>;

export const baseFor = (config: Record<string, string>) => (config.environment === "sandbox" ? QB_SANDBOX : QB_PRODUCTION);

// ---- arguments ----------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const dateArg = z
  .string()
  .regex(DATE_RE, "use YYYY-MM-DD")
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), "not a real date");
export const idArg = z.string().regex(/^\d{1,20}$/, "a QuickBooks id is a number, e.g. 42");
export const limitArg = z.number().int().min(1).max(MAX_PAGE).default(50).describe(`Items per page (max ${MAX_PAGE})`);
export const startArg = z.number().int().min(1).max(1_000_000).default(1).describe("Position of the first item, from 1 (use nextStart)");
export const searchArg = z
  .string()
  .min(1)
  .max(100)
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "no control characters");

// ---- query language -----------------------------------------------------------------

/** Entities the tools may query, and the fields each may filter or order on. Nothing else reaches the query text. */
export const QUERY_FIELDS = {
  CompanyInfo: [],
  Account: ["Active", "AccountType", "Classification", "Name"],
  Customer: ["Active", "DisplayName"],
  Vendor: ["Active", "DisplayName"],
  Invoice: ["TxnDate", "DueDate", "CustomerRef", "Balance", "DocNumber"],
  Bill: ["TxnDate", "DueDate", "VendorRef", "Balance", "DocNumber"],
  Payment: ["TxnDate", "CustomerRef"],
  BillPayment: ["TxnDate", "VendorRef"],
  Purchase: ["TxnDate", "PaymentType", "AccountRef", "EntityRef"],
  Item: ["Active", "Type", "Name"],
} as const;
export type QbEntity = keyof typeof QUERY_FIELDS;
type FieldOf<E extends QbEntity> = (typeof QUERY_FIELDS)[E][number];

/** A literal in the query language: single quotes, with backslash and quote escaped by a backslash. */
export function qLiteral(v: string | number | boolean): string {
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("not a finite number");
    return `'${v}'`;
  }
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error("control characters are not allowed in a QuickBooks query value");
  return `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** A LIKE pattern matching `term` anywhere; % (the only wildcard) is removed from the term. */
export const qContains = (term: string) => qLiteral(`%${term.replace(/%/g, "")}%`);

export type Cond<E extends QbEntity> = { field: FieldOf<E>; op: "=" | ">" | "<" | ">=" | "<=" | "LIKE" | "IN"; value: string | number | boolean | (string | boolean)[] };

export interface QueryOpts<E extends QbEntity> {
  where?: (Cond<E> | undefined | false | "")[];
  orderBy?: { field: FieldOf<E>; desc?: boolean };
  start?: number;
  max?: number;
}

/** Build `SELECT * FROM <Entity> WHERE ... ORDERBY ... STARTPOSITION n MAXRESULTS m` from whitelisted parts only. */
export function buildQuery<E extends QbEntity>(entity: E, o: QueryOpts<E> = {}): string {
  if (!Object.hasOwn(QUERY_FIELDS, entity)) throw new Error(`QuickBooks: ${String(entity)} cannot be queried`);
  const allowed = QUERY_FIELDS[entity] as readonly string[];
  const check = (f: string) => {
    if (!allowed.includes(f)) throw new Error(`QuickBooks: ${entity} cannot be filtered on ${f}`);
    return f;
  };
  const conds = (o.where ?? []).filter((c): c is Cond<E> => !!c);
  const parts = conds.map((c) => {
    const f = check(c.field);
    if (c.op === "IN") {
      const vals = Array.isArray(c.value) ? c.value : [c.value];
      if (!vals.length) throw new Error("IN needs at least one value");
      return `${f} IN (${vals.map((v) => qLiteral(v)).join(", ")})`;
    }
    if (Array.isArray(c.value)) throw new Error(`${c.op} takes one value`);
    if (c.op === "LIKE") return `${f} LIKE ${qContains(String(c.value))}`;
    return `${f} ${c.op} ${qLiteral(c.value)}`;
  });
  let q = `SELECT * FROM ${entity}`;
  if (parts.length) q += ` WHERE ${parts.join(" AND ")}`;
  if (o.orderBy) q += ` ORDERBY ${check(o.orderBy.field)}${o.orderBy.desc ? " DESC" : ""}`;
  if (o.start !== undefined) q += ` STARTPOSITION ${Math.max(1, Math.trunc(o.start))}`;
  if (o.max !== undefined) q += ` MAXRESULTS ${Math.min(1000, Math.max(1, Math.trunc(o.max)))}`;
  return q;
}

// ---- values ---------------------------------------------------------------------------

export function money(v: unknown): string | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return null;
  return n.toFixed(4).replace(/(\.\d\d\d*?)0+$/, "$1");
}

export function mask(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).replace(/[\s-]/g, "");
  if (!s) return null;
  return s.length <= 4 ? "••••" : `••••${s.slice(-4)}`;
}

export const cap = (v: unknown, max = MAX_TEXT): string | null => (typeof v === "string" && v ? (v.length > max ? `${v.slice(0, max)}…` : v) : null);

export const refOf = (r: unknown) => (r && typeof r === "object" ? { id: ((r as Obj).value as string) ?? null, name: ((r as Obj).name as string) ?? null } : null);
const cur = (o: Obj) => ((o.CurrencyRef as Obj | undefined)?.value as string | undefined) ?? null;

// ---- requests -------------------------------------------------------------------------

function faultOf(body: unknown): { message: string; code?: string } | undefined {
  if (!body || typeof body !== "object") return undefined;
  const f = ((body as Obj).Fault ?? (body as Obj).fault) as Obj | undefined;
  const errs = (f?.Error ?? f?.error) as Obj[] | undefined;
  if (!errs?.length) return undefined;
  const parts: string[] = [];
  let code: string | undefined;
  for (const e of errs.slice(0, 3)) {
    for (const k of ["Message", "message", "Detail", "detail"]) if (typeof e[k] === "string") parts.push(e[k] as string);
    code ??= (e.code as string | undefined) ?? undefined;
  }
  return { message: [...new Set(parts)].join(": "), code };
}

const stripTokens = (s: string) => s.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[redacted]").replace(/(Bearer\s+)\S+/gi, "$1[redacted]");

export function qbErrorFrom(status: number, body: unknown, what: string, realm: string, headers?: Headers): ServiceHttpError {
  const f = faultOf(body);
  const raw = f?.message ?? (typeof body === "string" ? body : "");
  const detail = stripTokens(raw.replace(/\s+/g, " ").trim()).slice(0, 300);
  const d = detail ? `: ${detail}${f?.code ? ` [${f.code}]` : ""}` : "";
  const unbound = realm === UNBOUND_REALM ? " This label has no QuickBooks company id recorded; reconnect it on /connect." : "";
  let msg: string;
  if (status === 401) msg = `QuickBooks rejected the authorisation (401${d}); reconnect this label on /connect.`;
  else if (status === 403)
    msg = `QuickBooks refused ${what} (403${d}). The authorisation needs the com.intuit.quickbooks.accounting scope and a user with access to this company; development keys only reach sandbox companies. Reconnect this label on /connect.`;
  else if (status === 404) msg = `QuickBooks: ${what} not found (404${d}). Check the id.`;
  else if (status === 429) {
    const after = headers?.get("retry-after");
    msg = `QuickBooks rate limit reached (429${d})${after ? `; retry after ${after} seconds` : ""}. The limit is 500 requests a minute per company.`;
  } else msg = `QuickBooks ${what} failed (${status}${d}).`;
  return new ServiceHttpError(msg + unbound, status);
}

export const realmOf = (config: Record<string, string>) => config.realmId || UNBOUND_REALM;

/** GET a company-scoped path (`/query`, `/invoice/42`, `/reports/ProfitAndLoss`). */
export async function qget<T = Obj>(ctx: Pick<ServiceCtx, "api" | "config">, path: string, query: Record<string, string | number | boolean | undefined>, what: string): Promise<T> {
  const realm = realmOf(ctx.config);
  const url = ctx.api.url(`/v3/company/${encodeURIComponent(realm)}${path}`, { ...query, minorversion: MINOR_VERSION }).toString();
  return qfetch<T>(ctx.api, url, what, realm);
}

export async function qfetch<T>(api: ServiceApi, url: string, what: string, realm: string): Promise<T> {
  const res = await api.fetch(url, { headers: { Accept: "application/json" } }).catch((e: unknown) => {
    if (e instanceof Error && /token refresh failed \((400|401)/.test(e.message)) throw new Error(`${e.message}; the authorisation has expired or was revoked (QuickBooks refresh tokens lapse after 100 days unused): reconnect this label on /connect.`);
    throw e;
  });
  const text = await res.text().catch(() => "");
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* keep text */
  }
  if (!res.ok) throw qbErrorFrom(res.status, body, what, realm, res.headers);
  // The query endpoint can answer 200 with a Fault (e.g. a parser error).
  if (faultOf(body)) throw qbErrorFrom(400, body, what, realm);
  return body as T;
}

/** Run a query and return the rows of `entity` plus paging fields. Asks for one row more than `limit` to know. */
export async function qquery<E extends QbEntity>(ctx: Pick<ServiceCtx, "api" | "config">, entity: E, o: Omit<QueryOpts<E>, "max" | "start"> & { start: number; limit: number }, what: string) {
  const q = buildQuery(entity, { ...o, start: o.start, max: o.limit + 1 });
  const r = await qget<{ QueryResponse?: Obj }>(ctx, "/query", { query: q }, what);
  const rows = ((r.QueryResponse?.[entity] as Obj[] | undefined) ?? []) as Obj[];
  const more = rows.length > o.limit;
  return { rows: rows.slice(0, o.limit), page: { start: o.start, hasMore: more, ...(more ? { nextStart: o.start + o.limit } : {}) } };
}

// ---- shapes ---------------------------------------------------------------------------

const today = () => new Date().toISOString().slice(0, 10);

/** Open / overdue / paid from balance and due date. */
export function payState(o: Obj): "paid" | "overdue" | "open" {
  const bal = Number(o.Balance ?? 0);
  if (!bal) return "paid";
  return typeof o.DueDate === "string" && o.DueDate < today() ? "overdue" : "open";
}

export function shapeCompany(c: Obj, environment: string) {
  const addr = (c.CompanyAddr as Obj | undefined) ?? {};
  return {
    id: c.Id,
    name: c.CompanyName,
    legalName: c.LegalName ?? null,
    environment,
    country: c.Country ?? null,
    city: addr.City ?? null,
    email: (c.Email as Obj | undefined)?.Address ?? (c.CompanyEmailAddr as string | undefined) ?? null,
    phone: (c.PrimaryPhone as Obj | undefined)?.FreeFormNumber ?? null,
    website: (c.WebAddr as Obj | undefined)?.URI ?? null,
    fiscalYearStartMonth: c.FiscalYearStartMonth ?? null,
    companyStartDate: c.CompanyStartDate ?? null,
    supportedLanguages: c.SupportedLanguages ?? null,
    employerId: mask(c.EmployerId),
    createdAt: (c.MetaData as Obj | undefined)?.CreateTime ?? null,
  };
}

export function shapeAccount(a: Obj) {
  const bankish = a.AccountType === "Bank" || a.AccountType === "Credit Card";
  return {
    id: a.Id,
    name: a.Name,
    fullName: a.FullyQualifiedName ?? null,
    number: bankish ? mask(a.AcctNum) : (a.AcctNum ?? null),
    type: a.AccountType ?? null,
    subType: a.AccountSubType ?? null,
    classification: a.Classification ?? null,
    active: a.Active ?? null,
    currentBalance: money(a.CurrentBalance),
    currency: cur(a),
    bankNumber: mask(a.BankNum),
    description: cap(a.Description, 500),
  };
}

function party(p: Obj) {
  return {
    id: p.Id,
    displayName: p.DisplayName,
    companyName: p.CompanyName ?? null,
    email: (p.PrimaryEmailAddr as Obj | undefined)?.Address ?? null,
    phone: (p.PrimaryPhone as Obj | undefined)?.FreeFormNumber ?? null,
    active: p.Active ?? null,
    balance: money(p.Balance),
    currency: cur(p),
    city: (p.BillAddr as Obj | undefined)?.City ?? null,
  };
}

export function shapeCustomer(c: Obj) {
  return { ...party(c), resaleNumber: mask(c.ResaleNum), taxId: mask(c.PrimaryTaxIdentifier), notes: cap(c.Notes, 500) };
}

export function shapeVendor(v: Obj) {
  const bank = v.VendorPaymentBankDetail as Obj | undefined;
  return { ...party(v), accountNumber: mask(v.AcctNum), taxId: mask(v.TaxIdentifier), is1099: v.Vendor1099 ?? null, bankAccount: bank ? mask(bank.BankAccountNumber) : null };
}

export function shapeInvoice(i: Obj) {
  return {
    id: i.Id,
    number: i.DocNumber ?? null,
    date: i.TxnDate ?? null,
    dueDate: i.DueDate ?? null,
    customer: refOf(i.CustomerRef),
    currency: cur(i),
    total: money(i.TotalAmt),
    balance: money(i.Balance),
    state: payState(i),
    emailStatus: i.EmailStatus ?? null,
    memo: cap((i.CustomerMemo as Obj | undefined)?.value, 500),
    updatedAt: (i.MetaData as Obj | undefined)?.LastUpdatedTime ?? null,
  };
}

export function shapeBill(b: Obj) {
  return {
    id: b.Id,
    number: b.DocNumber ?? null,
    date: b.TxnDate ?? null,
    dueDate: b.DueDate ?? null,
    vendor: refOf(b.VendorRef),
    currency: cur(b),
    total: money(b.TotalAmt),
    balance: money(b.Balance),
    state: payState(b),
    apAccount: refOf(b.APAccountRef),
    memo: cap(b.PrivateNote, 500),
    updatedAt: (b.MetaData as Obj | undefined)?.LastUpdatedTime ?? null,
  };
}

const linked = (o: Obj) =>
  ((o.Line as Obj[] | undefined) ?? []).flatMap((l) => ((l.LinkedTxn as Obj[] | undefined) ?? []).map((t) => ({ id: t.TxnId ?? null, type: t.TxnType ?? null, amount: money(l.Amount) })));

export function shapePayment(p: Obj) {
  return {
    id: p.Id,
    date: p.TxnDate ?? null,
    customer: refOf(p.CustomerRef),
    currency: cur(p),
    total: money(p.TotalAmt),
    unapplied: money(p.UnappliedAmt),
    reference: p.PaymentRefNum ?? null,
    depositTo: refOf(p.DepositToAccountRef),
    paymentMethod: refOf(p.PaymentMethodRef),
    appliedTo: linked(p),
    updatedAt: (p.MetaData as Obj | undefined)?.LastUpdatedTime ?? null,
  };
}

export function shapeBillPayment(p: Obj) {
  const from = (p.CheckPayment as Obj | undefined)?.BankAccountRef ?? (p.CreditCardPayment as Obj | undefined)?.CCAccountRef;
  return {
    id: p.Id,
    number: p.DocNumber ?? null,
    date: p.TxnDate ?? null,
    vendor: refOf(p.VendorRef),
    currency: cur(p),
    total: money(p.TotalAmt),
    payType: p.PayType ?? null,
    paidFrom: refOf(from),
    appliedTo: linked(p),
    updatedAt: (p.MetaData as Obj | undefined)?.LastUpdatedTime ?? null,
  };
}

export function shapePurchase(p: Obj) {
  return {
    id: p.Id,
    number: p.DocNumber ?? null,
    date: p.TxnDate ?? null,
    paymentType: p.PaymentType ?? null,
    credit: p.Credit ?? false,
    account: refOf(p.AccountRef),
    payee: refOf(p.EntityRef),
    currency: cur(p),
    total: money(p.TotalAmt),
    memo: cap(p.PrivateNote, 500),
    updatedAt: (p.MetaData as Obj | undefined)?.LastUpdatedTime ?? null,
  };
}

export function shapeItem(i: Obj) {
  return {
    id: i.Id,
    name: i.Name,
    sku: i.Sku ?? null,
    type: i.Type ?? null,
    active: i.Active ?? null,
    unitPrice: money(i.UnitPrice),
    purchaseCost: money(i.PurchaseCost),
    quantityOnHand: money(i.QtyOnHand),
    incomeAccount: refOf(i.IncomeAccountRef),
    expenseAccount: refOf(i.ExpenseAccountRef),
    description: cap(i.Description, 500),
  };
}

export function shapeLine(l: Obj) {
  const d = (l.SalesItemLineDetail ?? l.ItemBasedExpenseLineDetail ?? l.AccountBasedExpenseLineDetail ?? {}) as Obj;
  return {
    line: l.LineNum ?? null,
    kind: l.DetailType ?? null,
    description: cap(l.Description),
    item: refOf(d.ItemRef),
    account: refOf(d.AccountRef),
    quantity: money(d.Qty),
    unitPrice: money(d.UnitPrice),
    amount: money(l.Amount),
    taxCode: refOf(d.TaxCodeRef),
    customer: refOf(d.CustomerRef),
  };
}

// ---- reports --------------------------------------------------------------------------

export interface FlatRow {
  section: string | null;
  label: string;
  values: string[];
  kind: "row" | "header" | "total";
  id?: string;
}

/** QuickBooks' nested Rows.Row (Section with Header, Rows, Summary; Data with ColData) as flat rows. */
export function flattenReport(r: Obj) {
  const h = (r.Header as Obj | undefined) ?? {};
  const columns = (((r.Columns as Obj | undefined)?.Column as Obj[] | undefined) ?? []).map((c) => (typeof c.ColTitle === "string" ? c.ColTitle : ""));
  const rows: FlatRow[] = [];
  let truncated = false;
  const vals = (cd: unknown) => ((cd as Obj[] | undefined) ?? []).map((c) => (c.value == null ? "" : String(c.value)));
  const push = (section: string | null, cd: unknown, kind: FlatRow["kind"]) => {
    if (rows.length >= MAX_REPORT_ROWS) {
      truncated = true;
      return;
    }
    const first = ((cd as Obj[] | undefined) ?? [])[0];
    const [label = "", ...values] = vals(cd);
    rows.push({ section, label, values, kind, ...(typeof first?.id === "string" ? { id: first.id } : {}) });
  };
  const walk = (list: Obj[], section: string | null) => {
    for (const row of list) {
      if (truncated) return;
      const headerCols = (row.Header as Obj | undefined)?.ColData;
      const title = headerCols ? (vals(headerCols)[0] ?? section) : section;
      if (row.ColData) push(section, row.ColData, "row");
      if (headerCols && vals(headerCols).slice(1).some((v) => v !== "")) push(title, headerCols, "header");
      const inner = ((row.Rows as Obj | undefined)?.Row as Obj[] | undefined) ?? [];
      if (inner.length) walk(inner, title || section);
      const summary = (row.Summary as Obj | undefined)?.ColData;
      if (summary) push(title, summary, "total");
    }
  };
  walk((((r.Rows as Obj | undefined)?.Row as Obj[] | undefined) ?? []) as Obj[], null);
  return {
    name: h.ReportName ?? null,
    startPeriod: h.StartPeriod ?? null,
    endPeriod: h.EndPeriod ?? null,
    reportDate: h.Date ?? null,
    basis: h.ReportBasis ?? null,
    currency: h.Currency ?? null,
    columns,
    rows,
    ...(truncated ? { truncated: true } : {}),
  };
}
