# QuickBooks Online (beta)

Connect each QuickBooks Online company under its own label (`us-inc`, `uk-ltd`). The AI client can then answer
questions about invoices, bills, payments, expenses, customers, vendors, items and the main reports across all of them.

**Read only in this release.** No tool creates, sends, voids, pays, deletes or changes anything in QuickBooks. Intuit
has no read-only accounting scope (`com.intuit.quickbooks.accounting` allows writes), so the read-only promise rests on
Crossdrive: there are no write tools, and the server's HTTP client for these tools refuses every method but GET.

Not yet tested against a live QuickBooks company; the tests run against a fake of the QuickBooks API.

## Who can use this today

Intuit issues two sets of keys per app:

- **Development keys** work with **sandbox companies only** (test companies in your Intuit developer account).
- **Production keys**, needed for real companies, are unlocked only after you complete Intuit's **app assessment
  questionnaire** for the app (Keys and credentials, Production, Compliance). Intuit requires it for every app, even
  a private one used only by its developer.

So until the questionnaire is approved, this service is a way to try Crossdrive against a sandbox company, not to read
your real books.

## Register the Intuit app (once)

1. Sign in at <https://developer.intuit.com/app/developer/dashboard> (My Hub, App dashboard) and create an app for
   **QuickBooks Online and Payments**, with the **Accounting** scope.
2. **Keys and credentials**, **Development**: add the redirect URI
   `https://<your Crossdrive address>/connect/service/quickbooks/callback` (for example
   `https://crossdrive.example.com/connect/service/quickbooks/callback`) and copy the Client ID and Client Secret.
3. For real companies: switch to **Production**, complete the app assessment questionnaire, add the same redirect URI
   under Production and use the production Client ID and Client Secret instead.
4. Set the server variables `CROSSDRIVE_QUICKBOOKS_CLIENT_ID` and `CROSSDRIVE_QUICKBOOKS_CLIENT_SECRET` and redeploy.
   Until both are set, the QuickBooks card on `/connect` shows **Needs setup**.

Scope requested: `com.intuit.quickbooks.accounting` (nothing else).

## Connect a company

1. On `/connect`, QuickBooks Online card, **Connect…**, pick a label.
2. Sign in to Intuit and choose the company.
3. Crossdrive binds the label to the `realmId` Intuit returns on the callback. It then asks the production host for
   that company and, if production refuses, the sandbox host; whichever answers is recorded. A sandbox company shows
   as `Company name (sandbox)` on its card and `environment: "sandbox"` in `quickbooks_company`. (The connect form
   cannot carry a production/sandbox choice through Intuit's sign-in yet, so it is detected instead.)
4. The label starts **read only**. Repeat for each company.

Disconnecting asks Intuit to revoke the refresh token. Intuit documents a JSON body for its revoke call while Crossdrive's
shared revoke sends a form body; if Intuit refuses it, the card says the token was not revoked, and you can remove the
app in QuickBooks (Settings, Apps, Connected apps).

## Tools

All tools take `account` (the label). Money is a decimal string (`"362.07"`) with the record's `currency`; dates are
`YYYY-MM-DD`. Bank account numbers, account numbers of bank and card accounts, vendor account numbers, tax ids,
resale numbers and the employer id are shown as the last 4 characters only (`••••6789`).

| Tool | Level | What it does |
|---|---|---|
| `quickbooks_company` | read | Company name, legal name, country, fiscal year start, home currency, production or sandbox |
| `quickbooks_accounts` | read | Chart of accounts with current balances, by type, classification or name |
| `quickbooks_customers` | read | Customers by name, with open balance |
| `quickbooks_vendors` | read | Vendors by name, with open balance |
| `quickbooks_invoices` | read | Invoices by customer, date, due date, unpaid or paid; state open, overdue or paid |
| `quickbooks_bills` | read | Bills by vendor, date, due date, unpaid or paid |
| `quickbooks_transaction` | read | One invoice, bill, payment, bill payment or purchase by id, with line items |
| `quickbooks_payments` | read | Customer payments and the invoices they were applied to |
| `quickbooks_bill_payments` | read | Payments to vendors and the bills they paid |
| `quickbooks_purchases` | read | Expenses, cheques and card charges by payment type, account, payee, date |
| `quickbooks_items` | read | Products and services with price, cost and quantity on hand |
| `quickbooks_report` | read | `profit_and_loss`, `balance_sheet`, `cash_flow`, `aged_receivables`, `aged_payables` as flat tables |

Lists return at most 100 items per call (`limit`) with `start`, `hasMore` and `nextStart`. Reports: the nested
`Rows.Row` sections are flattened into `columns` plus `rows` of `{section, label, values, kind}`, with `kind:
"total"` for section summaries.

## How queries are built

The list tools use QuickBooks' query endpoint (`GET …/query?query=SELECT …`), which works with a client that may only
read. Assistant text never becomes query syntax: the entity and the fields come from a fixed list per tool, ids must be
digits, dates `YYYY-MM-DD`, and every value is written as a quoted literal with backslashes and quotes escaped
(`'Amy\'s'`); `%` is removed from search terms, which are matched with `LIKE '%term%'`.

## Details

- Only `https://quickbooks.api.intuit.com` and `https://sandbox-quickbooks.api.intuit.com` are reached by the tools,
  under `/v3/company/<realmId>/`, always with `minorversion=75` (minor versions 1–74 were retired on 1 August 2025),
  `Accept: application/json` and a generic User-Agent. Token endpoint:
  `https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer` (Basic client authentication).
- Access tokens last an hour. Refresh tokens are valid for 100 days, extended on each use; Intuit changes the refresh
  token's value about once a day, and Crossdrive stores the new value at once (compare-and-set). Intuit has announced a
  maximum lifetime of five years for refresh tokens. If a token lapses, tools say "reconnect this label on /connect".
- Rate limit: 500 requests a minute per company (and 10 at a time). A 429 is retried honouring `Retry-After`.
- Errors carry Intuit's `Fault` message and code. 401 → reconnect; 403 → the scope or the user's access to the
  company is missing (or development keys were used with a real company); 404 → check the id.

## Not included

Creating or changing any record, sending or voiding invoices, payroll, attachments, bank feeds, QuickBooks Payments,
QuickBooks Time and QuickBooks Desktop editions.
