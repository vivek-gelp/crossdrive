/**
 * Stripe (BETA): read revenue, balances, payouts, customers, invoices, subscriptions, payments, refunds, disputes and
 * the catalogue of one Stripe account per label. Read only in this release: there are no write tools, and the key
 * must be a restricted key (rk_live_… / rk_test_…); secret (sk_…, sk_org_…) and publishable (pk_…) keys are refused
 * by prefix before anything is stored. Only api.stripe.com is reachable. See docs/services/stripe.md.
 */
import { defineService } from "../types";
import { API_VERSION, keyMode, keyProblem, RESTRICTED_KEY_RE, STRIPE_API, stripeGet } from "./api";
import { STRIPE_READ_TOOLS } from "./tools-read";

export const stripe = defineService({
  id: "stripe",
  name: "Stripe",
  category: "Money",
  blurb: "Read revenue, balances, payouts, customers, invoices, subscriptions, payments, refunds and disputes across your Stripe accounts. Read only.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "apiKey",
        label: "Restricted API key",
        secret: true,
        placeholder: "rk_live_…",
        pattern: RESTRICTED_KEY_RE,
        patternHint:
          "Crossdrive only accepts a restricted key (rk_live_… or rk_test_…) whose permissions are Read or None. Secret keys (sk_…, including organization keys sk_org_…) and publishable keys (pk_…) are refused.",
        help: "Use a restricted key with Read permissions only. A test key (rk_test_…) shows sandbox data, never real money.",
      },
    ],
    createUrl: "https://dashboard.stripe.com/apikeys/create",
    steps: [
      "Sign in to the Stripe Dashboard and pick the account (top left). Switch Test mode off for live data, on for a sandbox.",
      "Open Developers, API keys, and press Create restricted key. If asked how the key will be used, choose the option for giving access to an AI agent (an agent key) or for your own integration; both work.",
      "Name it (e.g. crossdrive-read). Leave every permission at None except the ones below, set to Read. Never choose Write.",
      "Press Create key, confirm the code Stripe sends you, copy the key (it starts with rk_live_ or rk_test_; Stripe shows a live key only once) and paste it here.",
    ],
    readPermissions: [
      "Accounts: Read (account summary; checked when you connect)",
      "Balance: Read (balance and balance transactions)",
      "Payouts: Read",
      "Customers: Read",
      "Payment Methods: Read (brand and last 4 of a customer's default payment method)",
      "Invoices: Read",
      "Subscriptions: Read",
      "Prices: Read and Products: Read",
      "Charges and Refunds: Read (also used by the revenue summary)",
      "Payment Intents: Read",
      "Payment Disputes: Read",
    ],
    writePermissions: ["None: this release has no write tools. Keep every permission at Read or None."],
    headers: (c) => ({ Authorization: `Bearer ${c.secrets.apiKey ?? ""}` }),
  },
  apiBase: STRIPE_API,
  apiHosts: ["api.stripe.com"],
  defaultHeaders: { "Stripe-Version": API_VERSION, Accept: "application/json" },
  async verify(api, creds) {
    const key = creds.secrets.apiKey ?? "";
    const problem = keyProblem(key);
    if (problem) throw new Error(problem);
    const a = await stripeGet(api, "/v1/account");
    const id = typeof a.id === "string" ? a.id : "";
    if (!id) throw new Error("Stripe returned no account id for this key");
    const bp = (a.business_profile ?? {}) as Record<string, unknown>;
    const dash = (((a.settings ?? {}) as Record<string, unknown>).dashboard ?? {}) as Record<string, unknown>;
    const name = [bp.name, dash.display_name].find((x): x is string => typeof x === "string" && x.length > 0) ?? id;
    const mode = keyMode(key);
    return {
      identity: `${name} (${id}) · ${mode} mode`,
      detail: mode === "test" ? "TEST MODE: sandbox data, no real money" : `Live mode${typeof a.country === "string" ? `, ${a.country}` : ""}`,
      scopes: ["restricted-key", mode],
    };
  },
  levels: {
    read: "Reads the account, balance, balance transactions, payouts, customers, invoices, subscriptions, charges, payment intents, refunds, disputes, products and prices.",
    write: "Writes are not available yet: this release of Stripe is read only whatever the level. Nothing can charge, refund, pay out or change anything.",
  },
  instructions:
    "Each label is one Stripe account; a label whose identity ends in 'test mode' holds sandbox data, not real money. Amounts come as the raw integer in the currency's smallest unit plus decimal and formatted strings (zero-decimal currencies such as JPY are handled); never add amounts across currencies. Lists are newest first: pass next back as cursor. stripe_revenue_summary is an approximation (no fees, disputes or tax), not accounting. Read only: Stripe cannot be changed from here.",
  docs: "services/stripe.md",
  tools: [...STRIPE_READ_TOOLS],
});
