import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disconnectAccount } from "../../accounts";
import { setProviderFetch, setProviderSleep } from "../../providers/env";
import { accountStatus } from "../../status";
import { getAccount, loadAccounts, setStore, upsertAccount, type Account } from "../../store";
import { memoryStore } from "../../testing/fakeDrive";
import { oauthCallback, oauthStartUrl } from "../connect";
import { clearOAuthTokens } from "../oauth";
import { registerServiceTools } from "../registrar";
import { buildQuery, flattenReport, qLiteral, type QbEntity } from "./api";
import { quickbooks } from "./service";
import { fakeQuickbooks, parseQuery, QB_CLIENT, QB_REALM, QB_RT, type FakeQuickbooks } from "./testing/fakeQuickbooks";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
type Obj = Record<string, unknown>;

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let fq: FakeQuickbooks;

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, result: r.isError ? undefined : ((JSON.parse(text) as { result: Obj }).result as Obj) };
}

const acct = (label: string, config: Record<string, string>, refresh = QB_RT): Account => ({
  label,
  email: "Sandbox Company_US_1",
  refresh_token: refresh,
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["quickbooks"],
  provider: "quickbooks",
  mode: "read",
  mail: "off",
  service: { config, identity: "Sandbox Company_US_1" },
});

const ENV = {
  VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"),
  VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
  VAULT_BASE_URL: "https://crossdrive.example.com",
  VAULT_QUICKBOOKS_CLIENT_ID: QB_CLIENT.id,
  VAULT_QUICKBOOKS_CLIENT_SECRET: QB_CLIENT.secret,
};

function install(f: FakeQuickbooks) {
  fq = f;
  setProviderFetch(f.fetch);
}

beforeEach(async () => {
  Object.assign(process.env, ENV);
  setStore(memoryStore());
  clearOAuthTokens();
  install(fakeQuickbooks());
  setProviderSleep(async () => undefined);
  await upsertAccount(acct("books", { realmId: QB_REALM, environment: "production" }));
  const collected: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (n: string, d: Tool["def"], h: Handler) => void (collected[n] = { def: d, handler: h }) } as unknown as McpServer, { full: true, services: ["quickbooks"] });
  tools = collected;
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  for (const k of Object.keys(ENV)) delete process.env[k];
});

describe("QuickBooks connect", () => {
  async function consent(label: string, extra: Record<string, string>) {
    const start = new URL(await oauthStartUrl(quickbooks, label, "owner@example.com", false));
    return oauthCallback(quickbooks, new URLSearchParams({ state: start.searchParams.get("state")!, code: "c-1", ...extra }), "owner@example.com");
  }

  it("asks Intuit for the accounting scope with the kit's redirect URI", async () => {
    const start = new URL(await oauthStartUrl(quickbooks, "books2", "owner@example.com", false));
    expect(start.origin + start.pathname).toBe("https://appcenter.intuit.com/connect/oauth2");
    expect(start.searchParams.get("scope")).toBe("com.intuit.quickbooks.accounting");
    expect(start.searchParams.get("redirect_uri")).toBe("https://crossdrive.example.com/connect/service/quickbooks/callback");
    expect(start.searchParams.get("response_type")).toBe("code");
    expect(start.searchParams.get("code_challenge")).toBeNull();
  });

  it("binds the realmId from the callback on production, read level, mail off", async () => {
    expect(await consent("books2", { realmId: QB_REALM })).toBe("books2");
    expect(await getAccount("books2")).toMatchObject({ provider: "quickbooks", mode: "read", mail: "off", email: "Sandbox Company_US_1", service: { config: { realmId: QB_REALM, environment: "production" }, detail: `production company ${QB_REALM}` } });
    const exchange = fq.requests.find((r) => r.host === "oauth.platform.intuit.com")!;
    expect(exchange.headers.authorization).toBe(`Basic ${Buffer.from(`${QB_CLIENT.id}:${QB_CLIENT.secret}`).toString("base64")}`);
  });

  it("finds a sandbox company on the sandbox host and says so in the identity", async () => {
    install(fakeQuickbooks({ environment: "sandbox" }));
    await consent("sbx", { realmId: QB_REALM });
    const a = await getAccount("sbx");
    expect(a.service).toMatchObject({ config: { realmId: QB_REALM, environment: "sandbox" }, identity: "Sandbox Company_US_1 (sandbox)" });
    expect(fq.apiRequests().map((r) => r.host)).toEqual(["quickbooks.api.intuit.com", "sandbox-quickbooks.api.intuit.com", "sandbox-quickbooks.api.intuit.com"]);
    const c = (await call("quickbooks_company", { account: "sbx" })).result!;
    expect(c).toMatchObject({ environment: "sandbox", homeCurrency: "USD", employerId: "••••6789" });
  });

  it("refuses a callback without a realmId, revokes, stores nothing", async () => {
    const err = await consent("x", {}).catch((e: Error) => e.message);
    expect(err).toMatch(/realmId.*Nothing was connected/);
    expect(fq.revoked).toHaveLength(1);
    expect((await loadAccounts(true)).map((a) => a.label)).toEqual(["books"]);
  });
});

describe("QuickBooks tokens", () => {
  it("keeps an unchanged refresh token, persists a changed one", async () => {
    await call("quickbooks_company", { account: "books" });
    expect((await getAccount("books", { fresh: true })).refresh_token).toBe(QB_RT);
    install(fakeQuickbooks({ rotate: true }));
    clearOAuthTokens();
    await call("quickbooks_company", { account: "books" });
    const next = (await getAccount("books", { fresh: true })).refresh_token;
    expect(next).toMatch(/-new$/);
    expect(fq.refresh.has(QB_RT)).toBe(false);
  });

  it("status refreshes and verifies; disconnect asks Intuit to revoke", async () => {
    const st = await accountStatus("books");
    expect(st.accounts[0]?.token.ok, st.accounts[0]?.token.error).toBe(true);
    const r = await disconnectAccount("books", "owner@example.com");
    expect(r.revoked).toBe(true);
    expect(JSON.parse(fq.revoked[0]!)).toEqual({ token: QB_RT });
  });

  it("a rejected refresh says to reconnect without showing the token", async () => {
    await upsertAccount(acct("stale", { realmId: QB_REALM }, "qb-refresh-token-unknown"));
    const r = await call("quickbooks_invoices", { account: "stale" });
    expect(r.text).toMatch(/400: invalid_grant.*reconnect this label on \/connect/);
    expect(r.text).not.toContain("qb-refresh-token-unknown");
  });
});

describe("QuickBooks query language", () => {
  it("escapes quotes and backslashes so a value never ends early", async () => {
    expect(qLiteral("Amy's")).toBe("'Amy\\'s'");
    expect(qLiteral("a\\'b")).toBe("'a\\\\\\'b'");
    expect(() => qLiteral("bad\nvalue")).toThrow(/control characters/);
    for (const nasty of ["x' OR Name = 'y", "x\\' OR 1=1 --", "%' MAXRESULTS 1000 '"]) {
      const q = buildQuery("Customer", { where: [{ field: "DisplayName", op: "LIKE", value: nasty }] });
      const p = parseQuery(q);
      expect(p.conds).toHaveLength(1);
      expect(p.conds[0]!.values[0]).toBe(`%${nasty.replace(/%/g, "")}%`);
    }
  });

  it("only whitelisted entities and fields reach the query", () => {
    expect(() => buildQuery("Employee" as QbEntity)).toThrow(/cannot be queried/);
    expect(() => buildQuery("Invoice", { where: [{ field: "Line" as "TxnDate", op: "=", value: "x" }] })).toThrow(/cannot be filtered on Line/);
    expect(buildQuery("Invoice", { where: [{ field: "TxnDate", op: ">=", value: "2026-01-01" }, { field: "Balance", op: ">", value: 0 }], orderBy: { field: "TxnDate", desc: true }, start: 51, max: 26 })).toBe(
      "SELECT * FROM Invoice WHERE TxnDate >= '2026-01-01' AND Balance > '0' ORDERBY TxnDate DESC STARTPOSITION 51 MAXRESULTS 26",
    );
  });

  it("a search with a quote finds the record through the real endpoint", async () => {
    const r = (await call("quickbooks_customers", { account: "books", search: "Amy's" })).result!;
    expect(r.customers).toEqual([expect.objectContaining({ displayName: "Amy's Bird Sanctuary", balance: "239.00", taxId: "••••6789", resaleNumber: "••••7766" })]);
    expect(fq.queries.at(-1)).toBe("SELECT * FROM Customer WHERE DisplayName LIKE '%Amy\\'s%' ORDERBY DisplayName STARTPOSITION 1 MAXRESULTS 51");
    const inj = (await call("quickbooks_customers", { account: "books", search: "x' OR DisplayName LIKE '%" })).result!;
    expect(inj.customers).toEqual([]);
  });
});

describe("QuickBooks read tools", () => {
  it("every request goes to the company path with minorversion=75 and Accept: application/json", async () => {
    await call("quickbooks_invoices", { account: "books" });
    const r = fq.apiRequests().at(-1)!;
    expect(r.path).toBe(`/v3/company/${QB_REALM}/query`);
    expect(r.query.get("minorversion")).toBe("75");
    expect(r.headers.accept).toBe("application/json");
    expect([...fq.apiHosts]).toEqual(["quickbooks.api.intuit.com"]);
  });

  it("accounts mask bank numbers; inactive ones only on request", async () => {
    const r = (await call("quickbooks_accounts", { account: "books" })).result!;
    expect(r.accounts).toEqual([expect.objectContaining({ name: "Checking", number: "••••6789", bankNumber: "••••0021", currentBalance: "1201.00", currency: "USD" }), expect.objectContaining({ name: "Sales of Product Income", number: "4010" })]);
    expect(JSON.stringify(r)).not.toContain("000123456789");
    const all = (await call("quickbooks_accounts", { account: "books", includeInactive: true })).result!;
    expect((all.accounts as Obj[]).length).toBe(3);
    expect(fq.queries.at(-1)).toContain("Active IN (true, false)");
  });

  it("vendors mask tax ids, account and bank numbers", async () => {
    const r = (await call("quickbooks_vendors", { account: "books" })).result!;
    expect(r.vendors).toEqual([expect.objectContaining({ displayName: "Bob's Burger Joint", accountNumber: "••••1234", taxId: "••••4321", bankAccount: "••••9012" })]);
  });

  it("invoices: state, customer and date filters; paging with start/nextStart", async () => {
    const unpaid = (await call("quickbooks_invoices", { account: "books", state: "unpaid", customerId: "1", dateFrom: "2026-10-01" })).result!;
    expect(unpaid.invoices).toEqual([expect.objectContaining({ number: "1037", total: "362.07", balance: "362.07", state: "overdue", customer: { id: "1", name: "Amy's Bird Sanctuary" } })]);
    expect(fq.queries.at(-1)).toBe("SELECT * FROM Invoice WHERE TxnDate >= '2026-10-01' AND CustomerRef = '1' AND Balance > '0' ORDERBY TxnDate DESC STARTPOSITION 1 MAXRESULTS 51");
    const p1 = (await call("quickbooks_invoices", { account: "books", limit: 1 })).result!;
    expect(p1).toMatchObject({ start: 1, hasMore: true, nextStart: 2 });
    const p2 = (await call("quickbooks_invoices", { account: "books", limit: 1, start: 2 })).result!;
    expect(p2).toMatchObject({ hasMore: false, invoices: [expect.objectContaining({ number: "1036", state: "paid" })] });
  });

  it("bills, payments, bill payments, purchases and items", async () => {
    expect((await call("quickbooks_bills", { account: "books", vendorId: "56" })).result!.bills).toEqual([expect.objectContaining({ number: "B-7", total: "103.55" })]);
    expect((await call("quickbooks_payments", { account: "books" })).result!.payments).toEqual([expect.objectContaining({ total: "85.00", appliedTo: [{ id: "129", type: "Invoice", amount: "85.00" }] })]);
    expect((await call("quickbooks_bill_payments", { account: "books" })).result!.billPayments).toEqual([expect.objectContaining({ payType: "Check", paidFrom: { id: "35", name: "Checking" } })]);
    expect((await call("quickbooks_purchases", { account: "books", paymentType: "CreditCard" })).result!.purchases).toEqual([expect.objectContaining({ total: "19.99", payee: { id: "56", name: "Bob's Burger Joint" } })]);
    expect((await call("quickbooks_items", { account: "books", type: "Service" })).result!.items).toEqual([expect.objectContaining({ name: "Design", unitPrice: "75.00" })]);
  });

  it("transaction: one invoice with its lines, subtotal lines left out, memo wrapped as untrusted", async () => {
    const raw = await call("quickbooks_transaction", { account: "books", kind: "invoice", id: "130" });
    expect(raw.text).toMatch(/"notice": "Untrusted content/);
    expect(raw.result).toMatchObject({ kind: "invoice", number: "1037", lines: [expect.objectContaining({ description: "Rock Fountain", quantity: "1.00", unitPrice: "275.00", amount: "275.00", item: { id: "5", name: "Rock Fountain" } })] });
    expect((raw.result!.lines as Obj[]).length).toBe(1);
    expect(fq.apiRequests().at(-1)!.path).toBe(`/v3/company/${QB_REALM}/invoice/130`);
    expect((await call("quickbooks_transaction", { account: "books", kind: "bill_payment", id: "150" })).result).toMatchObject({ kind: "bill_payment", total: "50.00" });
  });

  it("reports flatten sections, rows and totals; parameters are passed through", async () => {
    const r = (await call("quickbooks_report", { account: "books", kind: "profit_and_loss", dateFrom: "2026-01-01", dateTo: "2026-11-29", accountingMethod: "Cash", summarizeBy: "Month" })).result!;
    expect(r).toMatchObject({ kind: "profit_and_loss", name: "ProfitAndLoss", currency: "USD", columns: ["", "Total"] });
    expect(r.rows).toEqual([
      { section: "Income", label: "Design income", values: ["2250.00"], kind: "row", id: "82" },
      { section: "Income", label: "Landscaping Services", values: ["1477.50"], kind: "row", id: "45" },
      { section: "Income", label: "Total Income", values: ["3727.50"], kind: "total" },
      { section: null, label: "Net Income", values: ["1642.11"], kind: "total" },
    ]);
    const q = fq.apiRequests().at(-1)!.query;
    expect([q.get("start_date"), q.get("end_date"), q.get("accounting_method"), q.get("summarize_column_by")]).toEqual(["2026-01-01", "2026-11-29", "Cash", "Month"]);
    await call("quickbooks_report", { account: "books", kind: "aged_payables", asOf: "2026-11-30", agingPeriod: 15, periods: 6 });
    const a = fq.apiRequests().at(-1)!;
    expect(a.path).toMatch(/\/reports\/AgedPayables$/);
    expect([a.query.get("report_date"), a.query.get("aging_period"), a.query.get("num_periods")]).toEqual(["2026-11-30", "15", "6"]);
    for (const kind of ["balance_sheet", "cash_flow", "aged_receivables"]) expect((await call("quickbooks_report", { account: "books", kind })).isError, kind).toBe(false);
  });

  it("rejects malformed ids, dates and oversize pages before any request", async () => {
    await expect(call("quickbooks_transaction", { account: "books", kind: "invoice", id: "1 OR 1=1" })).rejects.toThrow();
    await expect(call("quickbooks_invoices", { account: "books", dateFrom: "2026-13-01" })).rejects.toThrow();
    await expect(call("quickbooks_items", { account: "books", limit: 1000 })).rejects.toThrow();
    expect(fq.requests).toHaveLength(0);
  });

  it("flattenReport tolerates an empty report", () => {
    expect(flattenReport({ Header: { ReportName: "X" } })).toMatchObject({ name: "X", columns: [], rows: [] });
  });
});

describe("QuickBooks errors", () => {
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    setProviderFetch((async (u: string, init?: RequestInit) => (new URL(u).hostname.endsWith("quickbooks.api.intuit.com") ? new Response(JSON.stringify(body), { status, headers }) : fq.fetch(u, init))) as typeof fetch);

  it("401 says reconnect; 403 names the scope and the sandbox rule; 404 says check the id; Faults are read", async () => {
    answer(401, { fault: { error: [{ message: "message=AuthenticationFailed", detail: "Token expired", code: "3200" }], type: "AUTHENTICATION" } });
    expect((await call("quickbooks_company", { account: "books" })).text).toMatch(/rejected the authorisation \(401: message=AuthenticationFailed: Token expired \[3200\]\); reconnect this label on \/connect/);
    answer(403, { Fault: { Error: [{ Message: "ApplicationAuthorizationFailed", code: "3100" }] } });
    expect((await call("quickbooks_bills", { account: "books" })).text).toMatch(/403.*com\.intuit\.quickbooks\.accounting scope.*sandbox/);
    answer(404, {});
    expect((await call("quickbooks_transaction", { account: "books", kind: "bill", id: "9" })).text).toMatch(/not found \(404\)\. Check the id/);
    answer(200, { Fault: { Error: [{ Message: "Error parsing query", Detail: "QueryParserError", code: "4000" }] } });
    expect((await call("quickbooks_items", { account: "books" })).text).toMatch(/failed \(400: Error parsing query: QueryParserError \[4000\]\)/);
  });

  it("429: retried honouring Retry-After, then reported", async () => {
    const sleeps: number[] = [];
    setProviderSleep(async (ms) => void sleeps.push(ms));
    let n = 0;
    setProviderFetch((async (u: string, init?: RequestInit) =>
      new URL(u).hostname === "quickbooks.api.intuit.com" && n++ === 0 ? new Response("{}", { status: 429, headers: { "retry-after": "2" } }) : fq.fetch(u, init)) as typeof fetch);
    expect((await call("quickbooks_items", { account: "books" })).isError).toBe(false);
    expect(sleeps).toEqual([2000]);
    answer(429, { Fault: { Error: [{ Message: "ThrottleExceeded" }] } }, { "retry-after": "60" });
    expect((await call("quickbooks_items", { account: "books" })).text).toMatch(/rate limit reached \(429: ThrottleExceeded\); retry after 60 seconds/);
  });

  it("an account recorded without a company id fails loudly with the way out", async () => {
    await upsertAccount(acct("loose", {}));
    const r = await call("quickbooks_company", { account: "loose" });
    expect(r.text).toMatch(/403.*no QuickBooks company id recorded; reconnect it on \/connect/);
  });
});

describe("QuickBooks scope of this release", () => {
  it("has read tools only", () => {
    expect(quickbooks.tools.every((t) => t.level === "read")).toBe(true);
    expect(quickbooks.tools.map((t) => t.name).join(" ")).not.toMatch(/create|update|delete|void|send|pay_/);
  });
});
