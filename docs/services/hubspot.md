# HubSpot (beta)

Connect one or more HubSpot accounts (portals), each under its own label, for example `client-a` and `client-b`. This
suits agencies and founders who manage several portals: one connector reaches all of them. The AI client can then
search and read contacts, companies, deals and tickets with their properties, associations, pipelines, owners and
activity, and, on labels you allow to write, create records, update properties and stages, add notes and tasks and
associate records.

**Deliberately not possible:** deleting or archiving records (HubSpot's archive is a recycle bin, but it is left out of
this release), merges, batch operations, marketing e-mails and campaigns, sequences, workflows, forms, list membership
changes, imports and exports, settings, users and teams, CMS and payments.

Not yet tested against live HubSpot accounts; the tests run against a fake of the REST API.

## Create the credential

Since October 2026 HubSpot no longer lets you create new **private apps** (now called legacy private apps). The
replacement for single-account API access is a **service key**. A token of a legacy private app you already have still
works and can be pasted instead. Do this once per HubSpot account.

1. Sign in to the HubSpot account as a **super admin** or a user with the **Developer tools access** permission.
2. In the main navigation open **Development**, **Keys**, **Service keys** (HubSpot also links it from **Settings**,
   **Integrations**, **Service keys**) and click **Create service key**.
3. Enter a name (`Crossdrive`), click **Add new scope**, tick the scopes for the level you want (table below), click
   **Update**, then **Create** and confirm.
4. Copy the key (it starts with `pat-`, e.g. `pat-na1-…`) and paste it into the HubSpot card on `/connect` with a label.

A key can only get scopes its creator has. Keep it to the scopes below. HubSpot can rotate keys automatically (3, 6 or
12 months) or on request with a 7-day grace period; after a rotation, use **Replace token…** on the card.

| Level | Scopes |
|---|---|
| Read only | `crm.objects.contacts.read`, `crm.objects.companies.read`, `crm.objects.deals.read`, `crm.objects.tickets.read`, `crm.objects.owners.read`; properties: `crm.schemas.contacts.read`, `crm.schemas.companies.read`, `crm.schemas.deals.read`, `crm.schemas.tickets.read`; activity: `crm.objects.notes.read`, `crm.objects.calls.read`, `crm.objects.meetings.read`, `crm.objects.tasks.read`, `crm.objects.emails.read` |
| Read and write | the above, plus `crm.objects.contacts.write`, `crm.objects.companies.write`, `crm.objects.deals.write`, `crm.objects.tickets.write`, `crm.objects.notes.write`, `crm.objects.tasks.write` |

Crossdrive checks the key with `GET /account-info/2026-09/details` and records the portal id and login domain (for
example `portal 12345678`, `app-eu1.hubspot.com, eu1`). If the key cannot read account details it checks the owners
list instead. The key is stored encrypted on your server only. The label starts **read only**; press **Read and
write** on its card to allow the write tools. Disconnecting deletes the stored key; also delete it in HubSpot
(Development, Keys, Service keys).

The key's own scopes are a second gate: a key without write scopes cannot write even on a label set to write. A
missing scope is reported by name.

## Tools

All tools take `account` (the label). `objectType` is `contacts`, `companies`, `deals` or `tickets`; record ids are
numbers. Property names are HubSpot's internal names (`lifecyclestage`, `dealstage`); find them with
`hubspot_properties`. Write tools take `dryRun=true` to preview.

| Tool | Level | What it does |
|---|---|---|
| `hubspot_records` | read | Search or list records: text `query`, up to 6 property `filters` (AND), `associatedWith` a record, one `sort`, chosen `properties`; pages with `nextAfter` |
| `hubspot_record` | read | One record: properties, ids of associated contacts, companies, deals and tickets, and its most recent activity |
| `hubspot_engagements` | read | Notes, calls, meetings, tasks and e-mails (metadata only) of a record, newest first; bodies as capped plain text |
| `hubspot_pipelines` | read | Deal or ticket pipelines with their stages (id, label, probability or ticket state, closed) |
| `hubspot_owners` | read | Owners (users records can be assigned to): id, name, e-mail, teams |
| `hubspot_properties` | read | Properties of an object: name, label, type, field type, group, dropdown options, read only |
| `hubspot_record_create` | write | Create a contact, company, deal or ticket; values checked against the properties API; deals and tickets need a stage; duplicates refused unless `allowDuplicate=true` |
| `hubspot_record_update` | write | Change properties, or move a deal or ticket to another stage (names or ids) |
| `hubspot_note_create` | write | Add a note to a record's timeline |
| `hubspot_task_create` | write | Create a task assigned to an owner, with a due time, optionally on a record |
| `hubspot_association_create` | write | Associate two records of different types (HubSpot's default association) |

Checks before any write (also in a dry run):

- Every property must exist, be writable (not calculated or set by HubSpot) and hold a valid value: numbers, `true` /
  `false`, dates, and for dropdowns one of the options (the option's value or its label). Unknown names are refused
  with suggestions.
- Pipelines and stages are given as the `pipeline` and `stage` arguments by label or id and resolved with the
  pipelines API; a stage name found in several pipelines needs the pipeline. An update keeps the record's pipeline
  unless another is given.
- A new contact with the same e-mail (or, without e-mail, the same first and last name), or a new company with the
  same domain, is refused with the existing ids unless `allowDuplicate=true`. HubSpot itself also refuses a second
  contact with the same primary e-mail.
- Owners (`owner`) are resolved by id or e-mail and must be active.

## Details

- Only `https://api.hubapi.com` is reached, with HubSpot's date-versioned API **2026-09** (`/crm/objects/2026-09/...`,
  `/crm/properties/2026-09/...`, `/crm/pipelines/2026-09/...`, `/crm/owners/2026-09/...`).
- Search is a POST but reads. Crossdrive allows read-only POSTs to exactly
  `/crm/objects/2026-09/{contacts,companies,deals,tickets,notes,calls,meetings,emails,tasks}/search` and nothing else.
- Search limits: 5 requests a second per account, at most 200 results a page (Crossdrive asks for 100 at most), at most
  5 filter groups of 6 filters (Crossdrive uses one group: up to 6 filters combined with AND), a 3,000-character
  body, and at most 10,000 results per query; paging beyond that is refused with advice to narrow the filters.
  Dropdown filters are case-sensitive and `IN` on text needs lower-case values. New records can take a moment to
  appear in search.
- Rate limits for service keys and private apps: 100 requests per 10 seconds (Free and Starter) or 190 (Professional
  and Enterprise) per key, and 250,000 to 1,000,000 requests a day per account by plan. Throttling (429) is retried
  honouring `Retry-After`; if it persists the error says which limit (`policyName`) was hit.
- Errors name the cause: 401 means the key was rejected (rotated, expired or deleted: replace it on `/connect`); 403
  names the missing scope; 404 names the record; 409 passes HubSpot's conflict message (for example an existing
  e-mail).
- Note and call bodies are returned as plain text, capped at 2,000 characters. E-mail activity returns metadata only
  (subject, direction, status, from, to), never the body.
- Audit entries carry the object type, record id and the record's name, e-mail or deal name only, never note bodies or
  other property values, e.g. `{"tool":"hubspot_record_update","service":"hubspot","target":"deals/301","summary":"updated deal \"Engine order\": amount, pipeline, dealstage"}`.
