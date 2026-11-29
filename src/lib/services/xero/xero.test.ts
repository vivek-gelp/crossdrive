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
import { agedSummary, flattenReport, mask, money, pickTenant, xeroDate } from "./api";
import { xero, XERO_SCOPES } from "./service";
import { CONTACT_1, EVENT_B, fakeXero, INVOICE_1, TENANT_A, TENANT_B, XERO_CLIENT, XERO_RT, type FakeXero } from "./testing/fakeXero";

type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<{ content: { text: string }[]; isError?: boolean }>;
type Tool = { def: { inputSchema?: z.ZodType }; handler: Handler };
type Obj = Record<string, unknown>;

const CTX = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { email: "agent@example.com" } } } } as unknown as ServerContext;
let tools: Record<string, Tool>;
let fx: FakeXero;

async function call(name: string, args: Record<string, unknown>) {
  const t = tools[name];
  if (!t) throw new Error(`no tool ${name}`);
  const r = await t.handler(t.def.inputSchema!.parse(args) as Record<string, unknown>, CTX);
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, text, result: r.isError ? undefined : ((JSON.parse(text) as { result: Obj }).result as Obj) };
}

const acct = (label: string, tenantId: string | undefined, refresh = XERO_RT): Account => ({
  label,
  email: "Acme Ltd",
  refresh_token: refresh,
  connectedAt: "2026-11-01T00:00:00Z",
  scopes: ["xero"],
  provider: "xero",
  mode: "read",
  mail: "off",
  service: { config: tenantId ? { tenantId } : {}, identity: "Acme Ltd" },
});

const ENV = {
  VAULT_ENC_KEY: Buffer.alloc(32, 3).toString("base64"),
  VAULT_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
  VAULT_BASE_URL: "https://crossdrive.example.com",
  VAULT_XERO_CLIENT_ID: XERO_CLIENT.id,
  VAULT_XERO_CLIENT_SECRET: XERO_CLIENT.secret,
};

beforeEach(async () => {
  Object.assign(process.env, ENV);
  setStore(memoryStore());
  clearOAuthTokens();
  fx = fakeXero();
  setProviderFetch(fx.fetch);
  setProviderSleep(async () => undefined);
  await upsertAccount(acct("acme", TENANT_A));
  const collected: Record<string, Tool> = {};
  registerServiceTools({ registerTool: (n: string, d: Tool["def"], h: Handler) => void (collected[n] = { def: d, handler: h }) } as unknown as McpServer, { full: true, services: ["xero"] });
  tools = collected;
});

afterEach(() => {
  setProviderFetch(undefined);
  setProviderSleep(undefined);
  setStore(undefined);
  for (const k of Object.keys(ENV)) delete process.env[k];
});

describe("Xero connect", () => {
  async function consent(label: string, event: string) {
    fx.setNextAuthEvent(event);
    const start = new URL(await oauthStartUrl(xero, label, "owner@example.com", false));
    return oauthCallback(xero, new URLSearchParams({ state: start.searchParams.get("state")!, code: "c-1" }), "owner@example.com");
  }

  it("asks for read-only granular scopes, offline access and PKCE at login.xero.com", async () => {
    const start = new URL(await oauthStartUrl(xero, "books", "owner@example.com", false));
    expect(start.origin + start.pathname).toBe("https://login.xero.com/identity/connect/authorize");
    expect(start.searchParams.get("redirect_uri")).toBe("https://crossdrive.example.com/connect/service/xero/callback");
    expect(start.searchParams.get("code_challenge_method")).toBe("S256");
    const scopes = start.searchParams.get("scope")!.split(" ");
    expect(scopes).toEqual(XERO_SCOPES);
    expect(scopes).toContain("offline_access");
    for (const s of scopes.filter((x) => x !== "offline_access")) expect(s).toMatch(/\.read$/);
  });

  it("binds the organisation connected in this consent (auth event), read level, mail off", async () => {
    expect(await consent("pty", EVENT_B)).toBe("pty");
    const a = await getAccount("pty");
    expect(a).toMatchObject({ provider: "xero", mode: "read", mail: "off", email: "Acme Pty", service: { config: { tenantId: TENANT_B, tenantName: "Acme Pty" }, identity: "Acme Pty" } });
    const exchange = fx.requests.find((r) => r.host === "identity.xero.com")!;
    expect(exchange.headers.authorization).toBe(`Basic ${Buffer.from(`${XERO_CLIENT.id}:${XERO_CLIENT.secret}`).toString("base64")}`);
    expect(exchange.body).toContain("code_verifier=");
    const verify = fx.apiRequests().find((r) => r.path === "/api.xro/2.0/Organisation")!;
    expect(verify.headers["xero-tenant-id"]).toBe(TENANT_B);
  });

  it("with no matching auth event and several organisations, fails naming them, revokes and stores nothing", async () => {
    const err = await consent("x", "ffffffff-0000-4000-8000-00000000000f").catch((e: Error) => e.message);
    expect(err).toMatch(/Acme Ltd, Acme Pty/);
    expect(err).toMatch(/Nothing was connected/);
    expect(fx.revoked).toHaveLength(1);
    expect((await loadAccounts(true)).map((a) => a.label)).toEqual(["acme"]);
  });

  it("pickTenant: newest connection of the event, else the only organisation, ignores non-organisation tenants", () => {
    const c = (id: string, ev: string, at: string, type = "ORGANISATION") => ({ id, authEventId: ev, tenantId: id, tenantType: type, tenantName: id, updatedDateUtc: at });
    expect(pickTenant([c("a", "e1", "2026-01-01"), c("b", "e1", "2026-02-01"), c("c", "e2", "2026-03-01")], "e1").tenantId).toBe("b");
    expect(pickTenant([c("a", "e1", "2026-01-01"), c("p", "e9", "2026-01-01", "PRACTICEMANAGER")], "e9").tenantId).toBe("a");
    expect(() => pickTenant([], "e1")).toThrow(/no organisation/);
  });
});

describe("Xero tokens", () => {
  it("rotates the single-use refresh token and persists the new one compare-and-set", async () => {
    await call("xero_organisation", { account: "acme" });
    const stored = (await getAccount("acme", { fresh: true })).refresh_token;
    expect(stored).not.toBe(XERO_RT);
    expect(fx.refresh.get(XERO_RT)?.used).toBe(true);
    clearOAuthTokens();
    expect((await call("xero_organisation", { account: "acme" })).isError).toBe(false);
    expect((await getAccount("acme", { fresh: true })).refresh_token).not.toBe(stored);
  });

  it("status refreshes and verifies; disconnect revokes the refresh token at identity.xero.com", async () => {
    const st = await accountStatus("acme");
    expect(st.accounts[0]?.token.ok, st.accounts[0]?.token.error).toBe(true);
    const current = (await getAccount("acme", { fresh: true })).refresh_token;
    const r = await disconnectAccount("acme", "owner@example.com");
    expect(r.revoked).toBe(true);
    expect(fx.revoked).toEqual([current]);
  });

  it("a rejected refresh says to reconnect and never shows the token", async () => {
    await upsertAccount(acct("stale", TENANT_A, "xero-refresh-token-unknown-9999"));
    const r = await call("xero_invoices", { account: "stale" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/400: invalid_grant.*reconnect this label on \/connect/);
    expect(r.text).not.toContain("xero-refresh-token-unknown-9999");
  });
});

describe("Xero read tools", () => {
  it("sends the tenant header and Accept: application/json to api.xero.com only", async () => {
    await call("xero_organisation", { account: "acme" });
    const r = fx.apiRequests()[0]!;
    expect(r.headers["xero-tenant-id"]).toBe(TENANT_A);
    expect(r.headers.accept).toBe("application/json");
    expect(r.headers.authorization).toMatch(/^Bearer eyJ/);
    expect([...fx.apiHosts]).toEqual(["api.xero.com"]);
  });

  it("organisation: dates normalised, tax and registration numbers masked", async () => {
    const o = (await call("xero_organisation", { account: "acme" })).result!;
    expect(o).toMatchObject({ name: "Acme Ltd", baseCurrency: "NZD", financialYearEnd: "03-31", taxNumber: "••••6789", registrationNumber: "••••4567", createdAt: "2019-11-14T18:10:38.314Z" });
    expect(JSON.stringify(o)).not.toContain("123-456-789");
  });

  it("accounts and bank accounts mask the bank account number and hide archived ones", async () => {
    const all = (await call("xero_accounts", { account: "acme" })).result!;
    expect((all.accounts as Obj[]).map((a) => a.code)).toEqual(["090", "200", "400"]);
    const bank = (await call("xero_bank_accounts", { account: "acme" })).result!;
    expect(bank.bankAccounts).toEqual([expect.objectContaining({ code: "090", bankAccountNumber: "••••3400" })]);
    expect(JSON.stringify(bank)).not.toContain("7891234");
    expect(fx.apiRequests().at(-1)!.query.get("where")).toBe('Type=="BANK"');
  });

  it("contacts: search, role filter, balances as decimal strings, masked tax number and bank details", async () => {
    const r = (await call("xero_contacts", { account: "acme", search: "blue", role: "customer" })).result!;
    expect(r.contacts).toEqual([expect.objectContaining({ name: "Bluebird Cafe", taxNumber: "••••4321", bankAccount: "••••5600", receivable: { outstanding: "460.00", overdue: "230.00" } })]);
    const q = fx.apiRequests().at(-1)!.query;
    expect(q.get("searchTerm")).toBe("blue");
    expect(q.get("where")).toBe("IsCustomer==true");
  });

  it("invoices and bills: type, status, contact and date filters; money as strings; paging", async () => {
    const r = (await call("xero_invoices", { account: "acme", status: ["AUTHORISED"], contactId: CONTACT_1, dateFrom: "2026-10-01", limit: 1 })).result!;
    expect(r.invoices).toEqual([expect.objectContaining({ number: "INV-0002", type: "ACCREC", date: "2026-11-01", dueDate: "2026-11-30", currency: "NZD", total: "345.00", amountDue: "230.00" })]);
    expect(r).toMatchObject({ page: 1, total: 1, hasMore: false });
    const q = fx.apiRequests().at(-1)!.query;
    expect(q.get("where")).toBe('Type=="ACCREC" && Date>=DateTime(2026,10,01)');
    expect(q.get("Statuses")).toBe("AUTHORISED");
    expect(q.get("pageSize")).toBe("1");
    const p1 = (await call("xero_invoices", { account: "acme", limit: 2 })).result!;
    expect(p1).toMatchObject({ hasMore: true, nextPage: 2, total: 3 });
    const p2 = (await call("xero_invoices", { account: "acme", limit: 2, page: 2 })).result!;
    expect((p2.invoices as Obj[]).map((i) => i.number)).toEqual(["INV-0003"]);
    const bills = (await call("xero_bills", { account: "acme" })).result!;
    expect((bills.bills as Obj[]).map((b) => b.number)).toEqual(["BILL-77"]);
  });

  it("invoice: by id or number, with line items; untrusted text is wrapped", async () => {
    const raw = await call("xero_invoice", { account: "acme", id: INVOICE_1 });
    expect(raw.text).toMatch(/"notice": "Untrusted content/);
    expect(raw.result).toMatchObject({ number: "INV-0001", lines: [expect.objectContaining({ description: "Catering", quantity: "2.00", accountCode: "200" })] });
    const byNo = (await call("xero_invoice", { account: "acme", number: "INV-0002" })).result!;
    expect(byNo.payments).toEqual([expect.objectContaining({ amount: "115.00" })]);
    expect((await call("xero_invoice", { account: "acme" })).text).toMatch(/exactly one of id or number/);
  });

  it("payments, bank transactions and credit notes filter by kind, account and date", async () => {
    const p = (await call("xero_payments", { account: "acme", kind: "received" })).result!;
    expect(p.payments).toEqual([expect.objectContaining({ amount: "115.00", currency: "NZD", invoice: expect.objectContaining({ number: "INV-0002" }) })]);
    const t = (await call("xero_bank_transactions", { account: "acme", bankAccountId: "B0000000-0000-4000-8000-000000000001", dateFrom: "2026-11-01" })).result!;
    expect(t.bankTransactions).toEqual([expect.objectContaining({ type: "SPEND", total: "57.50", date: "2026-11-12" })]);
    expect(fx.apiRequests().at(-1)!.query.get("where")).toBe('BankAccount.AccountID==Guid("b0000000-0000-4000-8000-000000000001") && Date>=DateTime(2026,11,01)');
    const c = (await call("xero_credit_notes", { account: "acme", kind: "purchase" })).result!;
    expect(c.creditNotes).toEqual([]);
  });

  it("modifiedSince is sent as an If-Modified-Since header", async () => {
    await call("xero_contacts", { account: "acme", modifiedSince: "2026-11-01" });
    expect(fx.apiRequests().at(-1)!.headers["if-modified-since"]).toBe("Sun, 01 Nov 2026 00:00:00 GMT");
  });

  it("reports come back as flat tables; aged without a contact is computed from outstanding invoices", async () => {
    const pl = (await call("xero_report", { account: "acme", kind: "profit_and_loss", fromDate: "2026-11-01", toDate: "2026-11-30" })).result!;
    expect(pl).toMatchObject({ kind: "profit_and_loss", columns: ["", "30 Nov 2026"] });
    expect(pl.rows).toEqual([
      { section: "Income", label: "Sales", values: ["1000.00"], kind: "row", accountId: "a0000000-0000-4000-8000-000000000200" },
      { section: "Income", label: "Total Income", values: ["1000.00"], kind: "total" },
      { section: null, label: "Net Profit", values: ["600.00"], kind: "row" },
    ]);
    expect(fx.apiRequests().at(-1)!.query.get("fromDate")).toBe("2026-11-01");
    const bs = await call("xero_report", { account: "acme", kind: "balance_sheet", date: "2026-11-30" });
    expect(bs.isError).toBe(false);
    const bank = await call("xero_report", { account: "acme", kind: "bank_summary" });
    expect(bank.isError).toBe(false);
    const byContact = (await call("xero_report", { account: "acme", kind: "aged_payables", contactId: CONTACT_1 })).result!;
    expect(fx.apiRequests().at(-1)!.path).toBe("/api.xro/2.0/Reports/AgedPayablesByContact");
    expect(byContact.rows).toBeDefined();
    const aged = (await call("xero_report", { account: "acme", kind: "aged_receivables", date: "2026-12-15" })).result!;
    expect(aged).toMatchObject({ computed: true, complete: true, asAt: "2026-12-15" });
    expect(aged.contacts).toEqual([expect.objectContaining({ contact: { id: CONTACT_1, name: "Bluebird Cafe" }, currency: "NZD", invoices: 2, current: "0.00", days1to30: "230.00", days61to90: "230.00", total: "460.00" })]);
    expect(aged.totals).toEqual([expect.objectContaining({ currency: "NZD", total: "460.00" })]);
    expect((await call("xero_report", { account: "acme", kind: "profit_and_loss", fromDate: "2026-12-01", toDate: "2026-11-01" })).text).toMatch(/after toDate/);
  });

  it("rejects malformed ids and dates before any request", async () => {
    await expect(call("xero_invoice", { account: "acme", id: "not-a-guid" })).rejects.toThrow();
    await expect(call("xero_invoices", { account: "acme", dateFrom: "2026-02-30" })).rejects.toThrow();
    await expect(call("xero_invoices", { account: "acme", limit: 500 })).rejects.toThrow();
    expect(fx.requests).toHaveLength(0);
  });

  it("an account without a bound tenant uses the only organisation, or fails naming several", async () => {
    await upsertAccount(acct("loose", undefined));
    const r = await call("xero_organisation", { account: "loose" });
    expect(r.text).toMatch(/not bound to an organisation.*Acme Ltd, Acme Pty.*reconnect/);
  });
});

describe("Xero errors", () => {
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    setProviderFetch((async (u: string, init?: RequestInit) => (new URL(u).hostname === "api.xero.com" ? new Response(JSON.stringify(body), { status, headers }) : fx.fetch(u, init))) as typeof fetch);

  it("401 says reconnect; 403 names the missing scope; 404 says check the id", async () => {
    answer(401, { Title: "Unauthorized", Detail: "TokenExpired" });
    expect((await call("xero_organisation", { account: "acme" })).text).toMatch(/rejected the authorisation \(401: Unauthorized: TokenExpired\); reconnect this label on \/connect/);
    answer(403, { Title: "Forbidden", Detail: "AuthorizationUnsuccessful" });
    expect((await call("xero_payments", { account: "acme" })).text).toMatch(/403.*accounting\.payments\.read scope/);
    answer(404, { Title: "Not Found" });
    expect((await call("xero_invoice", { account: "acme", id: INVOICE_1 })).text).toMatch(/not found \(404.*Check the id/);
  });

  it("429: retried honouring Retry-After, then reported with the limit that was hit", async () => {
    const sleeps: number[] = [];
    setProviderSleep(async (ms) => void sleeps.push(ms));
    let n = 0;
    setProviderFetch((async (u: string, init?: RequestInit) =>
      new URL(u).hostname === "api.xero.com" && n++ === 0 ? new Response("{}", { status: 429, headers: { "retry-after": "3", "x-rate-limit-problem": "minute" } }) : fx.fetch(u, init)) as typeof fetch);
    expect((await call("xero_organisation", { account: "acme" })).isError).toBe(false);
    expect(sleeps).toEqual([3000]);
    // The daily limit is not retried, even with a short Retry-After: one request, no waiting.
    sleeps.length = 0;
    answer(429, {}, { "retry-after": "5", "x-rate-limit-problem": "day" });
    const r = await call("xero_organisation", { account: "acme" });
    expect(r.text).toMatch(/rate limit reached \(429, day limit\); retry after 5 seconds/);
    expect(sleeps).toEqual([]);
  });

  it("never puts an access token from an error body into the message", async () => {
    answer(400, { Message: "bad request for eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln" });
    const r = await call("xero_organisation", { account: "acme" });
    expect(r.text).toMatch(/failed \(400: bad request for \[redacted\]\)/);
  });
});

describe("Xero scope of this release", () => {
  it("has read tools only, none of which can change anything", () => {
    expect(xero.tools.every((t) => t.level === "read")).toBe(true);
    expect(xero.tools.map((t) => t.name).join(" ")).not.toMatch(/create|update|delete|void|send|approve|pay_/);
  });

  it("helpers: Xero dates, decimal strings, last-4 masks, report flattening, ageing buckets", () => {
    expect(xeroDate("/Date(1573755038314+0000)/", true)).toBe("2019-11-14");
    expect(xeroDate("2026-11-01T00:00:00", true)).toBe("2026-11-01");
    expect(xeroDate("nonsense")).toBeNull();
    expect([money(115), money(0.1 + 0.2), money(1.2345), money("12.5"), money(undefined)]).toEqual(["115.00", "0.30", "1.2345", "12.50", null]);
    expect([mask("12-3456-7891234-00"), mask("12"), mask("")]).toEqual(["••••3400", "••••", null]);
    expect(flattenReport({ Rows: [{ RowType: "Header", Cells: [{ Value: "" }] }] })).toMatchObject({ columns: [""], rows: [] });
    const aged = agedSummary([{ Contact: { ContactID: "c", Name: "C" }, CurrencyCode: "USD", AmountDue: 0.1, DueDateString: "2026-01-01T00:00:00" }, { Contact: { ContactID: "c", Name: "C" }, CurrencyCode: "USD", AmountDue: 0.2, DueDateString: "2026-01-01T00:00:00" }], "2026-06-01");
    expect(aged.contacts[0]).toMatchObject({ over90: "0.30", total: "0.30" });
  });
});
