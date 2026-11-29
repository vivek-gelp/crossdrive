/** Read tools of the Xero service (the only tools in this release). Every one runs with a client that may only GET. */
import { z } from "zod";
import { readTool } from "../types";
import {
  agedSummary,
  dateArg,
  flattenReport,
  joinWhere,
  limitArg,
  MAX_PAGE,
  modifiedSinceArg,
  pageArg,
  pageInfo,
  shapeAccount,
  shapeBankTransaction,
  shapeContact,
  shapeCreditNote,
  shapeInvoice,
  shapeLine,
  shapeOrganisation,
  shapePayment,
  uuidArg,
  whereDate,
  whereEnum,
  whereGuid,
  xget,
} from "./api";

type Obj = Record<string, unknown>;

const INVOICE_STATUSES = ["DRAFT", "SUBMITTED", "AUTHORISED", "PAID", "VOIDED", "DELETED"] as const;
const ACCOUNT_TYPES = ["BANK", "CURRENT", "CURRLIAB", "DEPRECIATN", "DIRECTCOSTS", "EQUITY", "EXPENSE", "FIXED", "INVENTORY", "LIABILITY", "NONCURRENT", "OTHERINCOME", "OVERHEADS", "PREPAYMENT", "REVENUE", "SALES", "TERMLIAB", "PAYG"] as const;

const today = () => new Date().toISOString().slice(0, 10);

export const xeroOrganisation = readTool({
  name: "xero_organisation",
  title: "Organisation",
  description: "The organisation this label is bound to: name, legal name, country, base currency, financial year end, tax basis, lock date. Tax and registration numbers show the last 4 characters only.",
  input: {},
  async run(ctx) {
    const r = await xget<{ Organisations?: Obj[] }>(ctx, "/Organisation", { what: "reading the organisation", need: "accounting.settings.read" });
    const o = r.Organisations?.[0];
    if (!o) throw new Error("Xero returned no organisation for this label.");
    return shapeOrganisation(o);
  },
});

export const xeroAccounts = readTool({
  name: "xero_accounts",
  title: "Chart of accounts",
  description: "The chart of accounts: code, name, type, class, status, tax type. Filter by type or class. Bank account numbers show the last 4 digits only.",
  input: {
    type: z.enum(ACCOUNT_TYPES).optional().describe("Only accounts of this type (BANK, REVENUE, EXPENSE, ...)"),
    class: z.enum(["ASSET", "EQUITY", "EXPENSE", "LIABILITY", "REVENUE"]).optional().describe("Only accounts of this class"),
    includeArchived: z.boolean().default(false).describe("Include archived accounts"),
    limit: z.number().int().min(1).max(500).default(200).describe("Most accounts to return (max 500)"),
    offset: z.number().int().min(0).default(0).describe("Skip this many (for paging)"),
  },
  pagingHint: "Filter by type or class, or use offset/limit.",
  async run(ctx, a) {
    const where = joinWhere([a.type && whereEnum("Type", a.type), a.class && whereEnum("Class", a.class), !a.includeArchived && whereEnum("Status", "ACTIVE")]);
    const r = await xget<{ Accounts?: Obj[] }>(ctx, "/Accounts", { query: { where, order: "Code ASC" }, what: "listing accounts", need: "accounting.settings.read" });
    const all = r.Accounts ?? [];
    const slice = all.slice(a.offset, a.offset + a.limit);
    const more = a.offset + slice.length < all.length;
    return { total: all.length, accounts: slice.map(shapeAccount), hasMore: more, ...(more ? { nextOffset: a.offset + slice.length } : {}) };
  },
});

export const xeroContacts = readTool({
  name: "xero_contacts",
  title: "Contacts",
  description: "Customers and suppliers, with outstanding and overdue balances. search matches name, contact number, e-mail and more. Tax numbers and bank details show the last 4 characters only.",
  input: {
    search: z.string().min(1).max(100).optional().describe("Search terms (name, first or last name, contact number, e-mail, company number)"),
    role: z.enum(["any", "customer", "supplier"]).default("any").describe("Only customers or only suppliers"),
    includeArchived: z.boolean().default(false),
    modifiedSince: modifiedSinceArg.optional(),
    limit: limitArg,
    page: pageArg,
  },
  pagingHint: "Use a smaller limit and follow nextPage.",
  async run(ctx, a) {
    const where = joinWhere([a.role === "customer" && "IsCustomer==true", a.role === "supplier" && "IsSupplier==true"]);
    const r = await xget<Obj & { Contacts?: Obj[] }>(ctx, "/Contacts", {
      query: { searchTerm: a.search, where, includeArchived: a.includeArchived || undefined, page: a.page, pageSize: a.limit, order: "Name ASC" },
      modifiedSince: a.modifiedSince,
      what: "listing contacts",
      need: "accounting.contacts.read",
    });
    const list = r.Contacts ?? [];
    return { contacts: list.map(shapeContact), ...pageInfo(r, list.length, a.limit, a.page) };
  },
});

function invoiceList(type: "ACCREC" | "ACCPAY", noun: string) {
  return {
    title: type === "ACCREC" ? "Sales invoices" : "Bills",
    input: {
      status: z.array(z.enum(INVOICE_STATUSES)).max(6).optional().describe("Only these statuses (AUTHORISED = approved and awaiting payment)"),
      contactId: uuidArg.optional().describe("Only this contact's (ContactID from xero_contacts)"),
      dateFrom: dateArg.optional().describe(`${noun} date on or after (YYYY-MM-DD)`),
      dateTo: dateArg.optional().describe(`${noun} date on or before (YYYY-MM-DD)`),
      dueBefore: dateArg.optional().describe("Due date before this day (YYYY-MM-DD); with status AUTHORISED, the overdue ones"),
      modifiedSince: modifiedSinceArg.optional(),
      limit: limitArg,
      page: pageArg,
    },
    pagingHint: "Use a smaller limit, narrow the dates and follow nextPage.",
    async run(ctx: Parameters<typeof xget>[0], a: { status?: string[]; contactId?: string; dateFrom?: string; dateTo?: string; dueBefore?: string; modifiedSince?: string; limit: number; page: number }) {
      const where = joinWhere([whereEnum("Type", type), a.dateFrom && whereDate("Date", ">=", a.dateFrom), a.dateTo && whereDate("Date", "<=", a.dateTo), a.dueBefore && whereDate("DueDate", "<", a.dueBefore)]);
      const r = await xget<Obj & { Invoices?: Obj[] }>(ctx, "/Invoices", {
        query: { where, Statuses: a.status?.length ? a.status.join(",") : undefined, ContactIDs: a.contactId, page: a.page, pageSize: a.limit, order: "Date DESC" },
        modifiedSince: a.modifiedSince,
        what: `listing ${type === "ACCREC" ? "invoices" : "bills"}`,
        need: "accounting.invoices.read",
      });
      const list = r.Invoices ?? [];
      return { [type === "ACCREC" ? "invoices" : "bills"]: list.map(shapeInvoice), ...pageInfo(r, list.length, a.limit, a.page) };
    },
  };
}

const sales = invoiceList("ACCREC", "Invoice");
export const xeroInvoices = readTool({
  name: "xero_invoices",
  description: "Sales invoices (accounts receivable), newest first, with totals, amount due and status. Filter by status, contact, invoice date or due date. Use xero_invoice for line items.",
  ...sales,
});

const bills = invoiceList("ACCPAY", "Bill");
export const xeroBills = readTool({
  name: "xero_bills",
  description: "Bills (purchase invoices, accounts payable), newest first, with totals, amount due and status. Filter by status, supplier, bill date or due date. Use xero_invoice for line items.",
  ...bills,
});

export const xeroInvoice = readTool({
  name: "xero_invoice",
  title: "Invoice or bill",
  description: "One sales invoice or bill with its line items, payments and credit notes applied. Give id (InvoiceID) or number (invoice number).",
  input: {
    id: uuidArg.optional().describe("InvoiceID"),
    number: z.string().min(1).max(255).regex(/^[^,]+$/, "one invoice number").optional().describe("Invoice number, e.g. INV-0042"),
  },
  async run(ctx, a) {
    if (!a.id === !a.number) throw new Error("Give exactly one of id or number.");
    const what = `invoice ${a.id ?? a.number}`;
    const r = a.id
      ? await xget<{ Invoices?: Obj[] }>(ctx, `/Invoices/${a.id.toLowerCase()}`, { what, need: "accounting.invoices.read" })
      : await xget<{ Invoices?: Obj[] }>(ctx, "/Invoices", { query: { InvoiceNumbers: a.number }, what, need: "accounting.invoices.read" });
    const i = r.Invoices?.[0];
    if (!i) throw new Error(`Xero: ${what} not found.`);
    return {
      ...shapeInvoice(i),
      lines: ((i.LineItems as Obj[] | undefined) ?? []).map(shapeLine),
      payments: ((i.Payments as Obj[] | undefined) ?? []).map(shapePayment),
      creditNotes: ((i.CreditNotes as Obj[] | undefined) ?? []).map(shapeCreditNote),
    };
  },
});

export const xeroPayments = readTool({
  name: "xero_payments",
  title: "Payments",
  description: "Payments applied to invoices, bills and credit notes, newest first: amount, date, invoice and bank account.",
  input: {
    dateFrom: dateArg.optional(),
    dateTo: dateArg.optional(),
    kind: z.enum(["any", "received", "paid"]).default("any").describe("received = on sales invoices, paid = on bills"),
    modifiedSince: modifiedSinceArg.optional(),
    limit: limitArg,
    page: pageArg,
  },
  pagingHint: "Narrow the dates and follow nextPage.",
  async run(ctx, a) {
    const where = joinWhere([
      a.dateFrom && whereDate("Date", ">=", a.dateFrom),
      a.dateTo && whereDate("Date", "<=", a.dateTo),
      a.kind === "received" && whereEnum("PaymentType", "ACCRECPAYMENT"),
      a.kind === "paid" && whereEnum("PaymentType", "ACCPAYPAYMENT"),
    ]);
    const r = await xget<Obj & { Payments?: Obj[] }>(ctx, "/Payments", { query: { where, page: a.page, pageSize: a.limit, order: "Date DESC" }, modifiedSince: a.modifiedSince, what: "listing payments", need: "accounting.payments.read" });
    const list = r.Payments ?? [];
    return { payments: list.map(shapePayment), ...pageInfo(r, list.length, a.limit, a.page) };
  },
});

export const xeroBankAccounts = readTool({
  name: "xero_bank_accounts",
  title: "Bank accounts",
  description: "The organisation's bank accounts (code, name, currency, status). Account numbers show the last 4 digits only. Balances are in xero_report kind=bank_summary.",
  input: {},
  async run(ctx) {
    const r = await xget<{ Accounts?: Obj[] }>(ctx, "/Accounts", { query: { where: whereEnum("Type", "BANK"), order: "Name ASC" }, what: "listing bank accounts", need: "accounting.settings.read" });
    return { bankAccounts: (r.Accounts ?? []).map(shapeAccount) };
  },
});

export const xeroBankTransactions = readTool({
  name: "xero_bank_transactions",
  title: "Bank transactions",
  description: "Spend and receive money transactions (and transfers) on bank accounts, newest first. Filter by bank account, type and date.",
  input: {
    bankAccountId: uuidArg.optional().describe("AccountID from xero_bank_accounts"),
    type: z.enum(["RECEIVE", "SPEND", "RECEIVE-TRANSFER", "SPEND-TRANSFER", "RECEIVE-OVERPAYMENT", "SPEND-OVERPAYMENT", "RECEIVE-PREPAYMENT", "SPEND-PREPAYMENT"]).optional(),
    dateFrom: dateArg.optional(),
    dateTo: dateArg.optional(),
    modifiedSince: modifiedSinceArg.optional(),
    limit: limitArg,
    page: pageArg,
  },
  pagingHint: "Narrow the dates and follow nextPage.",
  async run(ctx, a) {
    const where = joinWhere([
      a.bankAccountId && whereGuid("BankAccount.AccountID", a.bankAccountId),
      a.type && whereEnum("Type", a.type),
      a.dateFrom && whereDate("Date", ">=", a.dateFrom),
      a.dateTo && whereDate("Date", "<=", a.dateTo),
    ]);
    const r = await xget<Obj & { BankTransactions?: Obj[] }>(ctx, "/BankTransactions", {
      query: { where, page: a.page, pageSize: a.limit, order: "Date DESC" },
      modifiedSince: a.modifiedSince,
      what: "listing bank transactions",
      need: "accounting.banktransactions.read",
    });
    const list = r.BankTransactions ?? [];
    return { bankTransactions: list.map(shapeBankTransaction), ...pageInfo(r, list.length, a.limit, a.page) };
  },
});

export const xeroCreditNotes = readTool({
  name: "xero_credit_notes",
  title: "Credit notes",
  description: "Credit notes, newest first, with total and remaining credit. kind=sales for credit notes to customers, purchase for credit notes from suppliers.",
  input: {
    kind: z.enum(["any", "sales", "purchase"]).default("any"),
    status: z.enum(["DRAFT", "SUBMITTED", "AUTHORISED", "PAID", "VOIDED", "DELETED"]).optional(),
    contactId: uuidArg.optional(),
    dateFrom: dateArg.optional(),
    dateTo: dateArg.optional(),
    modifiedSince: modifiedSinceArg.optional(),
    limit: limitArg,
    page: pageArg,
  },
  pagingHint: "Narrow the dates and follow nextPage.",
  async run(ctx, a) {
    const where = joinWhere([
      a.kind === "sales" && whereEnum("Type", "ACCRECCREDIT"),
      a.kind === "purchase" && whereEnum("Type", "ACCPAYCREDIT"),
      a.status && whereEnum("Status", a.status),
      a.contactId && whereGuid("Contact.ContactID", a.contactId),
      a.dateFrom && whereDate("Date", ">=", a.dateFrom),
      a.dateTo && whereDate("Date", "<=", a.dateTo),
    ]);
    const r = await xget<Obj & { CreditNotes?: Obj[] }>(ctx, "/CreditNotes", { query: { where, page: a.page, pageSize: a.limit, order: "Date DESC" }, modifiedSince: a.modifiedSince, what: "listing credit notes", need: "accounting.invoices.read" });
    const list = r.CreditNotes ?? [];
    return { creditNotes: list.map(shapeCreditNote), ...pageInfo(r, list.length, a.limit, a.page) };
  },
});

/** How many invoice pages the computed aged summary reads at most (100 each). */
export const AGED_MAX_PAGES = 10;

export const xeroReport = readTool({
  name: "xero_report",
  title: "Reports",
  description:
    "A financial report as a flat table (columns, then rows with section, label, values; kind=total for subtotals). kind: profit_and_loss (fromDate/toDate, periods, timeframe), balance_sheet (date, periods, timeframe), bank_summary (fromDate/toDate), aged_receivables / aged_payables (with contactId: Xero's aged report for that contact; without: a summary by contact computed from outstanding approved invoices or bills, by due date as at `date`).",
  input: {
    kind: z.enum(["profit_and_loss", "balance_sheet", "bank_summary", "aged_receivables", "aged_payables"]),
    date: dateArg.optional().describe("balance_sheet and aged: as at this day (default today)"),
    fromDate: dateArg.optional().describe("profit_and_loss, bank_summary: start (YYYY-MM-DD)"),
    toDate: dateArg.optional().describe("profit_and_loss, bank_summary: end (YYYY-MM-DD)"),
    periods: z.number().int().min(1).max(11).optional().describe("profit_and_loss, balance_sheet: number of comparison periods"),
    timeframe: z.enum(["MONTH", "QUARTER", "YEAR"]).optional().describe("Length of each comparison period"),
    paymentsOnly: z.boolean().optional().describe("profit_and_loss, balance_sheet: cash basis"),
    contactId: uuidArg.optional().describe("aged: one contact (Xero's own aged report)"),
  },
  pagingHint: "Use fewer periods or a shorter date range.",
  async run(ctx, a) {
    const need = (k: string) => `accounting.reports.${k}.read`;
    const report = async (path: string, query: Record<string, string | number | boolean | undefined>, scope: string) => {
      const r = await xget<{ Reports?: Obj[] }>(ctx, `/Reports/${path}`, { query, what: `the ${path} report`, need: need(scope) });
      const rep = r.Reports?.[0];
      if (!rep) throw new Error(`Xero returned no ${path} report.`);
      return { kind: a.kind, ...flattenReport(rep) };
    };
    if (a.fromDate && a.toDate && a.fromDate > a.toDate) throw new Error("fromDate is after toDate.");
    switch (a.kind) {
      case "profit_and_loss":
        return report("ProfitAndLoss", { fromDate: a.fromDate, toDate: a.toDate, periods: a.periods, timeframe: a.timeframe, paymentsOnly: a.paymentsOnly }, "profitandloss");
      case "balance_sheet":
        return report("BalanceSheet", { date: a.date, periods: a.periods, timeframe: a.timeframe, paymentsOnly: a.paymentsOnly }, "balancesheet");
      case "bank_summary":
        return report("BankSummary", { fromDate: a.fromDate, toDate: a.toDate }, "banksummary");
      default: {
        const receivable = a.kind === "aged_receivables";
        if (a.contactId) return report(receivable ? "AgedReceivablesByContact" : "AgedPayablesByContact", { contactId: a.contactId.toLowerCase(), date: a.date }, "aged");
        const asAt = a.date ?? today();
        const all: Obj[] = [];
        let complete = false;
        for (let page = 1; page <= AGED_MAX_PAGES; page++) {
          const r = await xget<Obj & { Invoices?: Obj[] }>(ctx, "/Invoices", {
            query: { where: joinWhere([whereEnum("Type", receivable ? "ACCREC" : "ACCPAY"), whereDate("Date", "<=", asAt)]), Statuses: "AUTHORISED", page, pageSize: MAX_PAGE },
            what: `listing outstanding ${receivable ? "invoices" : "bills"}`,
            need: "accounting.invoices.read",
          });
          const list = r.Invoices ?? [];
          all.push(...list);
          if (!pageInfo(r, list.length, MAX_PAGE, page).hasMore) {
            complete = true;
            break;
          }
        }
        return {
          kind: a.kind,
          computed: true,
          basis: `outstanding approved ${receivable ? "sales invoices" : "bills"} by due date; amounts are what is due today on each, not historic balances`,
          asAt,
          complete,
          ...(complete ? {} : { note: `Only the first ${AGED_MAX_PAGES * MAX_PAGE} outstanding items were read; pass contactId for one contact.` }),
          ...agedSummary(all, asAt),
        };
      }
    }
  },
});

export const XERO_READ_TOOLS = [xeroOrganisation, xeroAccounts, xeroContacts, xeroInvoices, xeroBills, xeroInvoice, xeroPayments, xeroBankAccounts, xeroBankTransactions, xeroCreditNotes, xeroReport];
