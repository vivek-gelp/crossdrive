# Stripe (beta)

Connect one or more Stripe accounts, each under its own label (`acme`, `globex-test`), with a **restricted API key**.
The AI client can then answer questions about revenue, balances, payouts, customers, invoices, subscriptions, payments,
refunds, disputes and the product catalogue across all your companies.

**Read only in this release.** There are no write tools: nothing can charge, refund, pay out, cancel or change
anything in Stripe, whatever the label's level on `/connect`. Moving money is too risky to ship before it has been
tested against live accounts.

Not yet tested against live Stripe accounts; the tests run against a fake of the REST API.

## Which keys are accepted

Crossdrive decides by the key's prefix, before anything is stored or sent:

| Key | Prefix | Accepted |
|---|---|---|
| Restricted key, live mode | `rk_live_` | yes |
| Restricted key, sandbox / test mode | `rk_test_` | yes (the label is marked **test mode**) |
| Secret key | `sk_live_`, `sk_test_` | **no**: full access to the account, including payouts |
| Organization API key | `sk_org_` | **no**: full access across several accounts |
| Publishable key | `pk_live_`, `pk_test_` | **no**: cannot read account data |
| Webhook signing secret | `whsec_` | **no**: not an API key |

Restricted keys tagged for an AI agent ("agent keys") are ordinary restricted keys (`rk_…`) and work the same. Stripe's
change to which keys its own MCP server accepts (from December 2026, agent-tagged restricted keys or OAuth only)
concerns Stripe's MCP server, not the REST API Crossdrive uses; restricted keys keep working on the REST API.

## Create the key

1. Sign in to the [Stripe Dashboard](https://dashboard.stripe.com) and pick the account (top left). For live data,
   make sure you are in live mode; for a sandbox, open the sandbox.
2. **Developers**, **API keys**, **Create restricted key** (direct link: <https://dashboard.stripe.com/apikeys/create>).
   If Stripe asks how the key will be used, either option works; the agent option adds Stripe's approval rules for
   sensitive actions, which Crossdrive never performs.
3. Name it (`crossdrive-read`). Leave everything at **None** except the resources below, set to **Read**. Never pick
   **Write**.
4. **Create key**, enter the code Stripe sends you, copy the key (`rk_live_…`; Stripe shows a live key only once) and
   paste it into the Stripe card on `/connect` with a label.

| Level | Permissions (all **Read**) |
|---|---|
| Read only | Accounts (checked when connecting), Balance, Payouts, Customers, Payment Methods (brand and last 4 of a customer's default card), Invoices, Subscriptions, Products, Prices, Charges and Refunds, Payment Intents, Payment Disputes |
| Read and write | not available in this release; keep the same Read-only key |

You can leave any resource at None: only the tools that need it fail, with Stripe's message naming the missing
permission (for example `rak_customer_read`). Crossdrive checks the key with `GET /v1/account` and stores it encrypted
on your server only. The label starts read only. Disconnecting deletes the stored key; also expire it in the Stripe
Dashboard (API keys, ⋯, Expire key), because Stripe has no call that lets a key revoke itself.

## Tools

All tools take `account` (the label). Lists are newest first; pass `next` back as `cursor`. With `query`, the tool uses
Stripe's [Search API](https://docs.stripe.com/search) (results can lag about a minute; not available to accounts in
India); without it, the list filters apply. Date arguments are `YYYY-MM-DD` (UTC; a date as the end means the whole day)
or ISO date-times.

| Tool | Level | What it does |
|---|---|---|
| `stripe_account` | read | Business name, account id, country, default currency, live or test mode, charges/payouts enabled, payout schedule |
| `stripe_balance` | read | Available, pending and instant-available balance per currency |
| `stripe_balance_transactions` | read | Balance movements with amount, fee and net; by type, currency, payout, date; or one by `id` |
| `stripe_payouts` | read | Payouts with status, arrival date, failure reason; by status, date; or one by `id` |
| `stripe_customers` | read | Customers by email, date or search; one by `id` with the default payment method's brand and last 4 |
| `stripe_invoices` | read | Invoices by status, customer, subscription, date or search; one by `id` with its line items |
| `stripe_subscriptions` | read | Subscriptions by status (`all` includes canceled), customer, price, date or search; or one by `id` |
| `stripe_charges` | read | Charges with failure code, message and outcome; by customer, payment intent, date or search; or one |
| `stripe_payment_intents` | read | Payment intents with the last payment error; by customer, date or search; or one |
| `stripe_refunds` | read | Refunds by charge, payment intent, date; or one |
| `stripe_disputes` | read | Disputes with evidence due date; `needsResponse=true` keeps the ones waiting for evidence; or one |
| `stripe_products` | read | Products by active or search; one by `id` with its prices |
| `stripe_prices` | read | Prices by product, active, type, currency or search; or one |
| `stripe_revenue_summary` | read | Approximate totals per currency for a date range (below) |

### Amounts

Stripe sends amounts as integers in the currency's smallest unit. Every amount comes back as
`{ amount, currency, decimal, formatted }`, e.g. `{ "amount": 123456, "currency": "gbp", "decimal": "1234.56",
"formatted": "1,234.56 GBP" }`. Zero-decimal currencies (BIF, CLP, DJF, GNF, JPY, KMF, KRW, MGA, PYG, RWF, VND, VUV,
XAF, XOF, XPF) are not divided (`5000` JPY is `5,000 JPY`); BHD, JOD, KWD, OMR and TND use three decimals. ISK and UGX
are shown with two decimals because Stripe's API represents them that way (`500` = 5 ISK). Amounts in different
currencies are never added together.

### `stripe_revenue_summary`: what it sums

An approximation for a quick answer, **not accounting**. It reads objects **created** in `[from, to]`, 100 per page, at
most `maxPages` pages (default 10, maximum 25, so at most 2,500 objects); `truncated=true` means there were more
(narrow the range or raise `maxPages`).

- `basis=charges` (default): charges with status `succeeded` and captured. gross = amount captured, refunded = amount
  refunded on those charges (whenever the refund happened), net = gross − refunded. Failed, pending and uncaptured
  charges are counted in `notSummed`, not added.
- `basis=invoices`: invoices with status `paid`. gross = `amount_paid`, refunded = post-payment credit notes, net =
  gross − refunded. Grouped by the invoice's creation date, not its payment date.

Neither basis subtracts Stripe fees, disputes or tax, or converts currencies. For fees and what actually settled, use
`stripe_balance_transactions`.

## Never returned

Full card numbers (Stripe does not send them either), bank account or routing numbers, payout destinations, card
fingerprints and IINs, payment intent client secrets, invoice confirmation secrets, dispute evidence, Radar risk scores,
Connect and identity details of the account (owners, dates of birth, external accounts). Payment methods are reduced
to type, brand and last 4.

## Not included

Creating or updating anything; refunds; payouts; payment links; checkout sessions; Connect platform operations
(connected accounts, transfers, application fees); webhooks and events; API keys; Radar; Issuing; Treasury and
financial accounts; Terminal; tax settings; reports and Sigma.

## Details

- Only `https://api.stripe.com` is reached, with `Authorization: Bearer <key>`, `Stripe-Version: 2026-11-18.endive`
  (pinned, so results do not change shape when the account's default API version changes) and a generic User-Agent.
- Errors carry the HTTP status and Stripe's own message with any key-like text removed: 401 means the key was rejected
  (replace it on `/connect`), 403 names the missing permission, 404 means the object does not exist in this account
  and mode. Throttling (429) and 503/504 are retried honouring `Retry-After`. Search endpoints allow about 20 reads a
  second per account.
- Live and test mode are separate in Stripe: a test key never sees live objects and the reverse.
