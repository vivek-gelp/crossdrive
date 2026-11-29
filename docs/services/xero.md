# Xero (beta)

Connect each Xero organisation under its own label (`nz-ltd`, `au-pty`). The AI client can then answer questions
about invoices, bills, payments, bank transactions, credit notes, contacts and the main reports across all of them.

**Read only in this release.** No tool creates, approves, voids, pays, deletes or changes anything in Xero. The scopes
Crossdrive asks for are Xero's `.read` scopes, so Xero itself refuses writes too.

Not yet tested against a live Xero organisation; the tests run against a fake of the Xero API.

## Register the Xero app (once)

Xero is connected through Xero's own sign-in screen, so you register one app for your Crossdrive.

1. Sign in at <https://developer.xero.com/app/manage> (My Apps) and press **New app**.
2. **Integration type**: Web app. **Company or application URL**: your Crossdrive address.
   **Redirect URI**: `https://<your Crossdrive address>/connect/service/xero/callback` (exactly; for example
   `https://crossdrive.example.com/connect/service/xero/callback`).
3. Create the app. On **Configuration**, copy the **Client id**, press **Generate a secret** and copy it.
4. Set the server variables `CROSSDRIVE_XERO_CLIENT_ID` and `CROSSDRIVE_XERO_CLIENT_SECRET` (on Vercel: Project,
   Settings, Environment Variables) and redeploy. Until both are set, the Xero card on `/connect` shows **Needs setup**.

Apps created since 2 March 2026 use Xero's granular scopes only; Crossdrive asks for these (all read only):

| Scope | Used for |
|---|---|
| `offline_access` | a refresh token, so the label keeps working |
| `accounting.settings.read` | organisation, chart of accounts, bank accounts |
| `accounting.contacts.read` | contacts |
| `accounting.invoices.read` | sales invoices, bills, credit notes, the computed aged summary |
| `accounting.payments.read` | payments |
| `accounting.banktransactions.read` | bank transactions |
| `accounting.reports.profitandloss.read`, `accounting.reports.balancesheet.read`, `accounting.reports.aged.read`, `accounting.reports.banksummary.read` | reports |

An app created before 2 March 2026 may still need the granular scopes assigned to it in the developer portal
(Xero's deadline for moving off `accounting.transactions` / `accounting.reports.read` is September 2027).

**Limits of an uncertified app.** An app that has not joined the Xero App Partner programme can connect a limited
number of organisations (reported as 25); that is plenty for one founder's companies. Each label uses one connection.

## Connect an organisation

1. On `/connect`, Xero card, **Connect…**, pick a label.
2. Sign in to Xero and **tick exactly one organisation**, then **Allow access**.
3. Crossdrive binds the label to the organisation connected in that consent (Xero's `authEventId` on
   `GET /connections`, matched with the new access token's authentication event; if one consent connects several
   organisations, the most recently authorised one is bound). With no match and several organisations, nothing is
   connected and the error lists their names; connect again and tick only the one you want. The connect form cannot
   carry an organisation name through Xero's sign-in yet.
4. The label starts **read only** (the only level that matters here). Repeat for each organisation.

Disconnecting revokes the refresh token at Xero (`identity.xero.com/connect/revocation`). Xero removes the app's
connections made with that authorisation; if you connected several organisations as the same Xero user, check that the
other labels still answer (status on `/connect`) and reconnect any that do not. To remove a single organisation's connection by hand: Xero, Settings, Connected apps.

## Tools

All tools take `account` (the label). Money is a decimal string (`"1150.00"`) with the record's `currency`; dates are
`YYYY-MM-DD` (Xero's `/Date(…)/` values are converted). Bank account numbers, tax numbers and company registration
numbers are shown as the last 4 characters only (`••••3400`).

| Tool | Level | What it does |
|---|---|---|
| `xero_organisation` | read | Name, legal name, country, base currency, financial year end, tax basis, lock date |
| `xero_accounts` | read | Chart of accounts by type or class (archived on request) |
| `xero_contacts` | read | Customers and suppliers by search terms, with outstanding and overdue balances |
| `xero_invoices` | read | Sales invoices by status, contact, invoice date, due date, changed since |
| `xero_bills` | read | Bills (purchase invoices) with the same filters |
| `xero_invoice` | read | One invoice or bill by id or number, with line items, payments and credit notes |
| `xero_payments` | read | Payments received or made, by date |
| `xero_bank_accounts` | read | Bank accounts (code, name, currency) |
| `xero_bank_transactions` | read | Spend, receive and transfer transactions by bank account, type and date |
| `xero_credit_notes` | read | Sales and purchase credit notes with remaining credit |
| `xero_report` | read | `profit_and_loss`, `balance_sheet`, `bank_summary`, `aged_receivables`, `aged_payables` as flat tables |

Reports: Xero's nested rows are flattened into `columns` plus `rows` of `{section, label, values, kind}`, with
`kind: "total"` for subtotals. Xero's aged reports are per contact; with `contactId`, `xero_report` returns Xero's own
report, without one it returns a summary by contact and currency computed from the outstanding approved invoices or
bills (buckets current, 1–30, 31–60, 61–90, over 90 days past due, as at `date`; at most 1,000 items, `complete` says
whether all were read).

Lists return at most 100 items per call (`limit`) with `page`, `total`, `hasMore` and `nextPage`. `modifiedSince` is
sent as `If-Modified-Since`.

## Details

- Only `https://api.xero.com` is reached by the tools (Accounting API under `/api.xro/2.0`, tenants from
  `/connections`), with `Xero-tenant-id`, `Accept: application/json` and a generic User-Agent. The token endpoint is
  `https://identity.xero.com/connect/token` (Basic client authentication, PKCE S256).
- Access tokens last 30 minutes. Refresh tokens rotate on every use and expire after 60 days without use; Crossdrive
  stores the new one at once (compare-and-set), so a label used at least every two months keeps working. If it
  lapses, tools say "reconnect this label on /connect".
- Rate limits are per organisation: 60 calls a minute, 5,000 a day, 5 at a time (plus 10,000 a minute across the
  app). A minute-limit 429 is retried honouring `Retry-After`; the daily limit (`X-Rate-Limit-Problem: day`)
  and any wait over 20 seconds are not retried: the error names the limit and when to try again.
- Errors: 401 → reconnect the label; 403 → names the scope the call needs (or the connection was removed); 404 →
  check the id.

## Not included

Creating or changing any record (invoices, bills, contacts, payments, journals), approving, voiding, emailing,
attachments, bank feeds, payroll, and the Xero Files, Assets, Projects and Payroll APIs.
