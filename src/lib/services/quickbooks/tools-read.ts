/** Read tools of the QuickBooks Online service (the only tools in this release). Every one runs with a client that may only GET. */
import { z } from "zod";
import { readTool } from "../types";
import {
  dateArg,
  flattenReport,
  idArg,
  limitArg,
  qget,
  qquery,
  searchArg,
  shapeAccount,
  shapeBill,
  shapeBillPayment,
  shapeCompany,
  shapeCustomer,
  shapeInvoice,
  shapeItem,
  shapeLine,
  shapePayment,
  shapePurchase,
  shapeVendor,
  startArg,
  type Cond,
} from "./api";

type Obj = Record<string, unknown>;

const range = <E extends "Invoice" | "Bill" | "Payment" | "BillPayment" | "Purchase">(a: { dateFrom?: string; dateTo?: string }): Cond<E>[] =>
  [a.dateFrom && ({ field: "TxnDate", op: ">=", value: a.dateFrom } as Cond<E>), a.dateTo && ({ field: "TxnDate", op: "<=", value: a.dateTo } as Cond<E>)].filter((c): c is Cond<E> => !!c);

function checkRange(a: { dateFrom?: string; dateTo?: string }) {
  if (a.dateFrom && a.dateTo && a.dateFrom > a.dateTo) throw new Error("dateFrom is after dateTo.");
}

export const qbCompany = readTool({
  name: "quickbooks_company",
  title: "Company",
  description: "The company this label is bound to: name, legal name, country, fiscal year start, home currency, and whether it is a sandbox company. Tax ids show the last 4 characters only.",
  input: {},
  async run(ctx) {
    const realm = ctx.config.realmId;
    const r = await qget<{ CompanyInfo?: Obj }>(ctx, `/companyinfo/${encodeURIComponent(realm || "unbound")}`, {}, "reading the company");
    if (!r.CompanyInfo) throw new Error("QuickBooks returned no company info.");
    const prefs = await qget<{ Preferences?: Obj }>(ctx, "/preferences", {}, "reading the company preferences").catch(() => ({}) as { Preferences?: Obj });
    const cp = (prefs.Preferences?.CurrencyPrefs as Obj | undefined) ?? {};
    return {
      ...shapeCompany(r.CompanyInfo, ctx.config.environment === "sandbox" ? "sandbox" : "production"),
      homeCurrency: (cp.HomeCurrency as Obj | undefined)?.value ?? null,
      multiCurrency: cp.MultiCurrencyEnabled ?? null,
    };
  },
});

export const qbAccounts = readTool({
  name: "quickbooks_accounts",
  title: "Chart of accounts",
  description: "The chart of accounts with current balances: name, type, classification. Filter by type or classification, or search by name. Bank account numbers show the last 4 digits only.",
  input: {
    type: z
      .enum(["Bank", "Other Current Asset", "Fixed Asset", "Other Asset", "Accounts Receivable", "Equity", "Expense", "Other Expense", "Cost of Goods Sold", "Accounts Payable", "Credit Card", "Long Term Liability", "Other Current Liability", "Income", "Other Income"])
      .optional(),
    classification: z.enum(["Asset", "Equity", "Expense", "Liability", "Revenue"]).optional(),
    search: searchArg.optional().describe("Part of the account name"),
    includeInactive: z.boolean().default(false),
    limit: limitArg,
    start: startArg,
  },
  pagingHint: "Use a smaller limit and follow nextStart.",
  async run(ctx, a) {
    const { rows, page } = await qquery(
      ctx,
      "Account",
      {
        where: [
          a.type && { field: "AccountType", op: "=", value: a.type },
          a.classification && { field: "Classification", op: "=", value: a.classification },
          a.search && { field: "Name", op: "LIKE", value: a.search },
          a.includeInactive && { field: "Active", op: "IN", value: [true, false] },
        ],
        orderBy: { field: "Name" },
        start: a.start,
        limit: a.limit,
      },
      "listing accounts",
    );
    return { accounts: rows.map(shapeAccount), ...page };
  },
});

function partyTool<E extends "Customer" | "Vendor">(entity: E) {
  const noun = entity === "Customer" ? "customers" : "vendors";
  return {
    input: {
      search: searchArg.optional().describe("Part of the display name"),
      includeInactive: z.boolean().default(false),
      limit: limitArg,
      start: startArg,
    },
    pagingHint: "Use a smaller limit and follow nextStart.",
    async run(ctx: Parameters<typeof qget>[0], a: { search?: string; includeInactive: boolean; limit: number; start: number }) {
      const { rows, page } = await qquery(
        ctx,
        entity,
        {
          where: [a.search && ({ field: "DisplayName", op: "LIKE", value: a.search } as Cond<E>), a.includeInactive && ({ field: "Active", op: "IN", value: [true, false] } as Cond<E>)],
          orderBy: { field: "DisplayName" } as { field: "DisplayName" },
          start: a.start,
          limit: a.limit,
        },
        `listing ${noun}`,
      );
      const shape: (o: Obj) => Obj = entity === "Customer" ? shapeCustomer : shapeVendor;
      return { [noun]: rows.map((r) => shape(r)), ...page };
    },
  };
}

export const qbCustomers = readTool({
  name: "quickbooks_customers",
  title: "Customers",
  description: "Customers with their open balance, e-mail and phone. search matches part of the display name. Tax and resale numbers show the last 4 characters only.",
  ...partyTool("Customer"),
});

export const qbVendors = readTool({
  name: "quickbooks_vendors",
  title: "Vendors",
  description: "Vendors (suppliers) with their open balance, e-mail and phone. search matches part of the display name. Tax ids, account and bank numbers show the last 4 characters only.",
  ...partyTool("Vendor"),
});

const stateArg = z.enum(["any", "unpaid", "paid"]).default("any").describe("unpaid = balance above zero (open or overdue), paid = balance zero");

export const qbInvoices = readTool({
  name: "quickbooks_invoices",
  title: "Invoices",
  description: "Sales invoices, newest first, with total, balance and state (open, overdue, paid). Filter by customer, date, due date or state. Use quickbooks_transaction for line items.",
  input: {
    customerId: idArg.optional().describe("Customer id from quickbooks_customers"),
    state: stateArg,
    dateFrom: dateArg.optional(),
    dateTo: dateArg.optional(),
    dueBefore: dateArg.optional().describe("Due date before this day; with state=unpaid, the overdue ones"),
    number: z.string().min(1).max(21).optional().describe("Invoice number (DocNumber)"),
    limit: limitArg,
    start: startArg,
  },
  pagingHint: "Narrow the dates and follow nextStart.",
  async run(ctx, a) {
    checkRange(a);
    const { rows, page } = await qquery(
      ctx,
      "Invoice",
      {
        where: [
          ...range<"Invoice">(a),
          a.customerId && { field: "CustomerRef", op: "=", value: a.customerId },
          a.state === "unpaid" && { field: "Balance", op: ">", value: 0 },
          a.state === "paid" && { field: "Balance", op: "=", value: 0 },
          a.dueBefore && { field: "DueDate", op: "<", value: a.dueBefore },
          a.number && { field: "DocNumber", op: "=", value: a.number },
        ],
        orderBy: { field: "TxnDate", desc: true },
        start: a.start,
        limit: a.limit,
      },
      "listing invoices",
    );
    return { invoices: rows.map(shapeInvoice), ...page };
  },
});

export const qbBills = readTool({
  name: "quickbooks_bills",
  title: "Bills",
  description: "Bills from vendors, newest first, with total, balance and state (open, overdue, paid). Filter by vendor, date, due date or state. Use quickbooks_transaction for line items.",
  input: {
    vendorId: idArg.optional().describe("Vendor id from quickbooks_vendors"),
    state: stateArg,
    dateFrom: dateArg.optional(),
    dateTo: dateArg.optional(),
    dueBefore: dateArg.optional(),
    limit: limitArg,
    start: startArg,
  },
  pagingHint: "Narrow the dates and follow nextStart.",
  async run(ctx, a) {
    checkRange(a);
    const { rows, page } = await qquery(
      ctx,
      "Bill",
      {
        where: [
          ...range<"Bill">(a),
          a.vendorId && { field: "VendorRef", op: "=", value: a.vendorId },
          a.state === "unpaid" && { field: "Balance", op: ">", value: 0 },
          a.state === "paid" && { field: "Balance", op: "=", value: 0 },
          a.dueBefore && { field: "DueDate", op: "<", value: a.dueBefore },
        ],
        orderBy: { field: "TxnDate", desc: true },
        start: a.start,
        limit: a.limit,
      },
      "listing bills",
    );
    return { bills: rows.map(shapeBill), ...page };
  },
});

const TXN = { invoice: ["Invoice", shapeInvoice], bill: ["Bill", shapeBill], payment: ["Payment", shapePayment], bill_payment: ["BillPayment", shapeBillPayment], purchase: ["Purchase", shapePurchase] } as const;

export const qbTransaction = readTool({
  name: "quickbooks_transaction",
  title: "One transaction",
  description: "One invoice, bill, payment, bill payment or purchase (expense) by id, with its line items.",
  input: { kind: z.enum(["invoice", "bill", "payment", "bill_payment", "purchase"]), id: idArg },
  async run(ctx, a) {
    const [entity, shape] = TXN[a.kind];
    const r = await qget<Obj>(ctx, `/${entity.toLowerCase()}/${a.id}`, {}, `${a.kind.replace("_", " ")} ${a.id}`);
    const t = r[entity] as Obj | undefined;
    if (!t) throw new Error(`QuickBooks: ${a.kind} ${a.id} not found.`);
    const lines = ((t.Line as Obj[] | undefined) ?? []).filter((l) => l.DetailType !== "SubTotalLineDetail");
    return { kind: a.kind, ...(shape as (o: Obj) => Obj)(t), lines: lines.map(shapeLine) };
  },
});

export const qbPayments = readTool({
  name: "quickbooks_payments",
  title: "Customer payments",
  description: "Payments received from customers, newest first, with the invoices each was applied to.",
  input: { customerId: idArg.optional(), dateFrom: dateArg.optional(), dateTo: dateArg.optional(), limit: limitArg, start: startArg },
  pagingHint: "Narrow the dates and follow nextStart.",
  async run(ctx, a) {
    checkRange(a);
    const { rows, page } = await qquery(
      ctx,
      "Payment",
      { where: [...range<"Payment">(a), a.customerId && { field: "CustomerRef", op: "=", value: a.customerId }], orderBy: { field: "TxnDate", desc: true }, start: a.start, limit: a.limit },
      "listing payments",
    );
    return { payments: rows.map(shapePayment), ...page };
  },
});

export const qbBillPayments = readTool({
  name: "quickbooks_bill_payments",
  title: "Bill payments",
  description: "Payments made to vendors, newest first, with the bills each paid and the bank or card account used.",
  input: { vendorId: idArg.optional(), dateFrom: dateArg.optional(), dateTo: dateArg.optional(), limit: limitArg, start: startArg },
  pagingHint: "Narrow the dates and follow nextStart.",
  async run(ctx, a) {
    checkRange(a);
    const { rows, page } = await qquery(
      ctx,
      "BillPayment",
      { where: [...range<"BillPayment">(a), a.vendorId && { field: "VendorRef", op: "=", value: a.vendorId }], orderBy: { field: "TxnDate", desc: true }, start: a.start, limit: a.limit },
      "listing bill payments",
    );
    return { billPayments: rows.map(shapeBillPayment), ...page };
  },
});

export const qbPurchases = readTool({
  name: "quickbooks_purchases",
  title: "Expenses",
  description: "Expenses, cheques and card charges (Purchase), newest first. Filter by payment type, bank or card account, payee and date.",
  input: {
    paymentType: z.enum(["Cash", "Check", "CreditCard"]).optional(),
    accountId: idArg.optional().describe("Bank or card account id from quickbooks_accounts"),
    payeeId: idArg.optional().describe("Vendor or customer id"),
    dateFrom: dateArg.optional(),
    dateTo: dateArg.optional(),
    limit: limitArg,
    start: startArg,
  },
  pagingHint: "Narrow the dates and follow nextStart.",
  async run(ctx, a) {
    checkRange(a);
    const { rows, page } = await qquery(
      ctx,
      "Purchase",
      {
        where: [
          ...range<"Purchase">(a),
          a.paymentType && { field: "PaymentType", op: "=", value: a.paymentType },
          a.accountId && { field: "AccountRef", op: "=", value: a.accountId },
          a.payeeId && { field: "EntityRef", op: "=", value: a.payeeId },
        ],
        orderBy: { field: "TxnDate", desc: true },
        start: a.start,
        limit: a.limit,
      },
      "listing expenses",
    );
    return { purchases: rows.map(shapePurchase), ...page };
  },
});

export const qbItems = readTool({
  name: "quickbooks_items",
  title: "Products and services",
  description: "Products and services (items) with price, cost and quantity on hand. search matches part of the name.",
  input: { search: searchArg.optional(), type: z.enum(["Inventory", "NonInventory", "Service", "Group", "Category"]).optional(), includeInactive: z.boolean().default(false), limit: limitArg, start: startArg },
  pagingHint: "Use a smaller limit and follow nextStart.",
  async run(ctx, a) {
    const { rows, page } = await qquery(
      ctx,
      "Item",
      {
        where: [a.search && { field: "Name", op: "LIKE", value: a.search }, a.type && { field: "Type", op: "=", value: a.type }, a.includeInactive && { field: "Active", op: "IN", value: [true, false] }],
        orderBy: { field: "Name" },
        start: a.start,
        limit: a.limit,
      },
      "listing items",
    );
    return { items: rows.map(shapeItem), ...page };
  },
});

const REPORTS = { profit_and_loss: "ProfitAndLoss", balance_sheet: "BalanceSheet", cash_flow: "CashFlow", aged_receivables: "AgedReceivables", aged_payables: "AgedPayables" } as const;

export const qbReport = readTool({
  name: "quickbooks_report",
  title: "Reports",
  description:
    "A financial report as a flat table (columns, then rows with section, label, values; kind=total for subtotals). kind: profit_and_loss, balance_sheet, cash_flow (dateFrom/dateTo, summarizeBy, accountingMethod), aged_receivables, aged_payables (asOf, agingPeriod days, periods).",
  input: {
    kind: z.enum(["profit_and_loss", "balance_sheet", "cash_flow", "aged_receivables", "aged_payables"]),
    dateFrom: dateArg.optional(),
    dateTo: dateArg.optional(),
    asOf: dateArg.optional().describe("Aged reports: as of this day (default today)"),
    accountingMethod: z.enum(["Accrual", "Cash"]).optional(),
    summarizeBy: z.enum(["Total", "Month", "Week", "Days", "Quarter", "Year", "Customers", "Vendors", "Classes", "Departments"]).optional().describe("Columns of profit_and_loss, balance_sheet, cash_flow"),
    agingPeriod: z.number().int().min(1).max(365).optional().describe("Aged reports: days per column (default 30)"),
    periods: z.number().int().min(1).max(12).optional().describe("Aged reports: number of columns (default 4)"),
  },
  pagingHint: "Use summarizeBy=Total or a shorter date range.",
  async run(ctx, a) {
    checkRange(a);
    const aged = a.kind.startsWith("aged");
    const query = aged
      ? { report_date: a.asOf, aging_period: a.agingPeriod, num_periods: a.periods, accounting_method: a.accountingMethod }
      : { start_date: a.dateFrom, end_date: a.dateTo, accounting_method: a.kind === "cash_flow" ? undefined : a.accountingMethod, summarize_column_by: a.summarizeBy };
    const r = await qget<Obj>(ctx, `/reports/${REPORTS[a.kind]}`, query, `the ${REPORTS[a.kind]} report`);
    return { kind: a.kind, ...flattenReport(r) };
  },
});

export const QUICKBOOKS_READ_TOOLS = [qbCompany, qbAccounts, qbCustomers, qbVendors, qbInvoices, qbBills, qbTransaction, qbPayments, qbBillPayments, qbPurchases, qbItems, qbReport];
