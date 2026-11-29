# Services (beta)

Crossdrive connects more than files and mail. Each additional service is connected on `/connect` under a label, like
a Google account, and gets its own `<service>_*` tools. The promise is the same everywhere: **the AI can read
everything you allow, draft anything, and cannot delete or send without you.** All of them are beta and **not yet
tested against live accounts**; the tests run against fakes of each API.

| Service | Category | Connects with | Writes | Guide |
|---|---|---|---|---|
| GitHub | Code | Personal access token (fine-grained or classic) | Issues, comments, branches, files on non-default branches, draft pull requests | [github.md](github.md) |
| Slack | Work tools | App token (user or bot) per workspace | Post, schedule, react | [slack.md](slack.md) |
| Notion | Work tools | Internal integration secret | Pages, rows, text, properties, comments, Notion trash | [notion.md](notion.md) |
| Linear | Work tools | Personal API key | Issues, comments, project updates | [linear.md](linear.md) |
| Jira & Confluence | Work tools | Site, account e-mail and API token | Issues, comments, transitions, pages | [atlassian.md](atlassian.md) |
| HubSpot | Work tools | Private app token per portal | Records, notes, tasks, associations | [hubspot.md](hubspot.md) |
| Stripe | Money | Restricted API key | None (read only) | [stripe.md](stripe.md) |
| Xero | Money | Sign-in with your Xero app (`CROSSDRIVE_XERO_CLIENT_ID` / `_SECRET`) | None (read only) | [xero.md](xero.md) |
| QuickBooks Online | Money | Sign-in with your Intuit app (`CROSSDRIVE_QUICKBOOKS_CLIENT_ID` / `_SECRET`); sandbox companies until you have production keys | None (read only) | [quickbooks.md](quickbooks.md) |

## What every service guarantees

These rules are enforced by the server in one place (`src/lib/services/registrar.ts`), for every service, and checked
by a test that runs against every service in the registry (`src/lib/services/conformance.test.ts`):

- **Levels, enforced in code.** Each label is `read` (the default for new connections) or `write`. The level is read
  fresh from the store on every call; a write tool on a read-level label is refused before anything reaches the
  service. Change it on the account's card on `/connect`; it applies at once.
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

## Connecting a token service

1. Open `/connect`, find the service in the catalogue and press **Connect…**.
2. Pick a label (`code`, `client-a`), paste the credential. **Where do I get this?** lists the steps and the minimal
   permissions for read only and for writes.
3. Crossdrive checks the credential with the service (a cheap "who am I" call) and stores it only if it works. The new
   account starts read only.
4. To allow writes, press **Read and write** on the account's card. To rotate a token, use **Replace token…**.

Services that need a registered app (Xero, QuickBooks) show **Needs setup** and the variable names until the app's
client id and secret are set; then **Connect…** opens the service's own sign-in screen.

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
