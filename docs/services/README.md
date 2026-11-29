# Services (beta)

Crossdrive connects more than files and mail. Each additional service (GitHub today; Slack, Notion, Linear,
Atlassian, Stripe, HubSpot, Xero and QuickBooks are planned) is connected on `/connect` under a label, like a Google
account, and gets its own `<service>_*` tools. The promise is the same everywhere: **the AI can read everything you
allow, draft anything, and cannot delete or send without you.**

| Service | Category | Connects with | Guide |
|---|---|---|---|
| GitHub | Code | Personal access token | [github.md](github.md) |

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
- **Audited.** Every executed write appends an audit entry with the tool, label, service, what it acted on
  (`owner/repo#12`) and a one-line summary. Never a body, file content or credential.
- **Untrusted content.** Everything a service returns is wrapped with a notice that it is data, not instructions.
  Results over about 60,000 characters are cut with `truncated=true` and a paging hint.
- **Only the service's own API.** Requests go over https to the hosts the service lists, nowhere else, including on
  redirects. Throttling answers (429, 503) are retried honouring `Retry-After`; requests time out.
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
4. A fake of the API in `src/lib/services/<id>/testing/`, and `src/lib/services/<id>/testing/conformance.ts`
   exporting `conformance` (a fresh fake, a working connect form and one sample call per tool). The conformance test
   finds it by folder.
5. Service-specific tests beside the code, e.g. `src/lib/services/<id>/<id>.test.ts`.
6. `docs/services/<id>.md` and a row in the table above.

The full recipe, with the rules the conformance test checks, is in `CLAUDE.md` under "Service kit".
