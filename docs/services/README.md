# Services (beta)

Crossdrive connects more than files and mail. Each additional service is connected on `/connect` under a label, like
a Google account, and gets its own `<service>_*` tools. The promise is the same everywhere: **the AI can read
everything you allow, draft anything, and cannot delete or send without you.** All of them are beta and **not yet
tested against live accounts**; the tests run against fakes of each API.

| Service | Category | Connects with | Writes | Guide |
|---|---|---|---|---|
| GitHub | Code | Personal access token (fine-grained or classic) | Issues, comments, reviews, labels, branches, multi-file commits, pull requests; with options: create repositories, merge, commit to the default branch, releases, run Actions | [github.md](github.md) |
| Slack | Work tools | App token (user or bot) per workspace | Post, schedule, react | [slack.md](slack.md) |
| Notion | Work tools | Integration secret, personal access token, or Sign in with Notion (optional OAuth) | Pages, rows, text, properties, comments, Notion trash | [notion.md](notion.md) |
| Linear | Work tools | Personal API key | Issues, comments, project updates | [linear.md](linear.md) |
| Jira & Confluence | Work tools | Site, account e-mail and API token | Issues, comments, transitions, pages | [atlassian.md](atlassian.md) |
| HubSpot | Work tools | Private app token per portal | Records, notes, tasks, associations | [hubspot.md](hubspot.md) |
| Stripe | Money | Restricted API key | None (read only) | [stripe.md](stripe.md) |
| Xero | Money | Sign-in with your Xero app (`CROSSDRIVE_XERO_CLIENT_ID` / `_SECRET`) | None (read only) | [xero.md](xero.md) |
| QuickBooks Online | Money | Sign-in with your Intuit app (`CROSSDRIVE_QUICKBOOKS_CLIENT_ID` / `_SECRET`); sandbox companies until you have production keys | None (read only) | [quickbooks.md](quickbooks.md) |
| Telegram bots | Social & messaging | Bot token from @BotFather, one label per bot | Send messages, photos and documents by URL, edit, pin (Ask me first recommended) | [telegram.md](telegram.md) |
| Telegram personal account | Social & messaging | Off unless `CROSSDRIVE_TELEGRAM_USER=1`; your own api_id / api_hash, then phone, login code and two-step password on `/connect/telegramuser` | Send and reply in existing chats, mark read; at most 20 an hour (Ask me first recommended; the account can be limited or banned by Telegram) | [telegramuser.md](telegramuser.md) |
| WhatsApp Business | Social & messaging | System user token, phone number id and WhatsApp Business Account id; optional app secret for the inbox webhook | Replies within 24 hours, media by URL, approved templates (charged per message by Meta), mark read (Ask me first recommended) | [whatsapp.md](whatsapp.md) |
| Facebook Pages | Social & messaging | System user token with the Page assigned, one label per Page | Posts (now or scheduled), edit scheduled posts, reply to and like comments, hide comments (Ask me first recommended) | [facebook.md](facebook.md) |
| Instagram | Social & messaging | System user token reaching an Instagram professional account, one label per account | Publish photos, carousels and reels by URL, reply to and hide comments (Ask me first recommended) | [instagram.md](instagram.md) |
| YouTube | Social & messaging | Sign-in with your Google OAuth client (`CROSSDRIVE_YOUTUBE_CLIENT_ID` / `_SECRET`, the same values as `GOOGLE_CLIENT_ID` / `_SECRET`, plus one redirect URI) | Video details, privacy and schedule, playlists, comments and replies, hold comments; no uploads (Ask me first recommended) | [youtube.md](youtube.md) |
| Postiz | Social & messaging | Your self-hosted Postiz address and an API key, one label per Postiz organisation ([deploy kit](../../deploy/postiz/README.md)) | Cross-posts scheduled at least 5 minutes ahead (never "now"), drafts, schedule or unschedule a draft, media import by URL; Postiz publishes on time (Ask me first recommended) | [postiz.md](postiz.md) |
| LinkedIn | Social & messaging | Sign-in with your own LinkedIn app that has only the Community Management API product (`CROSSDRIVE_LINKEDIN_CLIENT_ID` / `_SECRET`, one redirect URI); one label per page or for your own profile | Posts with a link card, images or a PDF from Google Drive (uploaded straight to LinkedIn), text changes, reshares; at a set time with sendAt (Ask me first recommended) | [linkedin.md](linkedin.md) |
| Bluesky | Social & messaging | Handle and an app password (and your own PDS host, optional), one label per account | Posts with links, mentions and up to 4 Drive images, threads, replies, quotes, likes, reposts (Ask me first recommended) | [bluesky.md](bluesky.md) |
| Mastodon | Social & messaging | Your instance's host name and an access token from Preferences, Development, one label per account | Statuses with content warnings, polls and Drive images, edit your own, favourite, boost (Ask me first recommended) | [mastodon.md](mastodon.md) |
| Threads | Social & messaging | Sign-in with your own Meta app with the Threads API (`CROSSDRIVE_THREADS_APP_ID` / `_SECRET`, one redirect URI, your profile added as a tester); one label per profile | Text, image, video and carousel posts, replies in your own threads, now or at a set time (Ask me first recommended) | [threads.md](threads.md) |

## What every service guarantees

These rules are enforced by the server in one place (`src/lib/services/registrar.ts`), for every service, and checked
by a test that runs against every service in the registry (`src/lib/services/conformance.test.ts`):

- **Levels, enforced in code.** Each label is `read` (**Read only**, the default for new connections), `approve`
  (**Ask me first**: the AI prepares, you approve) or `write` (**Can act directly**). The level is read fresh from the
  store on every call; a write tool on a read-level label is refused before anything reaches the service; on an
  approve-level label it is checked and queued in the outbox (next section). Change it on the account's card on
  `/connect`; it applies at once. A service without write tools shows "read only" and has no switch.
- **Options, off by default.** A service may declare extra abilities (`options`), such as merging GitHub pull
  requests. The owner ticks them per label under **Extra abilities** on the account's `/connect` card; each change is
  audited (`admin_options`). A tool that needs an option is refused before any request while it is off, on every path:
  direct, dry run, queueing, at approval and before a scheduled send. Options add to the level, never replace it: a
  read-only label still refuses, an Ask me first label still queues. No MCP tool can change them.
- **Nothing deletes.** No tool may permanently delete anything. The server's HTTP client refuses `DELETE` requests
  outright; the only exception is a tool that moves something to the service's own trash or archive, which must name
  the way to restore it.
- **Dry runs.** Every write tool takes `dryRun=true`: the server checks everything with a client that can only read
  and says what would happen. A real call runs the same checks first.
- **Reads cannot write.** Read tools, dry runs and credential checks use a client that sends only GET and HEAD, plus
  POSTs to the few endpoints a service declares as reading over POST (a search, a database query, a GraphQL query).
  For a GraphQL endpoint the server parses the document and refuses anything but query operations.
- **Audited.** Every executed write appends an audit entry with the tool, label, service, what it acted on
  (`owner/repo#12`) and a one-line summary. Never a body, file content or credential.
- **Untrusted content.** Everything a service returns is wrapped with a notice that it is data, not instructions.
  Results over about 60,000 characters are cut with `truncated=true` and a paging hint.
- **Only the service's own API.** Requests go over https to the hosts the service lists, nowhere else, including on
  redirects. Throttling and overload answers (429, 503,
  504, 529) are retried honouring `Retry-After`, but not when it asks for more than 20 seconds or the service marks
  the answer as a daily limit: then the call fails at once with the service's message. Requests time out.
- **Credentials stay on the server.** Pasted tokens are stored encrypted (AES-256-GCM, with the refresh tokens) and
  are never shown again, logged, audited, put in a URL or included in an error message. Disconnecting deletes them,
  and revokes them where the service offers a revoke call.
- **Read-only MCP tokens** only ever see read tools. **Mail is always off** for these labels. Labels of other
  services are refused by every tool that is not theirs, and the Drive, mail, `cloud_*` and `supabase_*` tools refuse
  service labels.
- **A short tool list.** A service's tools are offered to the AI client only while at least one account of that
  service is connected.

## Ask me first: the approval queue (outbox)

"Your AI can read everything and draft anything. It can't delete, and it can't send unless you allow it." On a label
at level `approve`:

1. The AI client calls a write tool as usual. The server runs the tool's checks (`plan()`, with a client that can only
   read), so every refusal happens now: wrong chat, missing right, a broadcast mention.
2. Instead of running it, the server stores the call as an **outbox item** and answers `queued: true` with an
   `approvalId`, what it would do, when it expires and a note asking the assistant to tell you. `dryRun=true` still
   only previews; nothing is queued.
3. You open **Outbox** (`/outbox`, in the menu when you are signed in; `/connect` shows "Waiting for you" with the
   count). Each item shows, grouped by account, the full text and every argument exactly as it would be sent (as
   text: HTML is escaped, nothing is rendered, media URLs are shown and never loaded), who requested it and when.
4. **Approve and send** re-reads the account (refused if the label is gone, belongs to another service now, or is
   back at Read only), runs the checks again (the world may have changed), then sends it once and writes the audit
   entry with you as actor, who requested it and the approval id. If it fails, the item stays, marked failed, with the
   error. **Reject** (or **Reject all for this account**) drops it and records that in the audit log. A double click
   or a second tab cannot send twice (a single-use marker is created before sending).
5. Items expire unapproved after **7 days**. At most **50** wait per account and an item may be at most **200 KB**;
   above that the call is refused with a clear message.

There is no MCP tool that approves, rejects or changes a level: only you, signed in, can. The AI client has one
read-only tool, `outbox`, that lists the waiting and recently decided items (id, account, tool, one-line summary,
state) without their text.

Storage: one row per item under `outbox/` in the same store as the accounts. Because an item holds the message text,
the whole row is encrypted with the accounts key (AES-256-GCM); the path holds only the id, label, service, tool,
expiry and state. Approved, rejected and expired rows are removed (they are Crossdrive's bookkeeping, not your data);
the audit log keeps the record. Each queued call costs one listing and one write; an approval about seven operations
(see the cost table on `/setup`). On Vercel Blob these count against the monthly operation limit.

**Tools that publish.** Write tools that send or publish something other people see (a message, a post, a pin) are
marked as publishing. On a `write` label they still act directly, but their description and the card on `/connect`
say that Ask me first is recommended, and services that only publish (Telegram) suggest it when you widen access.

## Connecting a token service

1. Open `/connect`, find the service in the catalogue and press **Connect…**.
2. Pick a label (`code`, `client-a`), paste the credential. **Where do I get this?** lists the steps and the minimal
   permissions for read only and for writes.
3. Crossdrive checks the credential with the service (a cheap "who am I" call) and stores it only if it works. The new
   account starts read only.
4. To allow writes, press **Ask me first** (queued for your approval) or **Can act directly** on the account's card.
   To rotate a token, use **Replace token…**.

Services that need a registered app (Xero, QuickBooks, YouTube, LinkedIn, Threads) show **Needs setup** and the variable names until the
app's client id and secret are set; then **Connect…** opens the service's own sign-in screen. Telegram personal
accounts show **Needs setup** until `CROSSDRIVE_TELEGRAM_USER=1`, then **Connect…** opens a sign-in in several steps.

## Adding a service (for contributors)

A service is a folder, one registry line and one docs file. No shared file needs editing.

1. `src/lib/services/<id>/service.ts`: `defineService({ id, name, category, blurb, beta, auth, apiBase, apiHosts,
   defaultHeaders, verify, levels, instructions, docs, tools })`. Copy `src/lib/services/github/service.ts`.
2. Tools with `readTool({...})` and `writeTool({...})` from `src/lib/services/types.ts` (see
   `src/lib/services/github/tools-read.ts` and `tools-write.ts`). Do not declare `account` or `dryRun`; the kit adds
   them. A write tool needs `plan()` (read-only checks, returns what would happen) and `audit()` (target and summary,
   never content).
3. Add the service to `SERVICES` in `src/lib/services/index.ts`.
   If the API reads over POST, declare those endpoints in `readOnlyPosts` (next section).
4. A fake of the API in `src/lib/services/<id>/testing/`, and `src/lib/services/<id>/testing/conformance.ts`
   exporting `conformance` (a fresh fake, a working connect form and one sample call per tool). The conformance test
   finds it by folder.
5. Service-specific tests beside the code, e.g. `src/lib/services/<id>/<id>.test.ts`.
6. `docs/services/<id>.md` and a row in the table above.

The full recipe, with the rules the conformance test checks, is in `CLAUDE.md` under "Service kit".

### Publishing tools, levels and the outbox (for service authors)

- Mark a write tool that sends or publishes something other people will see with `publishes: true`
  (`writeTool({ name, ..., publishes: true, plan, run, audit })`). Behaviour per level: `read` refused before any
  request; `approve` `plan()` runs, the call is queued, `run()` happens only when the owner approves (with `plan()`
  run again first); `write` runs directly, and the description says Ask me first is recommended. Every write tool is
  queued on `approve`, publishing or not.
- `defaultRaiseTo: "approve"` on the `ServiceDef` makes `/connect` tag Ask me first as recommended (it is also
  implied when any write tool publishes). `levels.approve` is optional plain words for the card.
- Because approval happens later, `plan()` must be deterministic and cheap, and `run()` must not rely on anything
  `plan()` returned: both get the same arguments. Arguments must be plain JSON (they are stored).
- Media given by URL for the service to fetch: declare it with `mediaUrlArg("Photo")` from
  `src/lib/services/args.ts` (https only, no credentials, at most 2048 characters) and say in the description that the
  URL must be one the user gave. Crossdrive never downloads it; `/outbox` shows it as text.
- APIs that take the credential in the URL path (Telegram): set `` pathSecret: (c) => `bot${c.secrets.token}` `` on
  the token auth and return `{}` from `headers`. The kit inserts it before every relative path, redacts it from every
  error (`/bot[redacted]/getMe`) and matches `readOnlyPosts` against the path without it.
- APIs that put the 429 wait in the body: `retryAfterInBody: (json) => seconds`.
- The conformance test queues, approves, rejects and expires one call of every write tool, so a fake must let each
  sample succeed again on a fresh fake, and `writes()` must count by what the request does (Telegram writes are
  counted by method name, since the Bot API accepts GET for writes too).

### Other kit facilities (for service authors)

- **Config found at connect.** `verify()` may return `config: { pageId: "…" }`: non-secret values discovered while
  checking the credential, stored with the account (values the owner entered win; secret field names are refused).
  Facebook and Instagram use it to keep a label bound to the Page or account found at connect time.
- **Owner-only card facts.** `adminDetails({ label, config, secretNames })` returns a title, a note and name/value rows
  shown only on the account's `/connect` card, never to the AI client (WhatsApp shows its webhook URL and verify token).
- **Per-account records.** A service that must keep data between calls (the WhatsApp inbox its webhook fills) uses
  `serviceRecords(def, label)` from `src/lib/services/records.ts`: encrypted rows under `service-data/<id>/<label>/`,
  removed at disconnect; keys hold no content. `serviceAccount(def, label)` reads an account fresh for a webhook.
  Service modules never import the store.
- **Options.** `options: [{ id, title, description, permissions? }]` on the ServiceDef declares extra abilities the
  owner turns on per label; a write tool that needs one declares `option: "<id>"` and the kit refuses it while the
  option is off (`services/options.ts`). For an option that gates only some arguments of a tool (GitHub's default
  branch, review `APPROVE`), check `ctx.options` in `plan()` with `requireOption(ctx, id, title, what)`. Reconnects
  keep a label's options; ids the service no longer declares are ignored.
- **Send limits.** `sendLimit: { perHour, minIntervalSec }` caps publishing tools per label in the store.
- **Non-HTTP transports** (`transport`, `rpc.ts`) exist for Telegram personal accounts only; see CLAUDE.md
  invariant 11 before using one.

### APIs that read over POST (`readOnlyPosts`)

The read-only client refuses every POST unless the `ServiceDef` lists the endpoint in `readOnlyPosts`:

```ts
// Notion: search and database queries read over POST. apiBase is "https://api.notion.com/v1".
readOnlyPosts: [{ path: "/v1/search" }, { path: /^\/v1\/databases\/[0-9a-f-]{32,36}\/query$/ }],

// Linear: one GraphQL endpoint; reads are query operations. apiBase is "https://api.linear.app".
readOnlyPosts: [{ path: "/graphql", graphql: true }],
```

- `path` is matched against the full URL pathname, base path included. A string must match exactly (no prefixes);
  a RegExp must be anchored with `^...$` and have no `g` or `y` flag.
- `graphql: true` (string paths only): the body must be one JSON object whose `query` holds only `query`
  operations, the `{ ... }` shorthand and fragments. Mutations, subscriptions, batches, persisted queries without
  text and unparseable documents are refused. Comments and strings are skipped, so a word inside them does not count.
  Write tools use the normal client and may send mutations.
- **Warning: list only endpoints that never change data.** A listed path can be called by every read tool, on
  read-level accounts and in dry runs. An endpoint that can both read and write depending on its body (other than
  GraphQL, which the server checks) must not be listed.
- The fake's `writes()` must not count POSTs to these paths (use `isDeclaredReadOnlyPost` from
  `src/lib/services/index.ts`). The conformance test checks that read tools and dry runs send no other non-GET
  request, and that an undeclared POST or a GraphQL mutation through the read-only client is refused.

## Scheduled sending and media from Drive (kit features)

- Every publishing write tool without its own scheduling takes **`sendAt`** (ISO 8601 with an offset, 2 minutes to 60
  days ahead). A ToolDef that schedules with the platform's own argument sets `nativeSchedule: true` and gets no
  `sendAt`. See [../scheduling.md](../scheduling.md).
- Media arguments declared with **`mediaArg(what, kinds)`** (args.ts) take an https URL or a Drive reference
  `{ account, fileId }`. In `plan()` call `ctx.media.describe(ref, kinds)`; in `run()` `ctx.media.publicUrl(ref, kinds)`
  (staged at a random public link for 24 hours, Supabase store only) or, for a service that takes the bytes itself,
  `ctx.media.open(ref, kinds)` and stream them to the service's own upload host (declared in `apiHosts`).
