# Launch news sign-up

An optional, consent-based e-mail sign-up on the home page, for an operator who wants to tell interested people about
releases and product news. **Off by default.** Self-hosted instances never show the form or collect anything unless
their operator turns it on.

## Turn it on

1. Use a persistent store (Supabase or Vercel Blob; see [setup-supabase.md](setup-supabase.md)). On the in-memory
   store the form says sign-up is unavailable, because consent records would be lost on restart.
2. Set `CROSSDRIVE_SIGNUP=on` and redeploy. Set `CROSSDRIVE_OPERATOR` and `CROSSDRIVE_CONTACT` too: the privacy page
   names them as the people to contact.
3. Check that `CROSSDRIVE_BASE_URL` is the address people use, or set up a public website (below). The form only
   accepts posts whose `Origin` is that address or the public site's, so a form opened on any other domain of the same
   deployment is refused.

While it is off, `/api/signup`, `/unsubscribe`, `/signups` and `/signups/export` answer 404 and the home page has no
form.

## Public website on a second domain

`CROSSDRIVE_PUBLIC_SITE` turns a second domain of the same deployment into the product's public website, without
touching the instance: `CROSSDRIVE_BASE_URL` stays the OAuth issuer, the Google redirect URIs and the MCP address.

1. Add the domain to the Vercel project (Settings, Domains), for example `crossdrive.example.com`, and point its DNS
   record at Vercel as the dashboard says.
2. Set `CROSSDRIVE_PUBLIC_SITE=https://crossdrive.example.com` (an https origin: no path, query or trailing path) and
   redeploy. A malformed value, or one with the same host as the base URL, turns the public site off and shows a
   warning on `/setup`, `/connect` and `/health`.

Requests are told apart by their `Host` header, which Vercel sets to the domain the visitor used. On the public host:

- The home page shows the hero with "Self-host it (GitHub)" and "Get news", then the sign-up form (when
  `CROSSDRIVE_SIGNUP=on`), then "See it", screenshots of a demo instance (`public/screenshots/`, demo data only), then
  the usual product sections. Nothing on it shows the instance's setup or connect links or its MCP endpoint, and its
  canonical URL is the public site.
- `/`, `/privacy`, `/terms`, `/unsubscribe`, `POST /api/signup` and static files are served as usual.
- Every owner, admin and API route redirects (307, same path and query) to the base URL: `/connect*`, `/outbox*`,
  `/upload*`, `/stats*`, `/signups*`, `/setup`, `/health`, `/oauth/*`, `/.well-known/*` and `/api/stats*`.
  `/api/mcp`, the cron routes and the WhatsApp hook stay outside the middleware (so MCP requests make no extra
  function call); they need a bearer, secret or signature on either host.
- A sign-up posted from the public site goes back to the public site (`/?signup=...#news`); one posted from the base
  URL goes back there. No other origin is accepted. Unsubscribe links in the export use the base URL.

## What people see

A "Get Crossdrive news" section (`/#news`) with an email field, an unticked box that must be ticked ("Email me
Crossdrive release news and occasional product updates. Unsubscribe any time."; when `CROSSDRIVE_OPERATOR` is set, it
reads "Email me Crossdrive release news and occasional product updates, including invitations to try other tools from
<operator>. Unsubscribe any time.", so an operator who builds more than Crossdrive can invite the list to try those,
under consent that names it) and a link to the privacy page, which
gains a "Product news sign-up" section describing what is kept, why, the legal basis (consent), retention and how to
unsubscribe. The form is plain HTML: no scripts, no cookies, no tracking pixels. Links can carry `?utm_source=...`;
that short campaign name is kept as the row's `source`.

The answer is the same whether an address is new or already on the list, so the form cannot be used to find out who
signed up.

## What is stored

One row per address at `signup/<HMAC of the address>`, encrypted with `CROSSDRIVE_ENC_KEY` (AES-256-GCM):

| Field | Meaning |
|---|---|
| `email` | The address, trimmed and lower-cased (removed at unsubscribe) |
| `consentText`, `consentVersion` | The exact wording agreed to and its version |
| `source` | Optional campaign name from `utm_source` |
| `createdAt`, `consentedAt` | First sign-up and latest consent |
| `unsubscribedAt` | Set at unsubscribe |

Abuse limits: 5 attempts per client per hour and 500 new sign-ups a day. The client's IP address is never stored; only
an HMAC of it is kept with a count for the current hour (`signup-rate/`), plus a daily counter (`signup-cap/`).
Addresses are never written to logs or the audit log, and no MCP tool can read the list.

## Unsubscribe

Every exported row carries its own link, `/unsubscribe?t=<token>` (a signed token naming the row's hash, never the
address; valid for five years; rotating `CROSSDRIVE_JWT_SECRET` invalidates old links). Opening the link shows a
confirm button, so link scanners in mail filters do not unsubscribe anyone. A `POST` to the same URL with the body
`List-Unsubscribe=One-Click` unsubscribes at once ([RFC 8058](https://www.rfc-editor.org/rfc/rfc8058) one-click, as
Gmail and Yahoo ask of bulk senders).

Unsubscribing removes the address and keeps the row as an anonymised suppression record (the hash and dates), so the
address is not added back without a fresh, ticked consent. Repeating it changes nothing.

## Export and sending

Sign in on `/connect`, then open `/signups`: counts of active, unsubscribed and new in the last 7 days, and **Download
CSV** (`/signups/export`, owner session required). The CSV has the columns `email`, `createdAt`, `source`,
`unsubscribeUrl` and `consentVersion`, active subscribers only. Cells that start with `=`, `+`, `-` or `@` get a leading `'` so a
spreadsheet never runs them as formulas.

To send with `mail_merge`, import the CSV into a Google Sheet and use it as the `sheet` source. Put the unsubscribe link
in every message, and say who is sending and why the reader gets it:

```text
subject: Crossdrive 1.12 is out
body: ...release notes...

You get this because you signed up for Crossdrive news at crossdrive.example.com.
Unsubscribe: {{unsubscribeUrl}}
```

Export a fresh CSV before each send so people who unsubscribed since are left out. Keep within the daily cap
(`CROSSDRIVE_MERGE_DAILY_CAP`) and your mail provider's limits; `deliver: "draft"` and `dryRun` let you check the
first messages before anything is sent.

### Consent versions

Each row stores the exact wording the person agreed to and its version. `2026-12-18` covered Crossdrive news only;
`2026-12-20` adds invitations to try the operator's other tools when `CROSSDRIVE_OPERATOR` is set. Before inviting
people to try something other than Crossdrive, filter the export by `consentVersion` (`2026-12-20` or later, signed while `CROSSDRIVE_OPERATOR` was set).

