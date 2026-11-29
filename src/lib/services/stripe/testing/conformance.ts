/** Stripe's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { stripe } from "../service";
import { fakeStripe, STRIPE_KEY } from "./fakeStripe";

export const conformance: ServiceConformance = {
  service: stripe,
  fake() {
    const f = fakeStripe();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { apiKey: STRIPE_KEY },
  samples: {
    stripe_account: {},
    stripe_balance: {},
    stripe_balance_transactions: { type: "charge" },
    stripe_payouts: { status: "paid" },
    stripe_customers: { id: "cus_A" },
    stripe_invoices: { id: "in_1" },
    stripe_subscriptions: { status: "all" },
    stripe_charges: { query: 'status:"failed"' },
    stripe_payment_intents: { id: "pi_2" },
    stripe_refunds: { charge: "ch_1" },
    stripe_disputes: { needsResponse: true },
    stripe_products: { id: "prod_1" },
    stripe_prices: { product: "prod_1" },
    stripe_revenue_summary: { from: "2026-11-01", to: "2026-11-30" },
  },
};
