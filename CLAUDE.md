# CLAUDE.md

Guide for people and AI agents working on Crossdrive. User-facing documentation is in `README.md` and `docs/`.

Crossdrive is a self-hosted remote MCP server (Streamable HTTP) that exposes several Google Drive and Gmail accounts,
and in beta OneDrive and Dropbox accounts, Supabase organisations and the service kit's work, money, social and
messaging services (GitHub, Slack, Notion, Linear, Jira & Confluence, HubSpot, Stripe, Xero, QuickBooks, Telegram bots
and personal accounts, WhatsApp Business, Facebook Pages, Instagram, YouTube, LinkedIn, Bluesky, Mastodon, Threads, and a self-hosted Postiz for scheduled
cross-posting), under user-chosen labels. The kit schedules publishing calls itself (`sendAt`, `/api/cron/dispatch`
poked by an outside timer). Stack: Next.js (app
router), TypeScript (strict), `mcp-handler`, `jose`, `@vercel/blob`, raw Drive v3 and Gmail v1 REST over `fetch`, pnpm 10, Node 24. Deployed on Vercel.
The MCP endpoint is `/api/mcp`; admin pages are `/connect`, `/outbox`, `/upload` and `/setup`; `/health` reports status without secrets.
The only public route that accepts outside data is the WhatsApp webhook `/api/hooks/whatsapp/<label>` (signed, 404 for
every refusal).

## Commands

```bash
pnpm install
pnpm test                               # vitest; must stay green
pnpm typecheck                          # tsc --noEmit
pnpm lint                               # eslint
pnpm build                              # next build
pnpm dev                                # http://localhost:3000 (in-memory store without BLOB_READ_WRITE_TOKEN)
node scripts/check-pdf.mjs [file.pdf]   # PDF extraction under plain Node, outside Vitest
```

CI runs install (frozen lockfile), typecheck, lint, test and build with dummy environment variables. Run the same four
before opening a pull request.

## Architecture

| Path | Role |
|---|---|
| `app/api/mcp/route.ts` | MCP endpoint; bearer verification; full vs read-only tool set chosen by the token's scope (account modes are enforced per tool) |
| `app/oauth/*`, `app/.well-known/*` | Stateless OAuth 2.1 authorization server: dynamic client registration, PKCE S256, metadata, consent |
| `app/connect/*`, `app/api/google/callback` | Admin pages; account consent (Google, and beta Microsoft/Dropbox under `app/connect/{microsoft,dropbox}`); encrypted refresh tokens stored with granted scopes |
| `app/upload/*`, `src/lib/browser-upload.ts`, `upload-http.ts` | Browser upload page (owner session + CSRF): `/upload/<token>` links from `upload_begin` (JWT `use: "upload"`, 30 min, single-use `upload-used/<id>`, encrypted state `upload/<id>`), owner-only `/upload`; Drive session opened with `Origin` so the browser PUTs to Google directly, `/upload/chunk` relay fallback; finish verifies the file and audits `upload_finish` |
| `app/setup`, `app/health` | Setup checklist (with the storage section) and status JSON |
| `src/lib/connect-dashboard.ts`, `connect-ui.ts`, `app/connect/view.tsx`, `app/ui.css` | `/connect` view model (data-driven `SERVICES` list, needs-setup detection, plain status words, overview summary, grouping), banner/label helpers, markup, shared styles for `/connect` and `/setup` |
| `middleware.ts`, `src/lib/stats.ts`, `stats-record.ts`, `stats-store.ts`, `app/stats/*`, `app/api/stats/*` | Visit counter for the public pages (docs/stats.md): one event write per view (data in the path), compaction of closed days with `createIfAbsent`, admin-only `/stats` and `/api/stats`, daily `/api/stats/compact` cron; off on Blob. The middleware also sends owner, admin and API routes requested on the public site's host to the base URL (307) |
| `src/lib/public-site.ts`, `app/home-view.tsx`, `public/screenshots/` | Optional public website (`CROSSDRIVE_PUBLIC_SITE`, docs/signup.md): a second domain of the same deployment chosen by the `Host` header; its home page has the sign-up under the hero and the "See it" screenshots (demo data only), and no link to this instance's admin pages or MCP endpoint |
| `src/lib/storage-info.ts` | Plain-language store description, Vercel Blob Hobby limits, per-call store costs, the Blob notice for `/setup`, `/connect`, `/health` and `status` |
| `src/lib/config.ts` | `env("NAME")` reads `CROSSDRIVE_NAME`, falling back to `VAULT_NAME`; allow-list, label validation |
| `src/lib/tools.ts`, `src/lib/tools-mail.ts` | MCP tool registration for Drive and Gmail; `tools.ts` also registers the provider tools from `providers/register.ts`; handlers stay thin |
| `src/lib/ops.ts`, `batch.ts`, `permissions.ts`, `copytree.ts`, `upload.ts`, `duplicates.ts`, `changes.ts` | Write and read logic shared by single tools and `batch` |
| `src/lib/drive.ts`, `gmail.ts`, `google.ts` | Google REST clients and OAuth helpers |
| `src/lib/mail.ts`, `mime.ts` | Mail composition, attachments, MIME building |
| `src/lib/hostinger.ts`, `hostinger-account.ts`, `hostinger-connect.ts`, `app/connect/hostinger/route.ts` | Hostinger mailboxes (BETA, docs/setup-hostinger.md): core provider `hostinger`, mail only. `HostingerMailClient` puts Hostinger's Mail API (folders and UIDs, JSON drafts and sends, no threads) behind the `MailClient` surface: ids `<folder>:<uid>`, conversations rebuilt from Message-ID/References, labels = folders, never a delete call. The Mail API token is pasted on `/connect` (POST + CSRF), verified with `GET /api/v1/me`, bound to one mailbox and kept in `Account.secrets`; draft reply notes under `hostinger-drafts/` |
| `src/lib/mail-settings.ts`, `tools-mail-settings.ts` | Optional Mail settings grant (`gmail.settings.basic` / `MailboxSettings.ReadWrite`, `mailSettingsGranted`): Gmail filters (`mail_filters`, `mail_filter_create`, `mail_filter_remove`; never forwarding), out-of-office (`mail_autoreply`, `mail_autoreply_set`, mail mode send, audited without the text), Outlook categories for `mail_label_create` |
| `src/lib/mail-followups.ts` | `mail_followups`: sent threads awaiting a reply (Gmail `in:sent` search or Outlook Sent Items, then headers only), per-account errors and `partial` |
| `src/lib/mail-schedule.ts`, `mail-merge.ts` | Scheduled mail (`sendAt`: a real draft plus an encrypted `mailsched/` row without subject or body; `dispatchDueMail`, called by `/api/cron/dispatch` after the kit's `dispatchDue`; states scheduled, missed, failed, unknown, gone) and `mail_merge` (templates, sheet or inline rows, dry run by default, daily cap `mergecap/`, resume cursor, status column) |
| `src/lib/convert.ts`, `docgen.ts`, `tools-docgen.ts` | `convert` (Drive import via `files.copy`, export streamed into a resumable upload), `ocr` (temporary OCR Doc, trashed), `doc_from_template` and `mail_merge`'s `attachTemplate` (template copy + `replaceAllText`, optional PDF) |
| `src/lib/crypto.ts`, `store.ts`, `store-supabase.ts`, `audit.ts` | AES-256-GCM token storage (Supabase via PostgREST when `CROSSDRIVE_SUPABASE_URL` and `CROSSDRIVE_SUPABASE_SERVICE_KEY` are set, else private Blob, else memory; schema in `supabase/schema.sql`; `supabaseKeyProblem` refuses a publishable or anon key), append-only audit log; `failure-log.ts` adds a `failed` entry for every failed tool call (applied in `guard.ts` `withResultGuard`; redacted error, allow-listed argument metadata, per-minute cap) |
| `src/lib/jwt.ts`, `oauth.ts` | HS256 JWT artefacts with a `use` claim; OAuth logic |
| `src/lib/paths.ts`, `naming.ts`, `readers.ts` | `label:/path` resolution, optional naming rule, PDF/docx/xlsx/text extraction |
| `src/lib/testing/` | Fakes of Drive and Gmail REST for handler-level tests, fixtures |
| `scripts/bulk-upload.mjs`, `scripts/lib/` | Local bulk uploader (Node 20+, no dependencies) and its tested helpers |
| `src/lib/providers/supabase-*.ts` | Supabase organisations (BETA): `supabase-auth.ts` OAuth, refresh with rotation, revoke; `supabase-connect.ts` connect flow and organisation binding (routes under `app/connect/supabase/`); `supabase-api.ts` Management API client; `supabase-ops.ts` level gate, organisation check, read-only SQL gate, SQL fingerprints for the audit log, operations; `supabase-tools.ts` the `supabase_*` tools; fake API in `providers/testing/fakeSupabaseApi.ts` |
| `src/lib/services/` | Service kit (BETA): `types.ts` (`ServiceDef`, `ToolDef`, `readTool`, `writeTool`, `defineService`), `http.ts` (`ServiceApi`, the only network path: host allowlist, no DELETE, read-only views, retry, redaction), `registrar.ts` (`registerServiceTools`: every rule applied per tool), `connect.ts` (token connect, oauth start/callback, verify for status, revoke at disconnect), `oauth.ts` (generic OAuth client, PKCE, refresh with rotation), `context.ts` (`apiFor`, `apiForAccount`), `index.ts` (the registry `SERVICES`), `execute.ts` (`planWrite`, `runWrite`: plan, run, audit; shared by direct calls and approvals), `outbox.ts` (the approval queue: `enqueue`, `approveItem`, `rejectItem`, `rejectAll`, `pendingForAdmin`, `pendingCount`, `outboxOverview`; encrypted rows under `outbox/`, single-use markers `outbox-used/<id>`), `args.ts` (`mediaUrlArg`; `mediaArg`: an https URL or a Drive file `{account, fileId}`), `media.ts` (`ctx.media`: describe in plan(), stage at a random public Supabase Storage link or open the bytes only in run(); TTL cleanup; the only kit code besides http.ts that calls `fetch`, and only to the store's Supabase Storage), `schedule.ts` (`sendAt` parsing, availability: `CRON_SECRET` + Supabase store, timer heartbeat and health), `app/api/cron/dispatch` (the dispatcher; `outbox.ts` `dispatchDue`; states pending, scheduled, missed, failed, unknown), `conformance.test.ts` (runs against every service, including queue, approve, reject and expiry on an approve-level account); one folder per service: `github/`, `slack/`, `notion/`, `linear/`, `atlassian/`, `hubspot/`, `stripe/`, `xero/`, `quickbooks/`, `telegram/`, `telegramuser/`, `whatsapp/`, `facebook/` (with the Graph client `graph.ts` Instagram shares), `instagram/`, `youtube/`, `linkedin/` (one label per page or profile via `connectTarget`; pinned `LI_VERSION`; Drive media uploaded straight to LinkedIn), `bluesky/` (app password turned into a session by `TokenAuth.session`; facets with UTF-8 byte offsets; Drive images as blobs), `mastodon/` (instance host is the only API host; the instance's limits enforced; Idempotency-Key), `threads/` (OAuth with `afterExchange` and `refreshAccessToken`; graph.threads.com through the shared Graph client; containers like Instagram), `postiz/` (the owner's self-hosted Postiz; the address is the label's only API host; creates only `schedule` and `draft` posts) (read only: `stripe`, `xero`, `quickbooks`). `options.ts` (per-label options, `ServiceDef.options` / `WriteToolDef.option` / `ctx.options`: extra abilities the owner ticks on `/connect`, stored as `Account.options`, refused in code while off, on every path including approval). `records.ts` (`serviceRecords`, `serviceAccount`: encrypted per-account rows under `service-data/`, removed at disconnect; how a service keeps data without importing the store). `ServiceDef.adminDetails` (owner-only facts on the `/connect` card), `verify()` may return `config` to store at connect. `rpc.ts` (`ServiceRpc`, `setRpcOpener`: the guarded client for non-HTTP transports), `ratelimit.ts` (`sendLimit`: per-account cap on publishing tools, counted in the store). `app/outbox/` (admin page, `action` route) shows and decides the queue; the kit-level `outbox` read tool lists it without content. `providers/rotation.ts` saves rotated refresh tokens (kit OAuth and Supabase). `src/lib/server-tools.test.ts` checks the whole tool list. Routes: `app/connect/service/[id]/` (POST token form, `start`, `callback`) |
| `src/lib/groups.ts` | Optional company per account (`Account.group`): validation, grouping, the "labels by company" instructions sentence; set only by the owner on `/connect` (`setAccountGroup`), shown with `?by=company` on `/connect` and `/outbox` |
| `deploy/scheduler/` | Timer recipes for scheduled sending (n8n workflow JSON, Supabase pg_cron SQL, crontab line); files only, never run by CI |
| `deploy/postiz/` | Deploy kit for Postiz on a small server (compose, Caddyfile, install/backup/upgrade scripts); files only, never run by CI |
| `docs/` | Setup guides, security, tools reference, changelog, Google verification pack; `docs/services/` one file per kit service |

Provider code for OneDrive and Dropbox (BETA, not yet tested against live accounts) lives in `src/lib/providers/`; see
`docs/providers.md`. `providers/guards.ts` `assertGoogleAccount` keeps non-Google labels out of the Drive/Gmail tools
(called in `ctxFor` and `mailCtxFor`), `assertStorageAccount` keeps Supabase labels out of the `cloud_*` tools and
`transfer`, and `assertSupabaseAccount` keeps other labels out of the `supabase_*` tools. Token checks and revocation
for those providers are registered in `status.ts` and `accounts.ts`. Kit services (GitHub, ...) store the
service id in `Account.provider`, pasted secrets in `Account.secrets` and non-secret config and identity in
`Account.service`; the guards refuse their labels generically (`assertNotService`). Supabase organisations (BETA, not yet tested
against a live account) are one label each, bound to one organisation; `mode` on them is a level (`read` default,
`write`, `manage`); see `docs/setup-supabase-orgs.md`. Do not confuse them with the Supabase storage backend
(`store-supabase.ts`, `docs/setup-supabase.md`).

## Invariants (do not break these)

1. **Trash is the only delete.** No tool may permanently delete a file or message, on any provider, and none may be
   added; no `supabase_*` tool may delete a project, branch, organisation or backup. Kit services: `ServiceApi`
   refuses HTTP DELETE unless a write ToolDef declares `deletes` (a provider-side archive/trash, with its restore
   path named); tool names may not read as a delete. `drive.ts` deliberately has no
   `files.delete`. `unshare` removes a permission, never a file.
2. **Gate in code, not prompts.** Read-only accounts, mail modes, the recipient allowlist, the naming rule and the
   kit's `approve` level (writes queued until the owner approves on `/outbox`) are enforced by the server before any
   provider call. No MCP tool may approve or reject an outbox item, change a level or turn on a service option. Never rely on tool annotations (`readOnlyHint`, `destructiveHint`)
   or on instructions in descriptions for safety; set annotations honestly but treat them as advisory.
3. **Every write is audited**, and the audit log never contains file contents, mail bodies or tokens. Mail entries carry
   recipients, subject, attachment names and ids.
4. **Dry runs.** Most write tools accept `dryRun` (the list is in `docs/tools.md`); give new write tools one. Writes
   call `assertWritable()` / `assertWriteMode()` before touching a provider.
5. **Content is untrusted data.** File and mail content is returned wrapped as data. The server never fetches URLs found
   inside documents. `mail_read` never returns raw HTML. No forwarding filters.
6. **Failures are loud.** Fan-out returns per-account errors and `partial`; unreachable Shared Drives raise explicit
   errors; never turn a failed precondition into success.
7. **Long work is sliced.** Folder copies return a `resume` cursor; uploads stream in chunks; large bodies go straight
   to the provider (`upload_begin`). A slice stops itself well before the route's `maxDuration`.
8. **Secrets by name only.** Never print, log, commit or paste secrets. `.env.local` is gitignored; do not `cat` it.
9. **Mail tools always take `account`**; the sender is never inferred.
10. **Labels** match `^[a-z][a-z0-9-]{0,23}$`. Nothing in the code may assume particular labels or companies.
11. **Kit services go through the kit.** A service module never registers MCP tools, calls `fetch`, reads the store or
    appends audit entries itself; it declares a `ServiceDef` and the registrar does all of that. Levels are `read`
    (new accounts, with mail `off`), `approve` (plan, then queue for the owner) and `write` (direct); `approve` exists
    only for kit services with write tools and reads as `read` anywhere else. Outbox items hold content and are
    encrypted at rest; never log or audit them. Every registered service must pass `src/lib/services/conformance.test.ts` unchanged.
    One exception, by protocol: `telegramuser` (Telegram personal accounts) speaks MTProto, not HTTP. It declares
    `transport` (types.ts `RpcTransport`) and `apiHosts: []`; its own guarded module `telegramuser/mtproto.ts` is the
    only code outside `http.ts` that opens network connections. Tools, verify and revoke reach it only through the
    kit's `rpc.ts` (declared read, write and revoke operations; read-only in read tools, plan() and verify(); one
    connection per call). Its sign-in pages (`app/connect/telegramuser/`, `telegramuser/login.ts`) use its login client
    directly, before any account exists, and store the pending login and the account only through the kit's connect
    helpers (`savePendingConnect`, `storeConnectedService`). Its sends are capped by the kit's
    `sendLimit` (ratelimit.ts). No other service may use a transport without the same review.
    The WhatsApp inbox is not an exception: its webhook (`whatsapp/webhook.ts`, route `app/api/hooks/whatsapp/[label]`)
    stores and reads through the kit's `records.ts`, never the store directly. The outbox marks an approval whose write
    request had already left `unknown` (may have been sent); only a second confirmation retries it.

## Service kit: adding a service

Example to imitate: `src/lib/services/github/` (`service.ts`, `api.ts`, `tools-read.ts`, `tools-write.ts`,
`testing/fakeGithub.ts`, `testing/conformance.ts`, `github.test.ts`) and `docs/services/github.md`.

1. `src/lib/services/<id>/service.ts`: `export const <id> = defineService({ id, name, category, blurb, beta, auth,
   apiBase, apiHosts, defaultHeaders, verify, levels, instructions, docs: "services/<id>.md", tools })`. `id` is
   lower-case letters/digits, also the tool prefix and `Account.provider`. Token auth: `{ kind: "token", fields,
   createUrl, steps, readPermissions, writePermissions, headers(creds) }`; OAuth: `{ kind: "oauth", authorizeUrl,
   tokenUrl, revokeUrl?, scopes, pkce, clientAuth, env: { clientId, clientSecret }, onConnect?, headers? }` (env keys
   unprefixed; read as `CROSSDRIVE_<key>`; until set the card shows Needs setup). `verify(api, creds)` is a cheap
   whoami returning `{ identity, detail? }`.
2. Tools: `readTool({ name: "<id>_x", title, description, input: { ...zod fields }, pagingHint?, run(ctx, args) })`
   and `writeTool({ ..., destructive?, idempotent?, deletes?, publishes?, plan(ctx, args), run(ctx, args), audit(args, result) })`;
   `publishes: true` for tools that send or post to other people (Ask me first is then recommended; `defaultRaiseTo:
   "approve"` on the ServiceDef makes /connect suggest it). Publishing tools get the kit's `sendAt` unless they set
   `nativeSchedule: true` (the platform schedules itself). Media for the service to fetch: `mediaArg()` (URL or Drive
   file; `ctx.media.describe` in plan, `ctx.media.publicUrl`/`open` in run). A token in
   the URL path: `pathSecret` on the token auth.
   Never declare `account`/`dryRun`. Use only `ctx.api` (`get`, `post`, `patch`, `put`, `request`, `raw`); in `run` of
   a read tool and in `plan` it can only GET, plus POST to paths the ServiceDef lists in `readOnlyPosts` (only
   endpoints that never change data; `graphql: true` admits query operations only; see `docs/services/README.md`). `plan` does every check and returns what would happen (it runs for
   dryRun and before every real run); put refusals there. `audit` returns `{ target, summary? }`: ids, titles,
   targets; never bodies, content or credentials. Return plain JSON; the kit wraps it as untrusted.
3. Register: one line in `SERVICES` in `src/lib/services/index.ts`.
4. Tests: a fake under `src/lib/services/<id>/testing/`, `testing/conformance.ts` exporting `conformance:
   ServiceConformance` (`service`, `fake()`, `form`, `samples` with one succeeding call per tool), and
   `src/lib/services/<id>/<id>.test.ts` for service-specific rules. Install fakes with `setProviderFetch`.
5. Docs: `docs/services/<id>.md` (setup, token permissions per level, tool table with levels) and a row in
   `docs/services/README.md`. CHANGELOG entry under Unreleased. Test credentials are built at runtime with
   `fakeToken()` (`src/lib/testing/fake-token.ts`): no literal may match a real token format (push protection).

## The PDF parser check

Vercel's Node runtime has no browser globals (`DOMMatrix`, `Path2D`, `ImageData`). pdf.js's default build needs them,
and Vitest does not expose the failure. PDFs go through `unpdf` (its serverless build). Any change that touches a parser
must also pass `node scripts/check-pdf.mjs` under plain Node. Never import pdf.js's default build directly. Heavy
parsers belong in `serverExternalPackages` in `next.config.ts`.

## Conventions

- TypeScript strict with `noUncheckedIndexedAccess`; `@/lib/...` imports from `app/`, relative imports inside `src/lib`.
- Tools use a zod `inputSchema` and a handler wrapped in `wrap()` so errors become `isError` text.
- Route handlers export `runtime = "nodejs"` and `dynamic = "force-dynamic"`.
- Tests sit beside the code as `*.test.ts`. Mock Drive with `fetchImpl` or `setDriveFetch()`, Gmail with
  `setMailFetch()` and the fakes in `src/lib/testing/`, OneDrive/Dropbox/Supabase Management API with `src/lib/providers/testing/`, the store
  with `setStore()`. No network in tests. Tests configure the legacy `VAULT_` names; `vitest.setup.ts` drops any
  `CROSSDRIVE_` variable from the environment so those take effect.
- Write the test first when changing behaviour.
- Examples, test data, docs and screenshots use made-up people, companies and places with `.example` addresses; never
  real contacts, customers, lenders, staff or sites.
- No new runtime dependencies without a reason.
- Use the `CROSSDRIVE_` prefix for new variables and keep the `VAULT_` fallback working.

## Deploying the maintainer's instance

The maintainer's production deployment runs on Vercel with the Git integration. Vercel asks the owner for an emailed
verification code before a redeploy started from the dashboard, so keep dashboard redeploys rare:

- Ship code by merging a pull request into `main`. Each merge builds and deploys to production with no code.
- Change environment variables and domains in the Vercel dashboard only when they live there. A changed variable
  takes effect at the next production deploy, so when a merge is coming, make the dashboard changes first and let
  the merge deploy them. Batch every pending dashboard change into one redeploy rather than one each.
- Start a dashboard redeploy only when a setting must go live and no merge is due. Get as far as the code box, leave
  it open for the owner, and never read or type the code yourself.

## Pull request checklist

- Tests added or updated; `pnpm typecheck && pnpm lint && pnpm test && pnpm build` pass.
- Tool, env var or route changes are reflected in `README.md`, `docs/tools.md`, `.env.example` and `docs/CHANGELOG.md`.
- Version bumped in `src/lib/config.ts` and `package.json` together for a release.
- Redirect URI or scope changes are called out, because they need a matching edit in the Google Cloud console and a
  redeploy.
- Commit messages: imperative subject, a body that explains why.
