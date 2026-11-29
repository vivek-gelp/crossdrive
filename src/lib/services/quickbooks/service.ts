/**
 * QuickBooks Online (BETA): one label per company (realm), read only in this release. OAuth 2.0 authorisation code
 * flow with the client secret (Basic) on an Intuit developer app; the refresh token's value changes about once a day
 * and is persisted compare-and-set by the kit. The realmId from the callback query is bound at connect time, and the
 * environment (production or sandbox) is found by asking both hosts for that company. See docs/services/quickbooks.md.
 */
import { ServiceHttpError } from "../http";
import { defineService } from "../types";
import { baseFor, MINOR_VERSION, qbErrorFrom, qfetch, QB_PRODUCTION, QB_SANDBOX, qget } from "./api";
import { QUICKBOOKS_READ_TOOLS } from "./tools-read";

type Obj = Record<string, unknown>;

export const quickbooks = defineService({
  id: "quickbooks",
  name: "QuickBooks Online",
  category: "Money",
  blurb: "Read invoices, bills, payments, expenses, customers, vendors, items and reports (profit and loss, balance sheet, aged, cash flow) of each QuickBooks Online company.",
  beta: true,
  auth: {
    kind: "oauth",
    authorizeUrl: "https://appcenter.intuit.com/connect/oauth2",
    tokenUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
    revokeUrl: "https://developer.api.intuit.com/v2/oauth2/tokens/revoke",
    // Intuit documents a JSON body ({"token": ...}) for its revoke call.
    revokeBody: "json",
    scopes: ["com.intuit.quickbooks.accounting"],
    // Intuit's discovery document advertises no code_challenge_methods; the signed state still binds the round trip.
    pkce: false,
    clientAuth: "basic",
    env: { clientId: "QUICKBOOKS_CLIENT_ID", clientSecret: "QUICKBOOKS_CLIENT_SECRET" },
    async onConnect(api, { params }) {
      const realmId = params.get("realmId") ?? "";
      if (!/^\d{1,20}$/.test(realmId)) throw new Error("the sign-in did not return a company id (realmId); connect again and pick a company");
      const tried: string[] = [];
      for (const [environment, base] of [
        ["production", QB_PRODUCTION],
        ["sandbox", QB_SANDBOX],
      ] as const) {
        try {
          await qfetch(api, `${base}/v3/company/${realmId}/companyinfo/${realmId}?minorversion=${MINOR_VERSION}`, "reading the company", realmId);
          return { realmId, environment };
        } catch (e) {
          if (!(e instanceof ServiceHttpError) || ![401, 403, 404].includes(e.status)) throw e;
          tried.push(`${environment}: ${e.status}`);
        }
      }
      throw qbErrorFrom(403, { Fault: { Error: [{ Message: `company ${realmId} answered neither on production nor on sandbox (${tried.join(", ")})` }] } }, "reading the company", realmId);
    },
    createUrl: "https://developer.intuit.com/app/developer/dashboard",
    steps: [
      "Sign in at developer.intuit.com, open My Hub, App dashboard, and create an app for QuickBooks Online and Payments with the Accounting scope.",
      "Under Keys and credentials (Development), add the redirect URI https://<your Crossdrive address>/connect/service/quickbooks/callback; for real companies switch to Production, complete the app assessment questionnaire and add the same URI there.",
      "Copy the Client ID and Client Secret into CROSSDRIVE_QUICKBOOKS_CLIENT_ID and CROSSDRIVE_QUICKBOOKS_CLIENT_SECRET and redeploy. Development keys reach sandbox companies only.",
      "Back on /connect press Connect…, pick a label, sign in to Intuit and choose the company. Repeat for each company under its own label.",
    ],
    readPermissions: ["com.intuit.quickbooks.accounting (Intuit has no read-only accounting scope; Crossdrive only reads)"],
    writePermissions: ["None: QuickBooks is read only in this release."],
  },
  apiBase: baseFor,
  apiHosts: ["quickbooks.api.intuit.com", "sandbox-quickbooks.api.intuit.com"],
  defaultHeaders: { Accept: "application/json" },
  async verify(api, creds) {
    const realm = creds.config.realmId ?? "";
    const r = await qget<{ CompanyInfo?: Obj }>({ api, config: creds.config }, `/companyinfo/${encodeURIComponent(realm || "unbound")}`, {}, "reading the company");
    const name = r.CompanyInfo?.CompanyName;
    if (typeof name !== "string") throw new Error("QuickBooks returned no company name");
    const sandbox = creds.config.environment === "sandbox";
    return { identity: sandbox ? `${name} (sandbox)` : name, detail: `${sandbox ? "sandbox" : "production"} company ${realm}` };
  },
  levels: {
    read: "Reads company info, accounts, customers, vendors, invoices, bills, payments, expenses, items and reports.",
    write: "Same as read: QuickBooks has no write tools in this release.",
  },
  instructions:
    "Each label is one QuickBooks Online company (a sandbox company says so in quickbooks_company). Money is returned as decimal strings with a currency; dates as YYYY-MM-DD. Lists page with start/nextStart. quickbooks_report returns flat tables. Read only: nothing can be created or changed.",
  docs: "services/quickbooks.md",
  tools: [...QUICKBOOKS_READ_TOOLS],
});
