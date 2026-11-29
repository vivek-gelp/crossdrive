/**
 * Xero (BETA): one label per Xero organisation (tenant), read only in this release. OAuth 2.0 authorisation code flow
 * with PKCE and the client secret (Basic) on a registered Xero "Web app"; refresh tokens rotate on every use and are
 * persisted compare-and-set by the kit. The organisation is bound at connect time from GET /connections and sent as
 * the Xero-tenant-id header. Only api.xero.com is reachable. See docs/services/xero.md.
 */
import { defineService } from "../types";
import { jwtClaims, listConnections, pickTenant, XERO_API, xget } from "./api";
import { XERO_READ_TOOLS } from "./tools-read";

/** Read-only granular scopes (apps created from 2 March 2026 get granular scopes only) plus offline_access. */
export const XERO_SCOPES = [
  "offline_access",
  "accounting.settings.read",
  "accounting.contacts.read",
  "accounting.invoices.read",
  "accounting.payments.read",
  "accounting.banktransactions.read",
  "accounting.reports.profitandloss.read",
  "accounting.reports.balancesheet.read",
  "accounting.reports.aged.read",
  "accounting.reports.banksummary.read",
];

type Obj = Record<string, unknown>;

export const xero = defineService({
  id: "xero",
  name: "Xero",
  category: "Money",
  blurb: "Read invoices, bills, payments, bank transactions, contacts and reports (profit and loss, balance sheet, aged, bank summary) of each Xero organisation.",
  beta: true,
  auth: {
    kind: "oauth",
    authorizeUrl: "https://login.xero.com/identity/connect/authorize",
    tokenUrl: "https://identity.xero.com/connect/token",
    revokeUrl: "https://identity.xero.com/connect/revocation",
    scopes: XERO_SCOPES,
    pkce: true,
    clientAuth: "basic",
    env: { clientId: "XERO_CLIENT_ID", clientSecret: "XERO_CLIENT_SECRET" },
    async onConnect(api, { tokens }) {
      const authEvent = jwtClaims(tokens.access_token).authentication_event_id;
      const t = pickTenant(await listConnections(api), typeof authEvent === "string" ? authEvent : undefined);
      return { tenantId: t.tenantId, ...(t.tenantName ? { tenantName: t.tenantName } : {}) };
    },
    createUrl: "https://developer.xero.com/app/manage",
    steps: [
      "Sign in at developer.xero.com, open My Apps and press New app.",
      "Integration type: Web app. Company or application URL: your Crossdrive address. Redirect URI: https://<your Crossdrive address>/connect/service/xero/callback.",
      "Create the app, open Configuration, copy the Client id and Generate a secret; set them as CROSSDRIVE_XERO_CLIENT_ID and CROSSDRIVE_XERO_CLIENT_SECRET and redeploy.",
      "Back on /connect press Connect…, pick a label, sign in to Xero and tick exactly one organisation. Repeat for each organisation under its own label.",
    ],
    readPermissions: [
      "offline_access",
      "accounting.settings.read (organisation, accounts)",
      "accounting.contacts.read",
      "accounting.invoices.read (invoices, bills, credit notes)",
      "accounting.payments.read",
      "accounting.banktransactions.read",
      "accounting.reports.profitandloss.read, .balancesheet.read, .aged.read, .banksummary.read",
    ],
    writePermissions: ["None: Xero is read only in this release."],
  },
  apiBase: XERO_API,
  apiHosts: ["api.xero.com"],
  defaultHeaders: { Accept: "application/json" },
  // A daily limit (5,000 calls per organisation) does not clear within a request: fail with Xero's message at once.
  longRateLimit: (res) => res.status === 429 && /^day$/i.test(res.headers.get("x-rate-limit-problem")?.trim() ?? ""),
  async verify(api, creds) {
    const r = await xget<{ Organisations?: Obj[] }>({ api, config: creds.config }, "/Organisation", { what: "reading the organisation", need: "accounting.settings.read" });
    const o = r.Organisations?.[0];
    if (!o || typeof o.Name !== "string") throw new Error("Xero returned no organisation");
    const bits = [o.CountryCode, o.BaseCurrency, o.IsDemoCompany ? "demo company" : undefined].filter(Boolean).join(", ");
    return { identity: o.Name, ...(bits ? { detail: bits } : {}) };
  },
  levels: {
    read: "Reads the organisation, chart of accounts, contacts, invoices, bills, payments, bank transactions, credit notes and reports.",
    write: "Same as read: Xero has no write tools in this release.",
  },
  instructions:
    "Each label is one Xero organisation. Money is returned as decimal strings with a currency; dates as YYYY-MM-DD. Lists page with page/nextPage. xero_report returns flat tables; for overdue sales invoices use xero_invoices with status AUTHORISED and dueBefore today. Read only: nothing can be created or changed.",
  docs: "services/xero.md",
  tools: [...XERO_READ_TOOLS],
});
