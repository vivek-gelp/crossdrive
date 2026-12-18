# Launch news sign-up

An optional, consent-based e-mail sign-up on the home page, for an operator who wants to tell interested people about
releases and product news. **Off by default.** Self-hosted instances never show the form or collect anything unless
their operator turns it on.

## Turn it on

1. Use a persistent store (Supabase or Vercel Blob; see [setup-supabase.md](setup-supabase.md)). On the in-memory
   store the form says sign-up is unavailable, because consent records would be lost on restart.
2. Set `CROSSDRIVE_SIGNUP=on` and redeploy. Set `CROSSDRIVE_OPERATOR` and `CROSSDRIVE_CONTACT` too: the privacy page
   names them as the people to contact.
3. Check that `CROSSDRIVE_BASE_URL` is the address people use. The form only accepts posts whose `Origin` is that
   address, so a form opened on another domain of the same deployment is refused.

While it is off, `/api/signup`, `/unsubscribe`, `/signups` and `/signups/export` answer 404 and the home page has no
form.

## What people see

A "Get Crossdrive news" section (`/#news`) with an email field, an unticked box that must be ticked ("Email me
Crossdrive release news and occasional product updates. Unsubscribe any time.") and a link to the privacy page, which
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
`unsubscribeUrl`, active subscribers only. Cells that start with `=`, `+`, `-` or `@` get a leading `'` so a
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
