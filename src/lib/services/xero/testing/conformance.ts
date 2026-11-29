/**
 * Xero's entry for the kit's conformance test. Two kit gaps are bridged here (see docs/services/xero.md and the
 * report that added it): the conformance test sets no OAuth client variables, so fake() sets the legacy VAULT_ names
 * the fake expects when they are missing; and it seeds oauth accounts with an empty config, so the fake connects a
 * single organisation and the tools fall back to it (tenantOf in ../api.ts).
 */
import type { ServiceConformance } from "../../testing/conformance";
import { xero } from "../service";
import { CONTACT_1, fakeXero, INVOICE_1, XERO_CLIENT, XERO_RT } from "./fakeXero";

export const conformance: ServiceConformance = {
  service: xero,
  fake() {
    process.env.VAULT_XERO_CLIENT_ID ??= XERO_CLIENT.id;
    process.env.VAULT_XERO_CLIENT_SECRET ??= XERO_CLIENT.secret;
    // Both conformance accounts share one refresh token, so allow the grace reuse Xero documents.
    const f = fakeXero({ singleOrg: true, grace: true });
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.apiHosts };
  },
  form: { refresh_token: XERO_RT },
  samples: {
    xero_organisation: {},
    xero_accounts: {},
    xero_contacts: { search: "blue" },
    xero_invoices: { status: ["AUTHORISED"] },
    xero_bills: {},
    xero_invoice: { id: INVOICE_1 },
    xero_payments: {},
    xero_bank_accounts: {},
    xero_bank_transactions: {},
    xero_credit_notes: {},
    xero_report: { kind: "aged_receivables", contactId: CONTACT_1 },
  },
};
