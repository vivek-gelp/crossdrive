# Changelog

## Unreleased

- **Made-up names in every example.** The docs, the `contacts_resolve` description and the tests now use invented
  people, companies and places only, and `CLAUDE.md` and `CONTRIBUTING.md` say so. No change in behaviour.
- **Supabase sign-in labels recover from an early-ended token.** When Supabase answers 401 to a label connected
  with Sign in with Supabase, Crossdrive forgets the cached access token and retries the call once with a fresh one,
  instead of failing until the token's stated expiry. Labels connected with a personal access token are unchanged.
- **Hostinger mailboxes (BETA).** A mailbox on Hostinger email can be connected next to Gmail and Outlook accounts and
  used with the same mail tools (`mail_search`, `mail_read`, `mail_attachment`, `mail_label`, `mail_labels`,
  `mail_label_create`, `mail_draft`, `mail_draft_update`, `mail_draft_discard`, `mail_drafts`, `mail_send`,
  `mail_reply`, `mail_forward`, `mail_merge`, `mail_followups`, `mail_aliases`, scheduled sending). It is a new core
  provider, `hostinger`, mail only, built on Hostinger's Mail API rather than IMAP/SMTP: the API takes a scoped token
  instead of the mailbox password, and plain HTTPS fits the serverless host. The owner pastes the Mail API token on
  `/connect` (new tile "Hostinger Mail", `POST /connect/hostinger`); it is verified, bound to one mailbox and stored
  in the encrypted accounts record. No environment variables. New mailboxes start with mail as drafts only. Message
  ids are `<folder>:<uid>` and change when a message moves; conversations are rebuilt from reply headers; labels are
  folders; a send returns the id of the copy in Sent, or says that it is not there yet. Filters, auto-replies,
  calendar, contacts and files are not available on these labels. Not yet tested against a live mailbox. See
  `docs/setup-hostinger.md` and the Hostinger section of `docs/tools.md`.
- **A schedule follows a replaced draft.** On Outlook and Hostinger `mail_draft_update` gives the draft a new id; a
  waiting `sendAt` schedule for the old draft is now moved to the new one (the result lists `scheduleIds`) instead of
  ending as `gone` at its time.
- **Pricing on the public site.** The public website (`CROSSDRIVE_PUBLIC_SITE`) gains a Pricing section after the
  product sections: Self-host (free, always), Setup with us, Supporter and Team, with the paid options marked as
  opening on a stated date (`PAID_FROM` in `src/lib/home.ts`) and a link to the news sign-up. A self-hosted
  instance's own home page shows no pricing.
- **Sign-up consent can name the operator's other tools.** When `CROSSDRIVE_OPERATOR` is set, the news box reads
  "Email me Crossdrive release news and occasional product updates, including invitations to try other tools from
  <operator>. Unsubscribe any time.", that wording is stored with each new row, and the privacy page's purpose line
  says the same. Without an operator name the wording stays Crossdrive-only. Consent version `2026-12-20`; rows
  signed earlier keep their own wording.

- **Public website on a second domain (optional).** `CROSSDRIVE_PUBLIC_SITE=https://<domain>` makes a second domain of
  the same deployment the product's website, chosen by the request's `Host` header: hero with "Self-host it (GitHub)"
  and "Get news", the news sign-up directly below, then "See it" with four screenshots of a demo instance
  (`public/screenshots/`, lossless WebP, demo data only), then the usual sections, with the canonical URL on that
  domain. Nothing there shows the instance's setup or connect links or MCP endpoint. Owner, admin and API routes on
  that host (`/connect*`, `/outbox*`, `/upload*`, `/stats*`, `/signups*`, `/setup`, `/health`, `/oauth/*`,
  `/.well-known/*`, `/api/stats*`; `/api/mcp`, cron and hooks stay outside the middleware) redirect with 307 to the same path on `CROSSDRIVE_BASE_URL`, which
  stays the OAuth issuer and MCP address. The sign-up accepts posts from the public site's origin too and answers back
  to the origin it came from (never any other). A malformed value is reported on `/setup`, `/connect` and `/health`
  and leaves the site off. The middleware's matcher grows by those owner routes; it still records visits only for the
  public pages. `/setup` now links to the news sign-up at https://crossdrive.megagrid.ai/#news.

- **Launch news sign-up (optional, off by default).** `CROSSDRIVE_SIGNUP=on` adds a "Get Crossdrive news" form to the
  home page: email plus an unticked consent box, a honeypot, same-origin check, 5 attempts per client per hour and 500
  new sign-ups a day (IP addresses only as an HMAC). One encrypted row per address under `signup/`; the same answer
  whether or not an address is already listed. `/unsubscribe?t=<token>` (new JWT use `unsub`) asks for confirmation
  on GET and supports RFC 8058 one-click POST; unsubscribing drops the address and keeps an anonymised suppression
  row. The owner sees counts on `/signups` and downloads active subscribers with their unsubscribe links from
  `/signups/export` (CSV, formula cells neutralised). The privacy page describes it while it is on. Refused on the
  in-memory store. `/setup` links to the news sign-up of the official instance (a plain link; nothing is sent). See
  `docs/signup.md`.

### Security

- **Mail recipients are parsed as single mailboxes everywhere.** A recipient such as
  `evil@x.example, <ok@allowed.example>` or one with a line break and a `Bcc:` header passed the old address check and
  the allow-list (which looked only at the last `<...>`). One strict parser (`parseMailbox` in `mime.ts`) now backs the
  schemas of `mail_draft`, `mail_draft_update`, `mail_send`, `mail_forward` and scheduled sends, `mail_merge`'s row
  check, the allow-list and the MIME builder, which throws rather than pass an unparsed address through.
- **`mail_reply` checks every Reply-To address.** The original message's Reply-To (or From) is split into its
  addresses, each is checked against the mail mode and the allow-list, and only clean addresses reach the message.
- **`mail_filter_create` has no `trash` action any more.** A filter that bins future mail let an injected client hide
  security alerts; archive, labels, mark read and star remain. Existing filters are listed as before.
- **`mail_autoreply_set` honours the recipient allow-list.** With `CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS` set, turning an
  auto-reply on needs `restrictToDomain` or `restrictToContacts` (Outlook: `restrictToDomain`). The audit entry now
  records the reply's length and a SHA-256 prefix (never the text).
- **No open redirect after admin sign-in.** `/connect/login` and the Google callback followed any `next` starting with
  `/`, so `//evil.example` or `/\evil.example` sent the freshly signed-in owner off-site. `next` must now be a path on
  this origin (`safeNext`), else the owner lands on `/connect`.
- **Sign out.** `/connect` has a **Sign out** button (`POST /connect/logout`, CSRF-checked) that clears the admin
  cookie.
- **Connect start routes refuse cross-site navigation.** `/connect/start`, the Microsoft, Dropbox, Supabase and kit
  service start routes send a request marked `Sec-Fetch-Site: cross-site` back to `/connect` without starting a consent.
- **Scheduled kit items follow a later level change.** An item scheduled on a "Can act directly" account (approved by
  its requester, not by the owner) still went out after the owner lowered the account to "Ask me first". The
  dispatcher now moves such an item back to waiting for the owner instead (`held` in the tick's answer, audit entry
  `outbox_held`); items the owner approved on `/outbox` are sent as before.
- **`/api/stats/compact` exists only with `CRON_SECRET`** (404 otherwise, like the dispatcher) and compares the bearer in
  constant time (shared `cronAuthorised`). Without it, compaction still runs when `/stats` is opened.
- **Sessions follow the allow-list and a hard 90-day limit.** Removing an e-mail from `CROSSDRIVE_ALLOWED_EMAILS` now
  ends its MCP access tokens, refresh tokens and `/connect` session at once (static tokens keep working). Refresh
  tokens carry the original sign-in time (`auth_time`), so a grant ends 90 days after the sign-in instead of sliding
  with every refresh; tokens issued before this release count from their issue time. Google sign-in needs
  `email_verified: true` (a missing claim no longer passes).
- **HSTS and a Content-Security-Policy floor on every page.** `Strict-Transport-Security: max-age=63072000;
  includeSubDomains`, and a CSP that allows only the site's own scripts, styles, images and fonts and connections to
  the site and `www.googleapis.com` (browser uploads). The OAuth consent page keeps its own stricter CSP.
- **The visit counter has a daily cap.** At most about 20,000 views are recorded per UTC day (claimed in slots of 100
  with createIfAbsent, removed at compaction); past it views are silently not counted, so junk traffic cannot fill
  the store.
- **`put sourceUrl` hardening.** The SSRF guard also refuses NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4
  (`2002::/16`), Teredo, documentation and IPv4-compatible or mapped IPv6 addresses in any spelling (`::7f00:1`,
  `::ffff:127.0.0.1`). A source on a `googleapis.com` host no longer skips the redirect checks (only the upload session
  does), the whole download must finish within 240 s, and the audit entry drops the URL's query string and fragment.
- **WhatsApp webhook: signature format checked first.** A delivery without a well-formed `X-Hub-Signature-256`
  (`sha256=` and 64 hex digits) gets the usual 404 before any store lookup.
- **CI actions pinned to commit SHAs** (`actions/checkout`, `pnpm/action-setup`, `actions/setup-node`, with the
  version in a comment), so a moved tag cannot change what runs.
- **Dependencies:** `pnpm.overrides` pin `cross-spawn` to `^7.1.1` and `minimatch` to `^11.0.10`; `pnpm audit` is clean.

- **Notion: connect any workspace you belong to, several at once.** Each label is still one workspace, and there are
  now three ways to connect one: an integration secret (owners only, as before), a **personal access token** (the
  field now accepts tokens without the `ntn_`/`secret_` prefix; sees everything you can see, no page sharing), or
  **Sign in with Notion** (new, optional: a public connection set up once per server with
  `CROSSDRIVE_NOTION_CLIENT_ID` / `CROSSDRIVE_NOTION_CLIENT_SECRET` and the redirect URI
  `<CROSSDRIVE_BASE_URL>/connect/service/notion/callback`). New labels start read only whichever way. The Notion card
  on `/connect` shows the sign-in first when it is set up, and each account card says how the label was connected,
  with **Reconnect** / **Use a token instead…** or **Replace token…** / **Sign in with Notion instead**. See
  `docs/services/notion.md`.
- **Kit: a token service can offer a sign-in as a second way to connect** (`ServiceDef.signIn`, an `OAuthAuth`).
  Each account remembers how it was connected (`config.connectedWith = "sign-in"`), and tools, the health check and
  disconnect follow that. `OAuthAuth` gains `tokenBody: "json"` and `tokenHeaders` for token endpoints that are not
  form-encoded (Notion), and a sign-in with no scopes sends no `scope` parameter. Token-endpoint errors in Notion's
  `{object: "error", code, message}` shape are passed on in Notion's words. `status` reports `connectedWith` (`sign-in`,
  `integration`, `personal` or `token`) for such services.
- **Kit: a label can be tied to one workspace** (`ServiceDef.workspaceKey`; Notion uses `workspaceId`). A reconnect
  that reaches another workspace is refused with nothing changed, and one that may widen what the label reaches
  (sign-in vs token, `config.credentialKind`, a new identity, or an unconfirmed workspace) puts the label back to read
  only, with a notice on `/connect`. `OAuthAuth.revokeToken: "access"` revokes with an access token (Notion's
  `/v1/oauth/revoke`), `tokenHeaders` are sent on revoke calls too, and an `allowNoRefreshToken` service without
  `trackReconnect` keeps a token that has no expiry.

- **Licence change: Crossdrive is now fair-code.** From the next release, Crossdrive is source-available under the
  [Megagrid Sustainable Use License](../LICENSE.md) instead of MIT (`LICENSE` is now `LICENSE.md`; `package.json`
  says `SEE LICENSE IN LICENSE.md`). Using, self-hosting and modifying it stays free, also inside a company for
  commercial work; selling it as a hosted service, reselling or white-labelling it is not allowed. Versions up to and
  including 1.11.0 were released under MIT, and copies of those versions stay under MIT. The README, site footer,
  landing page, terms and privacy pages no longer call Crossdrive open source.
- **GitHub: create repositories.** New tool `github_repo_create` behind a new per-label option, **Create
  repositories** (off by default; tick it on the GitHub card on `/connect`). It creates a repository for the token's
  user or an organisation (`owner`), private and with a README commit on `main` by default so branches, commits and
  pull requests work at once. A name that already exists is refused; nothing existing is changed. The token needs
  Administration: Read and write with All repositories access (classic token: `repo`).
- **Mail attachments name the browser upload link.** The `attachments` field of `mail_draft`, `mail_draft_update`
  and `mail_send` listed only Drive files and base64 content, so an AI in a chat app (whose sandbox cannot reach
  Google) told the user a file from their phone could not be attached. It now says: call `upload_begin`, give the
  user `browserUploadUrl`, then `upload_finish` and attach the returned id.
- **/connect: account settings are easier to reach.** With more than eight accounts the account groups start folded,
  and the heading did not look clickable, so a card's level and options were hard to find. Groups of up to three
  accounts now always start open, each group heading says **Show settings** / **Hide**, a connected service's tile
  has a **Manage** link that opens its group (`/connect?open=<service or label>`), and every card action returns to
  that card with its group open.
  Right after connecting an account, its group opens as well and the banner links to its card ("Set its level and
  options").

- **GitHub can do much more, with your say-so.** New per-label **Extra abilities** on the GitHub card on `/connect`,
  all off by default: **Merge and approve pull requests** (`github_pull_merge`, pinned to the head sha the AI read;
  `github_pull_review` with `APPROVE`), **Commit to the default branch** (`github_file_put` / `github_files_put` on
  `main`), **Releases and tags** (`github_release_create`, draft by default; `github_release_update`, which also
  publishes a draft) and **Run GitHub Actions** (`github_workflow_start`, `github_workflow_rerun`,
  `github_workflow_stop`). New tools at the normal write level: `github_pull_update` (title, body, base, close or
  reopen), `github_pull_review` (comment or request changes, with line comments), `github_review_request`,
  `github_files_put` (up to 100 files in one commit; never removes files, never force-pushes) and
  `github_label_create`; `github_issue_update` also sets assignees and the milestone. New read tools:
  `github_releases`, `github_workflows`. Still nothing deletes (branches, tags, files, releases), force-pushes or
  touches repository settings or secrets. Branch protection, required reviews and the token's own permissions still
  apply on GitHub. See `docs/services/github.md` for the token permissions each ability needs.
- **Service options (kit).** Services can now declare `options`: extra abilities the owner turns on per label on
  `/connect` (`action=options`, audited as `admin_options`, kept on reconnect, stored as `Account.options`). A tool
  that declares `option` is refused in code while it is off, on every path including approval of a queued item and
  scheduled sends; the level still applies on top. The MCP instructions and `/connect` list each label's options.
  The conformance test runs every option-gated tool with its option on and checks it is refused with it off.

- **Supabase: connect several organisations with a personal access token.** Supabase keeps one OAuth authorisation per
  user and app, so each new OAuth label ended the previous label's sign-in ("No such refresh token found") and only
  the last-connected organisation worked. A label can now be connected with a personal access token (`sbp_…`) instead:
  one token reaches every organisation of its user, is pasted once ("Use the token of" for the others), and each
  label is still bound to one organisation and checked on every call. An OAuth label switches with **Use an access
  token…** on its card, keeping its label, organisation and level (the old authorisation is revoked). New route
  `POST /connect/supabase/token` (admin session and CSRF). `status` reports `supabaseAuth` (`oauth` or
  `access-token`). The Supabase card works without the OAuth client id and secret. Disconnect reports `shared` while
  another label uses the same token; Supabase has no revoke call for access tokens. No redirect URI or scope changes.

- **Reconnect all Google accounts.** One button on `/connect` (shown with two or more Google accounts) reconnects
  every Google account in a row instead of one card at a time. Calendar, Contacts and Mail settings are ticked once
  and asked for on every account; grants an account already has are kept. Google still shows one consent screen per
  account, but after each one the browser goes straight on to the next. The queue travels in the signed `state`
  (`/connect/start?all=1`), a label removed meanwhile is skipped, and a step that comes back as a different Google
  account than the label holds is refused without changing that label. A cancelled or failed step stops the chain
  and `/connect` lists which accounts were and were not reconnected. No redirect URI or scope changes.

## 1.11.0 (2026-12-09)

- **Mail settings (optional grant).** A new per-account grant on `/connect`: **Also grant Mail settings** when
  connecting, **Reconnect (grant Mail settings)** on a card (`mailsettings=1` on `/connect/start` and
  `/connect/microsoft/start`; kept on later reconnects). Google asks for `gmail.settings.basic`, Microsoft for
  `MailboxSettings.ReadWrite`; never `gmail.settings.sharing`, so nothing can set up forwarding. `accounts` reports
  `mailSettings`, `status` `mailSettingsGranted`, and the card shows a "Mail settings" tag. Without the grant the tools
  below refuse with that instruction before any provider call.
- **Gmail filters.** `mail_filters` (read), `mail_filter_create` and `mail_filter_remove` (write, `dryRun`, audited
  with the filter id, criteria and label ids). Criteria: `from`, `to`, `subject`, `query`, `hasAttachment`; actions:
  `addLabels` (existing user labels only), `archive`, `markRead`, `star`, `trash`. No forwarding. Creating is
  idempotent; removing returns the filter so it can be recreated and touches no message. Gmail only: Outlook accounts
  get a clear refusal (inbox rules are not managed). Needs a writable account with mail not `off`.
- **Out-of-office replies.** `mail_autoreply` (read) and `mail_autoreply_set` (write, mail mode `send`, `dryRun`) on
  Gmail (vacation responder: subject, text or sanitised HTML, start/end, contacts or domain only) and Outlook
  (automatic replies: always on or scheduled, internal and external message, external audience). `enabled: false`
  turns it off and keeps the message. Audited with on/off, dates, audience and subject, never the reply text.
- **Outlook categories.** `mail_label_create` now creates an Outlook category (optional `color` preset) on Microsoft
  accounts with the Mail settings grant; without it the refusal points to **Reconnect (grant Mail settings)**.
- 93 tools (was 88). Owner steps: add `https://www.googleapis.com/auth/gmail.settings.basic` to the Google consent
  screen's scopes (a restricted Gmail scope, like `gmail.modify`); add the delegated Graph permission
  `MailboxSettings.ReadWrite` to the Azure app (admin consent where the tenant requires it); then reconnect each account
  with **Reconnect (grant Mail settings)**. No new environment variable or redirect URI.
- Browser uploads: state rows `upload/<id>` and single-use markers `upload-used/<id>` older than the link's life plus
  the 24-hour grace and one more day are pruned: a few rows each time a new link is made, and up to 200 per
  `/api/cron/dispatch` tick (`uploadsRemoved` in its answer).
- `doc_from_template` and `mail_merge`'s `attachTemplate`: a value that contains `{{other}}` now stays literal; every
  placeholder becomes a unique marker first, then each marker its value, in one batch.
- The placeholder helpers moved to `src/lib/placeholders.ts`, ending the `mail-merge.ts` / `docgen.ts` import cycle.
- docs/tools.md: the services tool count now reads 237 tools plus `outbox` (238), with LinkedIn, Bluesky, Mastodon
  and Threads in the list.

## 1.10.0 (2026-12-09)

- **Upload from your computer in a chat app.** `upload_begin` now always returns `browserUploadUrl`, `uploadId` and
  `expiresAt`: a Crossdrive page (`/upload/<token>`, 30 minutes, one file) where the owner's own browser uploads the
  file, for clients whose sandbox cannot reach Google (the Claude chat apps, where the upload silently never happened
  and mails went out without the attachment). `name`, `mimeType` and `size` are now optional (needed only for the old
  `uploadUrl`, which is unchanged); `browser: true` skips `uploadUrl`; without a folder the link uses the inbox;
  `maxBytes` lowers the 200 MB cap. `upload_finish` accepts `uploadId` and answers "Not uploaded yet" until the file
  is there. The page needs the owner's admin session and the CSRF token, applies the naming rule to the final name,
  refuses read-only and non-Google accounts, shows progress, takes drag and drop and resumes after network errors.
  Bytes go from the browser straight to Google (the Drive session is opened with this deployment's `Origin`), with a
  4 MiB-per-request relay through Crossdrive as a fallback. The finish step confirms the file in the destination
  folder and writes the `upload_finish` audit entry (admin as actor, no contents).
- **`/upload`.** An "Upload a file" tile on `/connect` opens an owner-only upload page: pick a Google account with
  write access and a folder (default the inbox); it shows the file id and a copyable "attach driveFileId X from
  account Y" line.
- Server instructions and the `upload_begin` description tell the AI to hand out the link when it cannot send the
  bytes itself.
Convert, OCR and documents from templates.

- **`convert`** (write, `dryRun`): `to: "google"` imports Word, Excel, PowerPoint, OpenDocument, CSV/TSV, RTF and
  text files as Google Docs, Sheets or Slides (Drive `files.copy` conversion, server-side); `pdf`, `docx`, `xlsx`,
  `pptx`, `txt` and `csv` export Google files into a new Drive file, streamed into a resumable upload. Office files
  asked for in another format go through a temporary Google file that is moved to Trash. Default folder: the
  source's; the source is never changed. Drive's export cap (about 10 MB) is reported as a clear error.
- **`ocr`** (write, `dryRun`): text of scanned PDFs and images through Drive's OCR (`files.copy` into a temporary
  Google Doc with `ocrLanguage`), paged like `read` and wrapped as untrusted; the Doc is moved to Trash unless
  `keepDoc`. `read`'s note for a PDF without a text layer now points to it.
- **`doc_from_template`** (write, `dryRun`): fills `{{key}}` / `{{key|fallback}}` placeholders (the `mail_merge`
  syntax) in a copy of a Google Doc or Word template, headers and footers included (`replaceAllText`); `output`
  `both` (Doc plus PDF, default), `doc` or `pdf`; `unfilled` placeholders reported, `strict` refuses. Audit: keys,
  never values. Sheets templates are not supported.
- **`mail_merge` `attachTemplate`**: one generated document per row, attached to that row's message (PDF by
  default); the dry run checks placeholders against the columns and previews the attachment names; default `limit`
  20 and a per-row time check when generating; optional `docColumn` receives each document's link.
- Tool count 82 → 85. No new scopes (`drive` covers all of it; `doc_from_template` needs the Google Docs API already
  required by the `doc_*` tools). No owner steps.
- **Contacts (optional, read-only grant).** New read tools `contacts_find` (name, e-mail fragment or company; one
  account or every account with the grant in parallel, 20 s timeout, per-account `errors`, `partial`, `skipped`;
  merged and de-duplicated by e-mail with `seenIn` and `source`) and `contacts_resolve` (names such as "Cornelia Velda"
  to ranked address candidates with an `ambiguous` flag; the AI must show the addresses before sending). Google: People
  API saved contacts and "Other contacts", with the warm-up search sent once per account and source per instance;
  Outlook (beta): `/me/contacts`. Results wrapped as untrusted and capped; nothing written, nothing audited.
- **New optional scopes.** Google `contacts.readonly` and `contacts.other.readonly`, Microsoft `Contacts.Read`, asked
  for only with **Also grant Contacts** or **Reconnect (grant Contacts)** on `/connect` (`contacts=1` on the start
  routes; a reconnect keeps the grant). Owner steps: enable the People API, add the two scopes to the consent screen,
  add `Contacts.Read` in Azure. `accounts` reports `contacts`, `status` reports `contactsGranted`.
- Tool count 82 → 84.
- **Failure log.** Every failed tool call (rejected arguments, refusals, provider errors; reads and writes) now appends
  a `failed: true` audit entry with the tool, account, actor, `errorKind` (`validation` or `error`), the error
  (secrets and URL query strings redacted, at most 500 characters) and allow-listed argument metadata (ids, paths,
  counts, the mail subject), never bodies, html, cell values, text or base64 content. Capped at 10 per tool and 60 in
  all per minute per server instance (`droppedFailures` counts the rest); a failed log write never hides the
  original error. `audit` gains `failedOnly`; `undo` refuses failed entries.
- **`mail_followups`** (read): sent threads still awaiting a reply, across all Gmail and Outlook accounts in parallel
  or one `account`: the last message is from the account or an accepted alias, `olderThanDays` (default 3) to
  `withinDays` (default 30) old; `query`, `excludeAutomated`; per-account errors and `partial`.

## 1.9.0 (2026-12-04)

Scheduled mail and mail merge.

- **Scheduled mail.** `sendAt` on `mail_send` (new message or `draftId`), `mail_reply` and `mail_forward` creates a
  real draft now and sends it at that time through the service kit's dispatcher (`/api/cron/dispatch`, same
  `CRON_SECRET` and Supabase store, same time rules and grace window). Only an encrypted row with the draft id, time
  and recipients is stored, never the subject or body. Mail mode `send` and the recipient allow-list are checked when
  scheduling and again at sending (on the draft's current recipients); a draft the owner sent or deleted makes the
  schedule `gone`, a late timer `missed` (draft kept). New tools `mail_scheduled` (read) and `mail_unschedule` (write,
  `dryRun`, audited; the draft stays). `/outbox` lists scheduled mail with a Cancel schedule button.
- **`mail_merge`.** One message per Google Sheet row (or inline rows, max 500) from `{{column}}` /
  `{{column|fallback}}` templates; values HTML-escaped in `html`, line breaks stripped from the subject. `deliver`:
  `draft` (default), `send` or `schedule` (with `spacingSeconds`). `dryRun` defaults to true and reports previews and
  per-row problems (missing, invalid, duplicate, not allowed). Gated by mail mode and the allow-list per row; a daily
  cap per account (`CROSSDRIVE_MERGE_DAILY_CAP`, default 400); stops on the provider's rate/quota error; sliced at
  about 45 s with `resume.startRow`. Optional `trackColumn` writes each row's status back to the sheet (RAW). Audit:
  one entry per call plus recipients and the subject template per message, never bodies or other row values.
- Tool count 79 → 82. No new Google or Microsoft scopes.

Mail parity: sender identity, signatures, aliases, drafts, forwarding, inline images, labels.

- **Sender name.** `From` now carries a display name: the sender name the owner sets on the account's card on
  `/connect` (new, owner-only, audited), else Gmail's send-as display name (Outlook: the account's `/me` display name).
  The send-as list is read at most once per request.
- **Signatures.** `signature` (default true) on `mail_draft`, `mail_draft_update`, `mail_send`, `mail_reply` and
  `mail_forward` appends the sending address's signature: the one set on `/connect` (plain text or HTML; new,
  owner-only, its text kept out of the audit log), else Gmail's send-as signature, sanitised. Plain part: `-- ` line;
  HTML part: `<br><br>`. Outlook has no signature API: `/connect` only. Results report `from`, `signature` and
  `warnings` (sent with the bare address when the settings cannot be read).
- **Send-as aliases.** New read tool `mail_aliases`; `from` on the compose tools must be the account's own address or a
  verified send-as alias, checked in code (Outlook: own address only). Name and signature follow the alias; the audit
  entry records it as `sender`.
- **Drafts.** New read tool `mail_drafts` (paged). New write tools `mail_draft_update` (replaces the content and keeps a
  reply draft's thread and headers; on Outlook a new draft replaces the old one, which moves to Deleted Items) and
  `mail_draft_discard` (moves the draft's message to Trash, or Deleted Items on Outlook; never Gmail's permanent
  `drafts.delete`). Both take `dryRun`, are audited and work in mail mode `draft`.
- **`mail_forward`.** Forwards a message with a "Forwarded message" block, the original body (HTML sanitised, else
  text) and its attachments (`includeAttachments`, default true; inline images stay inline; over 20 MB refused). Gated
  like `mail_send` (or `asDraft`), recipient allow-list applied, `dryRun`, audited.
- **Inline images and generated attachments.** `attachments` entries take `inline: true` and `cid` (sent as
  `multipart/related`, referenced as `cid:` in `html`), and a new `{ filename, mimeType, contentBase64 }` form (10 MB
  each, counted in the 20 MB total).
- **`mail_label_create`.** Creates a Gmail label, idempotently; `dryRun`; audited. Refused on Outlook (categories need
  `MailboxSettings.ReadWrite`, which is not requested). No new Google or Microsoft scopes.

- **Edit Google Sheets and Docs.** New tools `sheet_read`, `sheet_append`, `sheet_update`, `sheet_create`,
  `sheet_add_tab`, `doc_append`, `doc_replace_text` and `doc_create` read and change the content of Google Sheets and
  Docs on Google accounts (Excel and Word files are refused with a hint). Writes refuse read-only accounts, take
  `dryRun` and are audited with ids, ranges and counts, never cell values or text. They need the Google Sheets API and
  Google Docs API enabled in your Google Cloud project (no new scope); until then they answer with an error naming the
  API to enable. See docs/tools.md, "Sheets and Docs".
- **Calendar (optional grant).** Six new tools on Google accounts, and in beta on Outlook: `calendar_list`,
  `calendar_events` (one or all accounts in parallel, with per-account errors and `partial`), `calendar_freebusy`
  (busy blocks and free gaps across accounts and shared calendars), `calendar_event_create` (Meet or Teams link,
  RRULE on Google), `calendar_event_update` and `calendar_event_respond`. Writes follow the account's mode, take
  `dryRun`, send no invitations unless `sendUpdates` asks (then the recipient allow-list applies) and are audited
  without descriptions. No delete or cancel tool. Event text is returned as untrusted data.
- **New scope, asked for only when granted:** Google `https://www.googleapis.com/auth/calendar.events` (add it to the
  OAuth consent screen and enable the Google Calendar API in the Cloud project) and Microsoft `Calendars.ReadWrite`
  (add the delegated permission to the Azure app). `/connect` shows **Reconnect (grant Calendar)** on accounts without
  it and an **Also grant Calendar** box on the connect forms (`calendar=1` on the start routes); `accounts` and
  `status` report the grant. A missing Calendar API is reported as such.

## 1.8.0 (2026-12-04)

Tables and HTML in e-mail.

- **Markdown tables and headings in mail bodies.** The HTML part that `mail_draft`, `mail_send` and `mail_reply` render
  from `body` now turns GitHub-style pipe tables (header row, `|---|:---:|---:|` separator with alignment, body rows;
  `\|` for a literal pipe) into an e-mail-safe bordered table, and `# `, `## `, `### ` lines into headings. Lines with
  a `|` but no separator row stay text.
- **`html` on `mail_draft`, `mail_send` and `mail_reply`.** Your own HTML (up to 500,000 characters) for the HTML part,
  sanitised first: scripts, frames, plug-ins, SVG/MathML and form controls removed, `on*` attributes and
  `javascript:`/`vbscript:`/`data:` URLs (inline images excepted) stripped, `<style>`, tables and inline styles kept
  with script-capable CSS removed. `body` becomes optional when `html` is given (the plain-text part is then derived
  from the HTML). Works on Gmail and Outlook accounts alike, since both send the MIME message Crossdrive builds.
  `mail_send` with `draftId` refuses `html` like the other message fields. The audit log still holds no bodies.

## 1.7.0 (2026-11-30)

Bluesky, Mastodon and Threads. **None of this has been tested against live accounts**: the tests run against fakes built
from the platforms' current documentation.

- **Bluesky (beta).** One label per account, signed in with a handle and an **app password** (atproto.com still supports
  them for single-purpose tools; they may be withdrawn). Read: `bluesky_profile`, `bluesky_posts`, `bluesky_thread`,
  `bluesky_notifications`, `bluesky_search`. Write (publishing, with `sendAt`): `bluesky_post_create` (300 graphemes,
  links, mentions and tags with UTF-8 byte offsets, up to 4 Drive images of at most 2 MB with alt text, reply, quote,
  languages, self-label), `bluesky_post_thread` (2–10 chained posts; a failure lists exactly what went out),
  `bluesky_like`, `bluesky_repost`. See `docs/services/bluesky.md`.
- **Mastodon (beta).** One label per account on one instance (the only host it may reach), with an access token
  (`read write:statuses write:media write:favourites`; tokens do not expire). The instance's limits are read and
  enforced. Read: `mastodon_account`, `mastodon_instance`, `mastodon_statuses`, `mastodon_status`,
  `mastodon_notifications`, `mastodon_home`. Write (publishing, with `sendAt`): `mastodon_status_create` (visibility,
  content warning, language, reply, Drive images with descriptions, poll; `Idempotency-Key`; `direct` needs
  `allowDirect`), `mastodon_status_edit`, `mastodon_favourite`, `mastodon_boost`. Scheduling is the kit's `sendAt`, not
  Mastodon's `scheduled_at`. See `docs/services/mastodon.md`.
- **Threads (beta).** One label per profile, through your own Meta app (`CROSSDRIVE_THREADS_APP_ID` / `_SECRET`,
  redirect `/connect/service/threads/callback`, profile added as a tester). 60-day token, renewed on use once a week old;
  the card counts down to the reconnect. Read: `threads_profile`, `threads_posts`, `threads_thread`,
  `threads_publishing_limit`. Write (publishing, with `sendAt`): `threads_post_create` (500 characters, image, video or
  carousel; still-processing results name the follow-up), `threads_reply_create` (inside its own threads),
  `threads_post_publish_finish`. See `docs/services/threads.md`.
- **Kit:** `TokenAuth.session` (a short-lived session made from pasted secrets, cached in memory, fetched through a
  read-only client that may reach only the declared session endpoint); `OAuthAuth.afterExchange` (a further token step
  at connect) and `OAuthAuth.refreshAccessToken` (renewing a no-refresh-token service's access token on use, stored
  compare-and-set); both token hooks reach only the token endpoint's host. Existing services are unchanged.
- **Home page:** the rotating headline now lists 25 services (the keyframes use a 4% step).

## 1.6.0 (2026-11-30)

Approve now, post at a set time; Google Drive files as media; LinkedIn. **None of this has been tested against live
accounts or a live timer**: the tests run against fakes built from current documentation.

- **Scheduled sending (kit).** Every publishing service tool without its own scheduling takes `sendAt` (ISO 8601 with
  an explicit offset, 2 minutes to 60 days ahead). On "Ask me first" the item waits on `/outbox`; approving moves it to
  **Scheduled** without sending. On "Can act directly" it is scheduled at once. `POST /api/cron/dispatch` (bearer
  `CRON_SECRET`; 404 without it) sends due items oldest first, each behind a single-use marker so overlapping ticks
  cannot double-send, re-reading the account and re-checking first, within 40 s per tick. Items more than
  `CROSSDRIVE_SCHEDULE_GRACE_HOURS` (default 6) late, or still unapproved at their time, become **missed** (Send now /
  Cancel). Scheduled items do not expire. Without `CRON_SECRET`, or on the Blob store, `sendAt` is refused. Tools that
  keep their own scheduling (`nativeSchedule`): Facebook post create/update, YouTube privacy, Slack, Postiz. The
  `outbox` tool lists scheduled items without content; no tool approves, cancels or sends now. Timer health on
  `/setup` (off / on / stalled), a stalled banner on `/outbox`, `scheduler` in `/health`. Timer recipes in
  `deploy/scheduler/` (n8n workflow, Supabase pg_cron, crontab) and `docs/scheduling.md`; `vercel.json` adds a daily
  dispatcher call as a safety net only.
- **Media from Google Drive.** Instagram photo/carousel/reel, Telegram photo/document, WhatsApp media and Facebook post
  photos take, besides an https URL, a Drive file `{account, fileId}`. It is checked at preview and approval and
  copied, only when sent, to a random public link in the store's Supabase Storage (bucket `crossdrive-media`), removed
  after 24 hours or at once if the send fails. Type allowlist, `CROSSDRIVE_MEDIA_MAX_MB` (default 50). Audit: file id
  and size. Refused on the Blob store. `whatsapp_template_send` header media still takes a URL only.
- **LinkedIn (beta).** One label per page or for your own profile, chosen at connect (`page:<vanity>` or `me`), through
  your own app with only the Community Management API product (`CROSSDRIVE_LINKEDIN_CLIENT_ID` / `_SECRET`, redirect
  `/connect/service/linkedin/callback`). Read: `linkedin_author`, `linkedin_pages`, `linkedin_posts`, `linkedin_post`,
  `linkedin_post_social`, `linkedin_page_stats`. Write (publishing, with `sendAt`): `linkedin_post_create` (text, link
  card, 1–20 images or one PDF from Drive, uploaded straight to LinkedIn), `linkedin_post_update`, `linkedin_reshare`.
  Pinned `LinkedIn-Version: 202611` with a test that fails at 10 months. 60-day sign-ins: the card counts down to the
  reconnect. See `docs/services/linkedin.md`.
- **Kit:** `OAuthAuth.connectTarget` (one non-secret choice carried in the signed state to `onConnect`),
  `allowNoRefreshToken` and `trackReconnect`; `ServiceApi` streams upload bodies (sent once, never retried) and
  resolves credentials before marking a write as attempted, so an expired sign-in reads as "failed, not sent".

## 1.5.0 (2026-11-29)

Postiz behind Crossdrive, company grouping, a deploy kit for Postiz and a privacy page that covers every service.
**The Postiz service has not been tested against a live Postiz, and the deploy kit has never been run**; the tests
run against a fake of Postiz's public API and the kit was checked offline only.

- **Postiz (beta).** Your own self-hosted Postiz (open-source social scheduler) behind Crossdrive: the AI prepares
  posts, you approve them on `/outbox`, and only then does Crossdrive hand them to Postiz, which publishes on schedule
  to LinkedIn, Facebook, Instagram, Threads, YouTube, TikTok, Pinterest, Bluesky, Mastodon, Telegram, Discord, X and
  more through your own developer apps. Connected with the Postiz address (https, public host name; it becomes the
  label's only API host) and an API key, one label per Postiz organisation. Read: `postiz_channels`,
  `postiz_customers`, `postiz_posts` (state, platform error, public URL), `postiz_post`, `postiz_channel_rules`,
  `postiz_next_slot`, `postiz_media`, `postiz_channel_analytics`, `postiz_post_analytics`. Write:
  `postiz_post_schedule` (publishing; one call cross-posts to several channels with per-channel text, shared media and
  platform settings checked against the channel's schema; at least 5 minutes ahead or `next_slot`),
  `postiz_post_draft`, `postiz_post_reschedule` (publishing), `postiz_post_unschedule`, `postiz_media_import`.
  Nothing publishes immediately: the only create path refuses any type but `schedule` and `draft`, and the time is
  checked again at approval (a passed time is refused: reject and re-plan). Text is converted to Postiz's few HTML
  tags with everything else escaped. Nothing deletes posts, channels or media. See `docs/services/postiz.md`.
- **Company grouping.** Every connected account, of any provider, can carry an optional company or brand name, set on
  the account's card on `/connect` (audited as `admin_group`; kept on reconnect). The `accounts` and `status` tools
  return it, the MCP instructions list "labels by company", and `/connect` and `/outbox` get a "Group by: service |
  company" toggle (plain links, `?by=company`) and, on `/connect`, a count per company. No tool can change a group.
- **Deploy kit for Postiz** (`deploy/postiz/`): a lean docker-compose (pinned Postiz v2.26.0, Temporal 1.28.1 with
  visibility on PostgreSQL instead of Elasticsearch, one PostgreSQL 16 for Postiz and Temporal, Redis 7.2, memory
  limits, an internal network, no public port), the official Elasticsearch layout as an override, an optional bundled
  Caddy or one site block for an existing Caddy, `install.sh` (refuses to start when memory, disk or ports would not
  fit next to what already runs), `backup.sh`, `upgrade.sh`, and a README with a "Will it fit?" table, organisations
  per company and a per-platform checklist (LinkedIn first).
- **Privacy policy and terms.** `/privacy` now names every service of the registry (from the registry itself, with
  what each reads and may write), the approval queue and WhatsApp inbox retention (7 days, encrypted), what the audit
  log holds, that data goes only to the AI client and the platform it belongs to and is not used to train models, how
  to revoke access, and data deletion instructions at `/privacy#data-deletion`. A test fails when a registered service
  is missing. The operator's name and contact still come from `CROSSDRIVE_OPERATOR` / `CROSSDRIVE_CONTACT`. `/terms`
  points to the list and mentions Ask me first.

## 1.4.0 (2026-11-29)

An approval queue and six social and messaging services (beta). **None of the new services has been tested against a
live account yet**; their tests run against fakes of each API. The home page and README get a new headline: "Multiple
accounts across Gmail, Drive, Outlook, Slack, GitHub, HubSpot and more, all connected to any AI of your choice."

- **Ask me first: an approval queue for every service (beta).** Kit service labels get a third level between Read
  only and Can act directly: `approve` ("Ask me first: the AI prepares, you approve"). A write tool on such a label
  runs its checks and is queued instead of run; the result is `queued: true` with an `approvalId`. The new admin page
  `/outbox` (in the menu when signed in; `/connect` shows "Waiting for you") lists the items per account with the full
  preview as escaped text (media URLs as text, never loaded), who asked and when, and Approve and send / Reject /
  Reject all. Approval re-reads the account, re-runs the checks, sends once (single-use marker) and audits with the
  admin as actor, `requestedBy` and `approvalId`; a failure keeps the item with the error. Items are encrypted at rest
  (they hold message text), expire after 7 days, at most 50 per label and 200 KB each. No MCP tool approves, rejects
  or changes a level; the new read tool `outbox` lists waiting and recently decided items without their text. The
  conformance test now queues, approves, rejects and expires every write tool of every service. Store costs are in
  the `/setup` table.
- **Publishing tools.** Write tools can be marked `publishes` (Slack's post and schedule are); their descriptions and
  the `/connect` card recommend Ask me first. New kit options for service authors: `publishes`, `defaultRaiseTo`,
  `levels.approve`, `mediaUrlArg`, a token in the URL path (`pathSecret`, redacted in every error) and
  `retryAfterInBody`. A new catalogue category, Social & messaging.
- **Telegram bots (beta).** One label per bot, connected with the token from @BotFather. Read: `telegram_me`,
  `telegram_chat`, `telegram_updates` (never confirms updates, refuses while a webhook is set), `telegram_chat_admins`.
  Write (all publishing; Ask me first suggested): `telegram_message_send`, `telegram_photo_send` and
  `telegram_document_send` (by an https URL Telegram fetches itself), `telegram_message_edit`, `telegram_message_pin`.
  Nothing deletes messages, bans members, changes chat settings or manages webhooks. See `docs/services/telegram.md`.
- **Telegram personal accounts (beta, opt-in).** Off unless `CROSSDRIVE_TELEGRAM_USER=1`; the card warns that
  automating a personal account can get it limited or banned. Signed in on `/connect/telegramuser` with your own
  api_id / api_hash from my.telegram.org, the phone number, the login code and, if set, the two-step password (never
  stored). Read: `telegramuser_me`, `telegramuser_dialogs`, `telegramuser_chat`, `telegramuser_messages`,
  `telegramuser_search`, `telegramuser_contacts_search` (never phone numbers; broadcast channel posts are not read).
  Write: `telegramuser_message_send` and `telegramuser_message_reply` (publishing; existing chats and saved contacts
  only, at most 20 an hour and one per 3 seconds per label), `telegramuser_chat_mark_read`. Disconnect logs the session
  out on Telegram. See `docs/services/telegramuser.md`.
- **WhatsApp Business (beta).** The official Cloud API, one label per business number (system user token, phone number
  id, WhatsApp Business Account id). Read: `whatsapp_number` (health, quality, messaging limit, whether the inbox is
  on), `whatsapp_profile`, `whatsapp_templates`, `whatsapp_template`, `whatsapp_inbox`. Write: `whatsapp_text_send` and
  `whatsapp_media_send` (only inside the 24-hour customer service window), `whatsapp_template_send` (approved templates;
  **Meta charges per delivered template message**), `whatsapp_message_mark_read`. With the optional app secret, the new
  public webhook `/api/hooks/whatsapp/<label>` records incoming messages and statuses (signed with HMAC-SHA256 over the
  raw body, 404 for every refusal, encrypted, 7 days); its verify token is shown only on the `/connect` card. See
  `docs/services/whatsapp.md`.
- **Facebook Pages (beta).** One label per Page (system user token). Read: `facebook_page`, `facebook_posts`,
  `facebook_scheduled_posts`, `facebook_post`, `facebook_comments`, `facebook_page_insights`,
  `facebook_post_insights`. Write: `facebook_post_create` (now or scheduled; photos by URL), `facebook_post_update`
  (scheduled posts only), `facebook_comment_reply`, `facebook_comment_like`, `facebook_comment_hide`. The Page found at
  connect is stored, so the label stays bound to it. See `docs/services/facebook.md`.
- **Instagram (beta).** One label per professional account, through the same Graph client. Read: `instagram_account`,
  `instagram_media_list`, `instagram_media`, `instagram_comments`, `instagram_account_insights`,
  `instagram_media_insights`, `instagram_stories`, `instagram_tags`. Write: `instagram_photo_publish`,
  `instagram_carousel_publish`, `instagram_reel_publish` (by URL), `instagram_media_publish_finish` (for media still
  processing), `instagram_comment_reply`, `instagram_comment_hide`. See `docs/services/instagram.md`.
- **YouTube (beta).** Sign-in with your Google OAuth client: set `CROSSDRIVE_YOUTUBE_CLIENT_ID` / `_SECRET` to the
  same values as `GOOGLE_CLIENT_ID` / `_SECRET`, **add the redirect URI `<base>/connect/service/youtube/callback`**,
  enable the YouTube Data and Analytics APIs and add the scopes `youtube.readonly`, `youtube.force-ssl`,
  `yt-analytics.readonly`. Read: `youtube_channel`, `youtube_videos`, `youtube_video`, `youtube_comments`,
  `youtube_playlists`, `youtube_playlist_items`, `youtube_captions`, `youtube_analytics`. Write:
  `youtube_video_update`, `youtube_video_privacy_set` (privacy or schedule), `youtube_playlist_create`,
  `youtube_playlist_item_add`, `youtube_playlist_item_move`, `youtube_comment_reply`, `youtube_comment_post`,
  `youtube_comment_status_set`. No uploads: YouTube's upload session needs the access token on every chunk, and
  Crossdrive never hands tokens to the client. See `docs/services/youtube.md`.
- **Kit: "may have been sent".** The guarded HTTP and MTProto clients tell the outbox whether a write request had
  left the server when an approval failed. Before any write the item is `failed` and can be approved again; after one
  it is `unknown`, shown as "May have been sent" on `/outbox`, and only "Send again anyway…" (a second confirmation)
  retries it. The `outbox` tool reports the new state.
- **Kit: non-HTTP transports.** `transport` and `rpc.ts` (declared read, write and revoke operations, read-only in
  read tools, plan() and checks, one connection per call, always closed) for Telegram personal accounts; a multi-step
  sign-in kind (`steps`) with encrypted pending state (10 minutes per step, 15 in all, bound to the admin).
- **Kit: send limits.** `sendLimit` caps publishing tools per label, claimed when the send really happens; two sends
  racing for neighbouring slots check each other, so at most one goes out.
- **Kit: per-account records and owner-only card facts.** `records.ts` keeps a service's data encrypted under
  `service-data/` and removes it at disconnect (the WhatsApp inbox); `adminDetails` shows owner-only facts on a
  `/connect` card; `verify()` may return non-secret `config` to store at connect.
- **New dependency: `@mtcute/node` 0.32.8 (MIT).** About 4 MB of JavaScript is traced into the server functions
  (its optional `better-sqlite3` build script is skipped and its native binding never loaded); it is imported only
  when a Telegram personal-account call or sign-in step runs. All 50 added packages are MIT, ISC, BSD or Apache-2.0
  (`expand-template` is MIT OR WTFPL).
- **Home page and README.** New hero with a rotating service name (pure CSS, a static sentence for reduced motion and
  screen readers), "Self-hosted MCP server · Open source", the new services as beta chips, a line about Ask me first
  and "Works with AI clients that support MCP connectors. Tested with Claude." near the connect section.

## 1.3.0 (2026-11-29)

Nine work and money services (beta), a first-party visit counter and a new home page. **None of the new services has
been tested against a live account yet**; their tests run against fakes of each API.

- **Services kit (beta).** A shared framework for connecting work tools under labels, next to files and mail. A
  service is declared once (`src/lib/services/<id>/`, one line in `src/lib/services/index.ts`) and the server applies
  every rule to every tool: the label must belong to that service, the label's level (`read`, the default, or `write`)
  is read fresh before any request, write tools get `dryRun` and an audit entry (service, target, summary; never
  content or credentials), results are wrapped as untrusted content and truncated, and all requests go through one
  guarded client (https to the service's hosts only, no redirects elsewhere, no HTTP DELETE, timeouts, `Retry-After`,
  credentials redacted from errors). A conformance test runs these checks against every registered service. Token
  services are connected by pasting a credential on `/connect` (verified first, stored encrypted, never shown again);
  oauth services get generic start and callback routes and refresh-token rotation. Tools of a service are offered only
  while one of its accounts is connected, and the MCP instructions name those labels and levels.
- **GitHub (beta).** Fine-grained or classic personal access token. Read: `github_repos`, `github_repo`,
  `github_tree`, `github_file`, `github_search`, `github_issues`, `github_issue`, `github_pulls`, `github_pull`,
  `github_commits`, `github_workflow_runs`. Write: `github_issue_create`, `github_issue_update`, `github_comment`,
  `github_branch_create`, `github_file_put` (never on the default branch), `github_pull_create` (draft by default).
  Nothing merges, deletes, force-pushes or touches settings, secrets or releases. See `docs/services/github.md`.
- **Slack (beta).** Token of a small app you create per workspace. Read: `slack_conversations`,
  `slack_conversation`, `slack_history`, `slack_thread`, `slack_search`, `slack_users`, `slack_permalink`,
  `slack_files`, `slack_pins`. Write: `slack_message_post`, `slack_message_schedule`, `slack_reaction_add`; broadcast
  mentions need `allowBroadcast=true`. No editing or deleting messages, no channel or member management. See
  `docs/services/slack.md`.
- **Notion (beta).** Internal integration secret. Read: `notion_search`, `notion_page`, `notion_page_content`,
  `notion_database`, `notion_query`, `notion_comments`, `notion_users`. Write: `notion_page_create`,
  `notion_blocks_append`, `notion_page_update`, `notion_comment`, `notion_page_trash` and `notion_page_restore`
  (Notion's own trash, restorable for 30 days). No schema, sharing or settings changes. See `docs/services/notion.md`.
- **Linear (beta).** Personal API key. Read: `linear_teams`, `linear_projects`, `linear_project`, `linear_cycles`,
  `linear_issues`, `linear_my_issues`, `linear_issue`, `linear_users`, `linear_initiatives`. Write:
  `linear_issue_create`, `linear_issue_update`, `linear_comment`, `linear_project_update_create`. Nothing is deleted,
  archived or cancelled. See `docs/services/linear.md`.
- **Jira & Confluence (beta).** Atlassian Cloud site, account e-mail and API token. Read: `atlassian_jira_projects`,
  `atlassian_jira_search`, `atlassian_jira_issue`, `atlassian_jira_users`, `atlassian_confluence_spaces`,
  `atlassian_confluence_search`, `atlassian_confluence_page`, `atlassian_confluence_children`,
  `atlassian_confluence_comments`. Write: `atlassian_jira_issue_create`, `atlassian_jira_issue_update`,
  `atlassian_jira_comment`, `atlassian_jira_transition`, `atlassian_confluence_page_create`,
  `atlassian_confluence_page_update`, `atlassian_confluence_comment`. No deletes, attachments, permissions or Data
  Center. See `docs/services/atlassian.md`.
- **HubSpot (beta).** Private app token per portal. Read: `hubspot_records`, `hubspot_record`, `hubspot_engagements`,
  `hubspot_pipelines`, `hubspot_owners`, `hubspot_properties`. Write: `hubspot_record_create`,
  `hubspot_record_update`, `hubspot_note_create`, `hubspot_task_create`, `hubspot_association_create`. No archiving,
  merges, marketing or settings. See `docs/services/hubspot.md`.
- **Stripe (beta, read only).** Restricted API key. `stripe_account`, `stripe_balance`, `stripe_balance_transactions`,
  `stripe_payouts`, `stripe_customers`, `stripe_invoices`, `stripe_subscriptions`, `stripe_charges`,
  `stripe_payment_intents`, `stripe_refunds`, `stripe_disputes`, `stripe_products`, `stripe_prices`,
  `stripe_revenue_summary`. Nothing can charge, refund, pay out or change anything. See `docs/services/stripe.md`.
- **Xero (beta, read only).** Sign-in with your own Xero app (`CROSSDRIVE_XERO_CLIENT_ID`,
  `CROSSDRIVE_XERO_CLIENT_SECRET`; redirect URI `<base>/connect/service/xero/callback`), one label per organisation,
  Xero's `.read` scopes only. `xero_organisation`, `xero_accounts`, `xero_contacts`, `xero_invoices`, `xero_bills`,
  `xero_invoice`, `xero_payments`, `xero_bank_accounts`, `xero_bank_transactions`, `xero_credit_notes`, `xero_report`.
  See `docs/services/xero.md`.
- **QuickBooks Online (beta, read only).** Sign-in with your own Intuit app (`CROSSDRIVE_QUICKBOOKS_CLIENT_ID`,
  `CROSSDRIVE_QUICKBOOKS_CLIENT_SECRET`; redirect URI `<base>/connect/service/quickbooks/callback`), one label per
  company. Works with sandbox companies until you have Intuit production keys (app assessment). `quickbooks_company`,
  `quickbooks_accounts`, `quickbooks_customers`, `quickbooks_vendors`, `quickbooks_invoices`, `quickbooks_bills`,
  `quickbooks_transaction`, `quickbooks_payments`, `quickbooks_bill_payments`, `quickbooks_purchases`,
  `quickbooks_items`, `quickbooks_report`. Intuit has no read-only scope, so read only rests on Crossdrive: no write
  tools and a GET-only client. See `docs/services/quickbooks.md`.
- **Read-only POST endpoints.** A service may declare the few endpoints that read over POST (`readOnlyPosts`: a search,
  a database query, a GraphQL endpoint). Read tools and dry runs may call only those; a GraphQL body must hold query
  operations only, mutations are refused. See `docs/services/README.md`.
- **`/connect` catalogue.** The service menu is a compact catalogue grouped by category (Files & mail, Work tools,
  Code, Money, Data): each service is a small card with its state (connected count, Ready to connect, or Needs setup
  with the missing variable names) and its connect form opens in place. Token forms use password inputs, show where to
  create the token and the minimal permissions per level. Read-only services (Stripe, Xero, QuickBooks) show no level
  switch. The overview counts only services that have accounts; connected-account groups are collapsible and start
  folded when more than eight accounts are connected, except groups that need attention.
- **Visit stats.** First-party counter for the public pages (no cookies, no third-party requests, no IP stored; daily
  salted HyperLogLog for unique visitors), admin-only `/stats` and `/api/stats`, daily compaction cron at
  `/api/stats/compact` (00:47 UTC, `vercel.json`; protected by `CRON_SECRET` when set). Recorded by a Node-runtime
  `middleware.ts` on `/`, `/setup`, `/privacy` and `/terms` only. On with the Supabase store only. See `docs/stats.md`.
- **New home page and pitch.** "One connector for all your accounts": what the AI can and cannot do, the supported
  services with their state, and the same message at the top of the README and in the site metadata.
- **Kit fixes.** A refresh-token compare-and-set conflict is no longer mistaken for a save: when another instance
  rotated first its token is kept, this call still uses its own access token, and the newly issued refresh token stays
  in memory as a fallback; a store that keeps failing makes the refresh fail loudly. Supabase organisations had the
  same flaw and share the fix (`src/lib/providers/rotation.ts`). QuickBooks revokes with the JSON body Intuit
  documents. Throttling answers are not retried when `Retry-After` asks for more than 20 seconds or the service marks
  a daily limit (Xero); 529 "overloaded" (Notion) is retried like 503.
- New routes: `POST /connect/service/<id>` (token services; admin session, CSRF and Origin checks as on
  `/connect/action`), `GET /connect/service/<id>/start` and `/callback` (OAuth services), `/stats`, `/api/stats`,
  `/api/stats/compact`. New variables: `CROSSDRIVE_XERO_CLIENT_ID`, `CROSSDRIVE_XERO_CLIENT_SECRET`,
  `CROSSDRIVE_QUICKBOOKS_CLIENT_ID`, `CROSSDRIVE_QUICKBOOKS_CLIENT_SECRET` (optional) and `CRON_SECRET` (optional).
  Audit entries gain `service`, `target` and `summary`.

## 1.2.0 (2026-11-29)

- **Redesigned `/connect`.** The admin page opens with an overview in plain words: accounts connected in total and per
  service, whether everything works or a list of what needs attention (an account that needs reconnecting, mail not
  granted, Google sign-in not set up, configuration warnings), where Crossdrive keeps its data with a one-line
  consequence, and the server version. Below it a menu of services (Google Drive & Gmail, Microsoft OneDrive & Outlook,
  Dropbox, Supabase; the last three marked Beta), each with what it gives, how many accounts are connected and its own
  Connect form with the label rule spelled out. A service the server lacks variables for shows **Needs setup**, names
  the missing variables and links its guide instead of a button that would fail. Connected accounts are grouped by
  service, one card each with a plain status ("Working", "Needs reconnecting", "Read only", "Drafts only", "Mail not
  granted") and the existing controls as switches with a one-line explanation; options that widen access (edit,
  sending mail, SQL writes, managing projects) and disconnecting are drawn differently and say so to screen readers.
  The page is wider on desktop, works at phone width, follows light and dark mode and needs no JavaScript. Routes, form
  actions, the CSRF and Origin checks and the admin session check are unchanged. `/setup` uses the same visual
  language and adds a storage section.
- **Honest about storage.** `/setup` presents Vercel Blob as the easy start and Supabase as the store for regular use,
  quotes Vercel's Hobby Blob allowances (1 GB storage, 10,000 simple and 2,000 advanced operations, 10 GB transfer a
  month, as of 2026-09-23; the store is paused until 30 days have passed when exceeded), shows what each kind of call
  costs in store operations (counted from the code) and a five-step "Move to Supabase (free)" path. The same is in
  `README.md`, `docs/setup-vercel.md` and `docs/setup-supabase.md`. With Blob, `/health` and the `status` tool add an
  informational `notices` entry (it does not make `ok` false) and `/connect` shows it in the overview; the in-memory
  store keeps its loud warning.
- **Publishable key trap.** A `CROSSDRIVE_SUPABASE_SERVICE_KEY` that starts with `sb_publishable_`, or a legacy JWT key
  whose role is `anon`, now fails the store check on `/setup`, warns on `/health` and in `status`, and makes the store
  refuse to start with "looks like the publishable key ... use the secret key that starts with sb_secret_", without
  ever printing the value. A 401 or `42501` answer from Supabase names the same likely cause.
- The redesign and the storage changes add no variables, routes, scopes or redirect URIs (the Supabase organisations
  entry below does).
- **Fix:** `inbox`, `changes` and `duplicates` with `acrossAccounts` no longer break once a OneDrive, Dropbox or
  Supabase account is connected. Called without `account` / `accounts`, they now cover the Google accounts and list
  the others under `skipped` with a short note, as `find` already did (`inbox` and `changes` used to fail outright;
  `duplicates` reported every such account under `errors`). Naming such a label explicitly still gives the clear
  "works on Google accounts only" error.
- **Supabase organisations (BETA).** Each Supabase organisation can be connected on `/connect` under its own label
  (Supabase's OAuth flow for integrations, PKCE, one authorisation per organisation), so several organisations, paid
  and free, are reachable side by side. New `supabase_*` tools, each taking `account`: read level `supabase_projects`,
  `supabase_project`, `supabase_tables`, `supabase_extensions`, `supabase_migrations`, `supabase_query` (read-only,
  gated in code and run through the API's read-only endpoint), `supabase_logs`, `supabase_advisors`,
  `supabase_api_info` (publishable keys only), `supabase_types`; write level `supabase_execute_sql`,
  `supabase_apply_migration`; manage level `supabase_create_project` (dry run shows the plan, real run needs
  `confirmCost: true`), `supabase_pause_project`, `supabase_restore_project`. New labels start at level `read`; the
  level is changed on the label's card. Every project call is checked against the label's organisation; write and
  manage calls accept `dryRun` and are audited with a SHA-256 fingerprint of the SQL, never its text. No tool deletes a
  project, branch, organisation or backup. Supabase labels are refused by the Drive, mail and `cloud_*` tools, and
  other labels by the `supabase_*` tools. New env vars **`CROSSDRIVE_SUPABASE_OAUTH_CLIENT_ID`** and
  **`CROSSDRIVE_SUPABASE_OAUTH_CLIENT_SECRET`**; new routes `/connect/supabase/start` and `/connect/supabase/callback`.
  **Register `https://<deployment>/connect/supabase/callback` as the OAuth app's callback URL in the Supabase
  dashboard, then redeploy.** `/health` adds `supabaseAccounts`. Tested against a fake of the Management API, not yet
  against a live Supabase account. See `docs/setup-supabase-orgs.md`.

## 1.1.0 (2026-11-29)

- **Supabase store (recommended, free).** Crossdrive can now keep its records (the encrypted account list, the audit
  log and its OAuth/temporary-grant bookkeeping) in a free Supabase Postgres project instead of Vercel Blob, reached
  through Supabase's REST API with plain `fetch` (no new dependency). Vercel Blob on the Hobby plan allows only a few
  thousand operations a month; an active deployment exhausts them and Vercel then blocks the store, so every call
  fails with `Vercel Blob: Failed to fetch blob: 403 Forbidden`. To switch: run `supabase/schema.sql` once in the
  project's SQL editor, set **`CROSSDRIVE_SUPABASE_URL`** and **`CROSSDRIVE_SUPABASE_SERVICE_KEY`** (service-role
  key, server-side only) and **redeploy**. Supabase is used when both are set, else Blob when
  `BLOB_READ_WRITE_TOKEN` is set, else memory; `/health`, `/setup` and `status` report `supabase`. The new store
  starts empty: reconnect accounts on `/connect`, or copy everything across with `scripts/blob-to-supabase.mjs`
  once the Blob store is readable again (it skips existing paths and deletes nothing). A daily Vercel cron in
  `vercel.json` requests `/health`, which reads the store once, so Supabase does not pause the free project. See
  `docs/setup-supabase.md`. Blob and the in-memory store behave as before. No redirect URI or scope changes.
- **Outlook mail (BETA).** The `mail_*` tools now work on Microsoft accounts: search, read, attachments, labels
  (folders, read state, flag and categories), drafts, send and reply, with the same mail modes, recipient allowlist,
  audit entries and trash-only rule as Gmail. Connect several Outlook mailboxes, each under its own label. The
  Microsoft consent now also asks for `Mail.ReadWrite` and `Mail.Send`: **add both delegated permissions to the Azure
  app**, then use **Reconnect (grant Outlook mail)** on each existing Microsoft account. Existing accounts keep working
  with their files-only grant until then; `mail=0` on `/connect/microsoft/start` connects OneDrive only. Mail
  attachments can now come from OneDrive or Dropbox files too. Tested against a fake of Microsoft Graph, not yet
  against live mailboxes.
- Every tool now states all four MCP annotation hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`) explicitly, filled in one place when tools are registered; directories such as OpenAI's require
  them. Reads are idempotent and never destructive, `audit` is closed-world, everything else talks to provider APIs.
  The hints stay advisory: safety is still enforced in code.
- Docs: the "Do you need this?" section in the README and on the landing page now opens with when you need
  Crossdrive (your assistant has no multi-account option yet, or you want more than three accounts) instead of
  "Perhaps not".
- Docs: repositioned the README, landing page and launch texts. The old headline ("Claude's Drive connector sees one
  Google account. Crossdrive sees all of them") is gone, because as of mid-November 2026 there are user reports
  (unconfirmed by Anthropic's documentation) that the built-in Gmail and Drive connectors are gaining several accounts.
  Crossdrive is now described by what holds either way: every account under a label, rules per account enforced on the
  server, operations between accounts, and no tie to one AI vendor. A "Do you need this?" section says when the
  built-in connector is the simpler choice, and the comparison table is re-dated with unknowns marked as not known.
- The logo is now served as `/favicon.ico` (16-256 px), PNG and apple-touch icons with `<link>` tags and a web manifest, as MCP `serverInfo.icons` (with `title`, `description` and `websiteUrl`), and the OAuth metadata links the privacy policy and terms.

## 1.0.1 (2026-11-12)

**Upgrade if you run 1.0.0.** Two problems in 1.0.0 matter to every user:

- **The consent screen could not be approved in Chrome** (and probably other Chromium browsers). Approve always ended
  on "Consent must be given from this site.", so no OAuth client could connect; only static bearer tokens worked.
- **A read-only account used as the source of a cross-account copy received a temporary writer grant.** `copy` and
  `transfer` between two Google accounts gave the destination account *writer* access to the source file, or to the
  whole source folder, even when the source account was set to read-only.

Both are fixed in 1.0.1, and the fixes were observed on live Google accounts. No environment variable or redirect URI
changes are required.

### Security

- **Read-only copy sources are never modified.** Before, the writer grant changed the item's `modifiedTime`, a folder
  stayed shared as writer until the copy finished (or for good if the client stopped following the resume cursor), a
  failed removal was ignored, and the grant for a single file was not audited. Now:
  - A read-only source is streamed through the server (download as the source, chunked resumable upload as the
    destination), files and folder trees alike, with the same resume cursor. No permission is created on it.
  - Google Docs/Sheets/Slides from a read-only source are exported to docx/xlsx/pptx and imported back as native files,
    flagged "converted (export/import): comments, revision history and some formatting are not preserved". Forms and
    other types without an import path, and shortcuts, are listed in `notCopied` with the reason. The dry run predicts
    all of this.
  - A writable source grants `reader` (never writer) on one file at a time and removes it in a `finally` path. Folders
    are never shared. A file with `copyRequiresWriterPermission` is streamed instead. A removal that fails is reported
    loudly with the permission id and the `unshare` call that removes it.
  - An expiry is set on that grant only where Google allows it (Google Workspace). Consumer Gmail accounts refuse one,
    so there the protection is the immediate removal plus the leftover listing in `status`; the dry run says "expiry:
    only if the account allows it". (Earlier 1.0.1 builds promised a 4-hour expiry in every case.)
  - Every temporary grant and removal is audited (`temp_grant`, `temp_grant_removed`, `temp_grant_remove_failed`).
  - `status` and `permissions` list leftover grants after checking them against Drive.
  - A folder copy resumed with a cursor from an earlier 1.0.1 build removes the old folder-wide writer share first.
  - `trashOriginal` / `move: true` from a read-only source, and any copy or transfer into a read-only account, are
    refused, dry runs included.
- **Unknown tool arguments are rejected instead of ignored.** In 1.0.0 an argument a tool did not know was dropped
  silently; in a live test `mkdir {path: ...}` (it takes `parentPath`) created the folder at the My Drive root. Every
  tool, including batch items and nested objects such as `saveTo`, now refuses an unknown argument before anything runs,
  names it, lists the accepted ones and suggests the likely intended one ("did you mean parentPath?").
- **Write destinations are explicit.** `mkdir` needs `parentPath` or `parentId`, `move` (also in `batch`) needs `toPath`
  or `toFolderId`, and `upload_begin` needs `path` or `folderId`. Before, `mkdir` defaulted to the My Drive root and
  `move` to the inbox folder. `put` keeps its documented default, the inbox folder.
- **Consent screen.** The page sent `Referrer-Policy: no-referrer`, which makes Chrome send `Origin: null` on the form
  POST, and the server refused that. The page now uses `strict-origin`, and the approval no longer depends on the
  `Origin` header alone: showing the page sets a short-lived, HttpOnly, SameSite=Lax cookie that the signed consent
  token is bound to, and Approve needs both. A request from another site is still refused, and each consent screen can
  be answered only once. Approve in the same browser that showed the screen, with cookies enabled for the site.
- The connect page's form check had the same weakness (`Origin: null` refused); it now relies on its session-bound
  token in that case and still refuses other sites.
- **Read-only mode, mail mode and disconnects apply at once.** In 1.0.0 each server instance cached the account list
  for up to 60 seconds, so a write could still go through on an account that had just been switched to read-only (seen
  in a live test: a folder was created). Every write now reads the account's mode fresh.
- Authorization codes can be redeemed only once; a second redemption gets `invalid_grant`. Refresh tokens are
  unchanged (not rotated), so one client can still refresh from several processes at once.
- Every route sends `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy` and `Permissions-Policy`
  headers.
- Patched transitive dependencies: postcss, zod, minimatch.

### Fixed

- `audit` took about 55 seconds on a young log (a client could time out); it now lists the days that have entries once
  instead of probing all 60 days one by one, and stops once it has enough entries. Old per-day log files are still read.
- `duplicates` with `acrossAccounts` could not be narrowed: it ignored `path` and `folderId`, sorted groups largest
  first, and was cut at the 60,000-character result limit, so small duplicates never appeared. Now `path`/`paths`
  (`label:/folder`) or `account` + `folderId` limit an account to one folder tree, and `accounts` picks the accounts.
  Groups come `limit` at a time (default 25) with `page.totalGroups`, `page.hasMore` and a `page.cursor`, so nothing is
  cut silently. Accounts are scanned in parallel, at most four at a time.
- `put` with `contentBase64` and no `mimeType` stored PDFs and Office files as `text/plain`; the type now comes from the
  file extension. `put` also returns its `auditId`.
- `find` no longer returns an item twice across pages, and each page is sorted newest first.
- `drives` on a consumer Gmail account returns the promised note with its empty list.
- Items whose owner Drive does not reveal were reported as yours (`owner: "me"`, `shared: false`); only
  `ownedByMe: true` or an owner entry matching the account now counts as "me", Shared Drive items show
  `shared drive "<name>"` as owner, and anything from "Shared with me" is always `shared: true`.
- A read-only client that asks `mail_read` / `mail_attachment` to save to Drive gets a clear error instead of having the
  request silently ignored.
- `transfer` with `dryRun` refuses a read-only destination (or a read-only source with `move: true`) exactly like the
  real run, instead of reporting no issues.
- `transfer` results list the destination path of each created file in `created[]`, not the source path.
- After a move, rename or trash, the server instance that made it drops its cached paths for that account, so its next
  results show the new paths. Other instances can still show an old path for up to five minutes.
- An invalid or expired bearer token gets "Invalid or expired access token" instead of "No authorization provided".
- Pressing Back after answering the consent screen shows "This request was already answered" (HTTP 409) instead of
  sending the client a `server_error`.
- The consent screen is styled (the page's security policy had blocked the site stylesheet).
- `/connect` no longer tells you to open `/connect` when no account is connected.
- `read` on an xlsx lists the workbook's sheet names.
- The display font is bundled with the repo; builds no longer fetch Google Fonts (a redeploy failed on that).

### Changed

- `copy` results have `method` (`same`, `share` or `stream`). Streamed copies return the transfer engine's counters
  (`copied`, `converted`, `notCopied`, `resume`).
- `/connect` separates signing in from connecting: the add-account form comes first, a progress line shows the three
  steps, a notice says when the signed-in e-mail is not connected yet (with a one-click connect), and each connection
  or failed consent ends on a banner naming the e-mail, label and access, or the reason.
- `CROSSDRIVE_BASE_URL` is optional on Vercel: when it is unset, Crossdrive uses Vercel's production domain
  (`VERCEL_PROJECT_PRODUCTION_URL`), so the first deploy no longer needs a second deploy to set it. An explicit value
  still wins; set it for a custom domain. `/setup`, `/health` and the `status` tool show the Vercel value as passing, and
  the "host differs" warning shows the current value and says it must be the deployment's own address, not the GitHub
  repository URL. The Deploy button no longer asks for it.
- `/setup` checks the shape of `GOOGLE_CLIENT_ID` (must end in `.apps.googleusercontent.com`) and
  `GOOGLE_CLIENT_SECRET` (not empty, no whitespace, no placeholder text such as `PASTE_CLIENT_ID`), without printing
  either value. A secret without the `GOCSPX-` prefix is marked "check", not "fail". `/connect` and the sign-in routes
  show a configuration error pointing to `/setup` instead of sending you to Google's "Error 401: invalid_client".

### Docs

- README: a "What has been tested" section (four live rounds on 12 November 2026), the list of what has not been
  verified live, and the limits found in those rounds.
- The temporary-grant expiry is described as it behaves: set only where Google allows it.
- The audit log stores mail recipients, subjects and attachment names; tools that take `account` need it even with a
  labelled path; connecting several Google accounts needs each signed in to the browser; `shared` means "owned by
  someone else", not "has collaborators"; argument names differ between tools, and unknown ones are rejected.
- Setup docs updated for the base-URL and client-id checks (README, setup-vercel, setup-google troubleshooting for
  `invalid_client`, `.env.example`).

## 1.0.0 - Crossdrive (2026-11-10)

The project is renamed from "Vault MCP" to **Crossdrive** and released under the MIT licence. This version generalises
the single-owner build into software anyone can deploy.

Breaking or notable for existing deployments:

- Environment variables use the `CROSSDRIVE_` prefix. The old `VAULT_` prefix is still accepted for every variable
  (`CROSSDRIVE_` wins when both are set). `GOOGLE_*`, `BLOB_READ_WRITE_TOKEN` and the new provider variables are
  unprefixed. Stored accounts, the audit log, the admin cookie and the OAuth scope strings (`vault`, `vault:read`) are
  unchanged, so issued tokens and sessions keep working after the upgrade.
- `scripts/bulk-upload.mjs` has no default server URL: pass `--url` or set `CROSSDRIVE_URL`; the token is
  `CROSSDRIVE_TOKEN` (`VAULT_URL` / `VAULT_TOKEN` still accepted).
- The MCP server reports its name as `crossdrive`; `/health` reports `service: "crossdrive"`.
- Account labels are no longer fixed. Any number of accounts can be connected under labels you choose
  (`^[a-z][a-z0-9-]{0,23}$`).
- The naming rule is now opt-in: set `CROSSDRIVE_NAMING_RULE=date-entity` to enforce `YYYY-MM-DD_Company_WhatItIs.ext`.
  The default is off.
- The inbox folder is configurable (`CROSSDRIVE_INBOX_FOLDER`).
- New accounts default to mail mode `draft`.

Added:

- Connect page: per-account mode (read-only or write) and mail mode (off, draft, send), reconnect, disconnect with
  Google token revocation, and a "disconnect everything" kill switch that works from a phone.
- Per-client consent screen showing the requesting client and its redirect host, with the option to downgrade the client
  to read-only.
- `/setup` checklist page.
- Tools: `status`, `tree`, `undo`; `duplicates` works across accounts.
- `find` returns per-account errors and `partial` instead of failing silently, with timeouts and paging; Shared Drives
  that cannot be reached return an explicit error.
- Retry with backoff on Google rate limits; response-size guard on every tool.
- `dryRun` on most write tools (see docs/tools.md for the ones without it).
- File and mail content returned wrapped as untrusted data.
- Optional recipient allowlist for sending mail (`CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS`).
- BETA: OneDrive and Dropbox accounts, the `transfer` tool and the `cloud_*` tools, connected on `/connect` with redirect
  URIs `<BASE_URL>/connect/microsoft/callback` and `<BASE_URL>/connect/dropbox/callback`. Not yet tested against live
  Microsoft or Dropbox accounts. Google-only tools refuse these accounts with a pointer to the `cloud_*` tools; `find`
  skips them; `status` checks their tokens; disconnect revokes Dropbox grants (Microsoft has no per-token revoke).
- Open-source project files: licence, contributing guide, security policy, code of conduct, CI workflow, issue and pull
  request templates, Dependabot configuration, setup guides and a Google verification pack.

Unchanged: no permanent delete, no forwarding filters, no fetching of URLs found inside documents.

## 0.5.2 — PDF extraction on Vercel (2026-11-10)

- **PDF text extraction works in production.** Every `read` of a PDF and every `mail_attachment` in text mode failed on
  Vercel with `DOMMatrix is not defined` since 0.1.0: pdf.js's default build (via `pdf-parse`) expects browser globals
  that Vercel's Node runtime does not have, and Vitest never exposed it. PDFs now go through `unpdf`, whose
  serverless pdf.js build needs none of them (`pdf-parse` removed; `unpdf` added to `serverExternalPackages`).
  Pages are joined by a blank line; `offset`/`maxChars` pagination is unchanged.
- **Scanned PDFs** (no text layer) no longer come back as empty text: `read` answers `content: null` with
  `No extractable text: this PDF has no text layer ...`, `mail_attachment` the same note plus the hint to `saveTo`.
- `scripts/check-pdf.mjs` runs the reader under plain `node` (no Vitest) against the fixtures or any PDF you pass, and
  prints whether `DOMMatrix`/`Path2D` exist in that runtime; use it whenever a parser changes.

Internals: `readers.ts` (`pdfText`, `NoTextError`, `NO_TEXT_LAYER`), fixtures `src/lib/testing/fixtures/{sample,scanned}.pdf`,
the Gmail fake serves binary attachments as latin1. 199 → 202 tests.

## 0.5.1 — fixes from the first live run (2026-11-10)

- **Cross-account folder copy no longer loses files to Drive's share propagation delay.** A writer share on the top
  folder reaches the children asynchronously, so the destination answered `404` for most files. `copy` now waits until
  the destination can read the first child (backoff 0.5/1/2/4/8 s), retries a file that answers 404/429/5xx three
  times with backoff, then shares that one file directly (writer, no e-mail), copies it and removes the share again.
  Anything still failing transiently stays in the `resume` cursor and is listed under `retrying`; `done` stays `false`
  (the temporary share stays too) for up to three resumes, after which the item is reported in `failures`. Permanent
  errors (e.g. 403) are reported at once as before.
- **`mail_attachment` no longer trusts `attachmentId`.** Gmail hands out a different id on every `messages.get`, so an
  id taken from `mail_read` moments earlier could already be stale. The tool re-fetches the message and selects the
  attachment by `partId`, `index` or `filename` (new optional arguments; `attachmentId` is optional and only a fallback,
  which still works for messages with a single attachment), then downloads with the fresh id. `mail_read` returns
  `partId` and `index` per attachment; `saveAttachmentsTo` always used ids from its own fetch.

Internals: `copytree.ts` (`waitForVisibility`, `copyOne`, `retry` in the cursor, `isTransient`), `mail.ts`
`AttachmentSelector`; the Drive fake can delay inherited permissions (`inheritDelay`) and choose the copy failure
status, the Gmail fake can hand out volatile attachment ids. 195 → 199 tests.

## 0.5.0 — folder copy, attachments, large uploads (2026-11-10)

Three new tools (33 in total) and three extended ones. Still no permanent delete; every write is audit-logged.

- **`copy` copies folders.** Breadth-first: subfolders re-created, files copied server-side, shortcuts re-created
  pointing at the same target, names preserved. Works in slices of `maxFiles` (default 150) items per call and returns
  `{copiedFiles, createdFolders, shortcuts, skipped, failures[], totals, done, resume}`; pass `resume` back until
  `done=true`. Cross-account copies share the top source folder with the destination account once (writer, no
  e-mail; Drive inherits it) and remove the share when done. Items already present at the destination with the same
  name and size are skipped, so a cut-off slice can simply be repeated. `dryRun=true` walks the tree (cap 5000) and
  returns files/folders/bytes and the number of calls. `trashOriginal` trashes only the top folder, only once done.
  Copying a folder into itself is refused; `batch` still copies single files only.
- **`mail_attachment`** `{account, messageId, attachmentId}` downloads one attachment (`messages.attachments.get`) and
  returns its text through the `read` readers (PDF/docx/xlsx/csv/txt), or metadata plus a note for images and other
  binaries. With `saveTo {account, path|folderId, name?, allowNonStandardName?}` the bytes become a Drive file
  (multipart up to 5 MB, resumable above), audit-logged with message id and size. **`mail_read`** gains
  `saveAttachmentsTo {account, path|folderId, prefix?}` that saves every attachment of the message or thread
  (`prefix_filename` keeps the naming rule satisfiable) and lists the created files with per-item errors. Read-only
  tokens get both tools without the saving fields.
- **Large uploads.** `upload_begin {account, path|folderId, name, mimeType, size}` validates the name and write access,
  opens a Drive resumable upload session with the account's token and returns the pre-authorised `uploadUrl`
  (`expiresInSeconds` about a week, `chunkBytes` 8 MiB, instructions); the client PUTs the bytes straight to Google
  with `Content-Range` headers and no credentials. `upload_finish {account, fileId}` fetches the metadata and audits
  the file (`upload_begin` audits the announced name/size). `put` accepts `sourceUrl` (https only, 200 MB cap): the
  server streams the URL into a resumable session in 256 KiB-aligned chunks. The MCP route now runs with
  `maxDuration = 300` (Fluid compute); a folder-copy slice stops itself after 240 s.
- **`scripts/bulk-upload.mjs`**: local bulk uploader (Node 20+, no dependencies) that mirrors a folder with `mkdir`,
  skips files already present with the same name and size, uploads via `upload_begin` + chunked PUT (retry/resume on
  308) + `upload_finish`, prints progress and writes a manifest CSV; `--dry-run`, `--concurrency`, `--include`,
  `--exclude`, `--allow-nonstandard-names`. Auth via `VAULT_URL` and `VAULT_TOKEN`.

Internals: `copytree.ts`, `upload.ts`, `scripts/lib/bulk.mjs`; `FILE_FIELDS` includes `shortcutDetails`; audit entries
gain `counts`/`done` (folder copies), `size`/`sourceUrl` (uploads) and `note`; the Drive fake learns permission
inheritance, upload sessions and external URLs, the Gmail fake serves attachment bytes. 162 → 195 tests.

## 0.4.0 — Gmail (2026-11-09)

Seven mail tools (30 in total) on the same Google OAuth client and account labels; read-only tokens get the three
read tools. Nothing permanently deletes mail.

- **Scopes.** Consent now asks for `drive`, `gmail.modify`, `gmail.compose` and `gmail.send` with
  `include_granted_scopes=true`; the granted set (parsed from the token response) is stored per account. Records from
  before 0.4.0 load as `scopes=["drive"]`. `/connect` shows a Gmail column and a **Grant Gmail access** button that
  re-runs consent for that account (`login_hint`, `prompt=consent`); `accounts` and `/health` report `gmail` per label.
  Mail tools answer `Gmail not granted for <label>; open /connect and grant Gmail access` until then.
- `mail_search` — Gmail query syntax, threads newest first with the newest message's id/from/to/subject/date/snippet,
  labels, unread, hasAttachments; paged.
- `mail_read` — a message or a whole thread: headers, plain-text body (HTML rendered to text), attachment metadata.
- `mail_labels` / `mail_label` — list labels; add/remove labels on a message or thread (archive = remove INBOX, trash =
  TRASH label, markRead).
- `mail_draft` — draft with text + HTML parts, optional reply threading (In-Reply-To/References/threadId) and Drive
  attachments downloaded through the owning account (Docs/Sheets/Slides exported to PDF, 20 MB total).
- `mail_send` — send a draft (`draftId`) or a new message; `account` is always explicit.
- `mail_reply` — reply to the newest message of a thread (Reply-To/From, reply-all minus self, `Re:` once).
- Every mail write is audit-logged with recipients, subject, attachment names and Gmail ids.

Internals: `gmail.ts` (REST client + parsers), `mail.ts` (context, scope gate, compose, reply, labels), `mime.ts`
(RFC 2822 builder, base64url, RFC 2047/2231, markdown-ish -> HTML, HTML -> text), `tools-mail.ts`, `toolkit.ts`
(shared `wrap`), `testing/fakeGmail.ts`. 111 → 162 tests. Each connected account must re-run consent once.

## 0.3.0 — reorganization toolkit (2026-11-09)

Ten new tools (23 in total), all audit-logged where they write. Still no permanent delete.

- `copy` — copy a file into a folder of the same or another connected account. Cross-account copies go through a
  temporary writer permission for the destination account and Drive's server-side `files.copy`; no bytes pass through
  the server. Google-native files keep their type. Folders are refused (no recursive copy yet). `trashOriginal` turns
  it into a cross-account move.
- `batch` — up to 100 `move`/`rename`/`trash`/`copy`/`mkdir` operations in one call. `dryRun=true` (default) previews
  every operation (resolved paths, current names, view-only check, destination exists) without changing anything;
  `dryRun=false` executes sequentially with per-item status and one shared `batchId` in the audit log.
- `permissions`, `share`, `unshare`, `transfer_ownership`, `shortcut` — list and change who has access, transfer
  ownership (direct inside a Workspace domain; pending-owner invitation for Gmail accounts and across domains),
  create Drive shortcuts.
- `duplicates` — read-only duplicate scan per account (md5, or name+size for Google-native files) with wasted bytes
  and a suggested copy to keep.
- `drives` — list an account's Shared Drives. New path form `label:drive/<Drive name>/Sub`; `list`, `find`, `mkdir`,
  `move`, `put`, `copy` work inside Shared Drives (`supportsAllDrives`/`includeItemsFromAllDrives` on every call).
- `changes` — files modified since `7d`/`24h`/a date across accounts, newest first.

Internals: `ctx.ts` (shared request context and result helpers), `ops.ts` (plan/apply write operations reused by
`batch`), `batch.ts`, `permissions.ts`, `duplicates.ts`, `changes.ts`; `testing/fakeDrive.ts` multi-account fake
for handler-level tests. 62 → 111 tests.

## 0.2.0 — shared-with-me support

`label:~shared/Top/Sub` paths, `shared` tool, `owner`/`shared`/`canEdit` on every result, view-only guard before
writes.

## 0.1.0

Initial release: remote MCP server over five Google Drives with OAuth 2.1, naming rule, inbox default, trash-only
delete and audit log.
