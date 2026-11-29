/**
 * QuickBooks' entry for the kit's conformance test. Two kit gaps are bridged here (see docs/services/quickbooks.md and
 * the report that added it): the conformance test sets no OAuth client variables, so fake() sets the legacy VAULT_
 * names the fake expects when they are missing; and it seeds oauth accounts with an empty config (no realmId), so the
 * fake serves any company id.
 */
import type { ServiceConformance } from "../../testing/conformance";
import { quickbooks } from "../service";
import { fakeQuickbooks, QB_CLIENT, QB_RT } from "./fakeQuickbooks";

export const conformance: ServiceConformance = {
  service: quickbooks,
  fake() {
    process.env.VAULT_QUICKBOOKS_CLIENT_ID ??= QB_CLIENT.id;
    process.env.VAULT_QUICKBOOKS_CLIENT_SECRET ??= QB_CLIENT.secret;
    const f = fakeQuickbooks({ realm: "*" });
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.apiHosts };
  },
  form: { refresh_token: QB_RT },
  samples: {
    quickbooks_company: {},
    quickbooks_accounts: {},
    quickbooks_customers: { search: "Amy's" },
    quickbooks_vendors: {},
    quickbooks_invoices: { state: "unpaid" },
    quickbooks_bills: {},
    quickbooks_transaction: { kind: "invoice", id: "130" },
    quickbooks_payments: {},
    quickbooks_bill_payments: {},
    quickbooks_purchases: {},
    quickbooks_items: {},
    quickbooks_report: { kind: "profit_and_loss", dateFrom: "2026-01-01", dateTo: "2026-11-29" },
  },
};
