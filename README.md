<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/crossdrive-logo-dark.svg">
    <img src="public/brand/crossdrive-logo.svg" alt="Crossdrive" width="360">
  </picture>
</p>

<p align="center"><strong>Multiple accounts across Gmail, Drive, Outlook, Slack, GitHub, HubSpot and more, all connected to any AI of your choice.</strong><br>Self-hosted MCP server, source-available (fair-code).<br>Your AI can read everything and draft anything. It can't delete, and it can't send unless you allow it.</p>

<p align="center">
  <a href="https://github.com/vivek-gelp/crossdrive/actions/workflows/ci.yml"><img src="https://github.com/vivek-gelp/crossdrive/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-Sustainable%20Use%20(fair--code)-blue.svg" alt="Sustainable Use License (fair-code)"></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-remote%20server-5b4bdb.svg" alt="MCP remote server"></a>
  <a href="https://glama.ai/mcp/servers/vivek-gelp/crossdrive"><img src="https://glama.ai/mcp/servers/vivek-gelp/crossdrive/badges/score.svg" alt="vivek-gelp/crossdrive MCP server"></a>
  <a href="https://mcpservers.org/servers/vivek-gelp/crossdrive"><img src="https://mcpservers.org/badge.svg" alt="Listed on mcpservers.org"></a>
</p>

Multiple accounts across Gmail, Drive, Outlook, Slack, GitHub, HubSpot and more, all connected to any AI of your
choice. Self-hosted MCP server, source-available (fair-code).

Crossdrive is one self-hosted [MCP](https://modelcontextprotocol.io) server that connects your AI assistant to every
account you have, each under a label you choose: Google Drive, Gmail, Google Sheets and Docs, Google Calendar and Google Contacts today; in beta, Outlook, OneDrive, Dropbox, Hostinger mailboxes,
Supabase, work and money tools (GitHub, Slack, Notion, Linear, Jira and Confluence, HubSpot, and read-only Stripe,
Xero and QuickBooks) and social and messaging services (Telegram, WhatsApp Business, Facebook Pages, Instagram,
YouTube, LinkedIn, Bluesky, Mastodon, Threads and Postiz). Approve now, post at a set time: Crossdrive holds approved posts and sends them on time, poked by a timer you already run (docs/scheduling.md). Wider platform coverage comes through a self-hosted Postiz, with Crossdrive's approval
in front of it. The beta services have not been tested against live accounts yet. One connector, many accounts, many services. The lasting reason to use it is that the server, not the
chat app, decides what the AI may do with them.

### New in 1.11.0

- **Gmail filters.** `mail_filters`, `mail_filter_create` and `mail_filter_remove`: match on sender, recipient,
  subject, a search query or attachments, then label, archive, mark read or star. Forwarding and trashing can't be set up.
- **Out-of-office replies** on Gmail and Outlook: `mail_autoreply` shows the current reply, `mail_autoreply_set`
  turns it on (always or between two dates) or off.
- **Outlook labels.** `mail_label_create` now creates Outlook categories.
- These need the new optional **Mail settings** grant: tick **Also grant Mail settings** or use
  **Reconnect (grant Mail settings)** on `/connect`.
- Housekeeping: old upload-page records are pruned, and a mail-merge or template value that contains `{{...}}` is no
  longer filled a second time.

### New in 1.10.0

- **Attach files from your computer, even in a chat app.** `upload_begin` returns a link to a Crossdrive upload page
  (`/upload/<token>`, 30 minutes, one file, owner sign-in required): your browser sends the file to Drive, then the AI
  attaches it. `/connect` also has an "Upload a file" tile.
- **Proposals from templates.** `doc_from_template` fills `{{placeholders}}` in a Doc or Word template and saves the
  Doc and a PDF; `mail_merge` with `attachTemplate` attaches each prospect's own PDF to their message.
- **Convert and OCR.** `convert` turns Office files into Google files and Google files into PDF, Word, Excel or
  PowerPoint; `ocr` reads scanned PDFs and photos with Drive's own OCR.
- **Contacts (optional grant).** `contacts_find` and `contacts_resolve` find people across every account, including
  people you have e-mailed, so you can say "mail Shashank at IREDA". Read only.
- **Follow-ups.** `mail_followups` lists threads you sent that have had no reply for N days, across all accounts.
- **Failed calls are logged.** Refused or failed tool calls now leave an audit entry with the reason and safe ids only
  (never bodies, values or file contents); `audit` with `failedOnly` shows them.

### New in 1.9.0

- **Rich mail.** Markdown tables and headings in a plain-text body, or your own HTML (sanitised). Inline images
  (`cid:`) and attachments made on the fly, not only from Drive.
- **Proper sender identity.** Display name and signature per account (from Gmail or set on `/connect`), and send-as
  aliases with `from` (`mail_aliases` lists them).
- **Attach a file from your computer.** In a chat app Claude gives you an upload link (`upload_begin`); you open it,
  sign in, pick or drop the file, and it goes from your browser straight to Drive, ready to attach. `/upload` (linked
  on `/connect`) does the same without a chat.
- **Drafts and threads.** List, edit and discard drafts (discard moves to Trash), forward with the original
  attachments (`mail_forward`), create Gmail labels.
- **Scheduled mail and mail merge.** `sendAt` on send, reply and forward: a real draft is created now and sent on
  time. `mail_merge` sends one personal message per Sheet row with `{{column}}` placeholders, previews by default and
  stops at a daily cap.
- **Google Sheets and Docs.** Read, append, update and create sheets and tabs; append, find-and-replace and create
  docs. Needs the Sheets and Docs APIs enabled; no new consent.
- **Calendar.** Events across all accounts, free/busy with free slots, create and update events with Meet or Teams
  links, respond to invitations. Optional grant: Reconnect (grant Calendar) on `/connect`. No delete.
- **Contacts.** Find people across every account's contacts and "Other contacts" (people you have e-mailed), and turn
  names like "Shashank IREDA" into ranked addresses for To: fields. Read only. Optional grant: Reconnect (grant
  Contacts) on `/connect`.

See [docs/CHANGELOG.md](docs/CHANGELOG.md) for details and the owner steps.

### What makes it safe

Each rule is enforced in code before any provider is called, not requested in a prompt.

- **Trash is the only delete.** No tool permanently deletes a file or a message, and none can be added.
- **Read-only accounts.** Mark an account read-only and every write to it is refused, including as the source of a cross-account copy.
- **Mail mode per account.** Off, draft or send. New accounts start at draft, so the AI can prepare a message and you send it.
- **Recipient allowlist.** Set `CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS` and mail goes only to those addresses or domains; the AI cannot extend the list.
- **Ask me first.** Set a service label (Slack, Telegram, WhatsApp, Instagram, GitHub, ...) to Ask me first and the AI's messages, posts and changes wait in your Outbox, shown exactly as they would be sent, until you approve them. No tool can approve for you. If a send's outcome is unclear (a timeout after the service accepted it), the item is marked "may have been sent" and needs a second confirmation.
- **Dry runs.** Most write tools accept `dryRun`, and `batch` and `transfer` preview by default. Sending mail has no dry run: that is what draft mode is for.
- **Undo.** Moves, renames, trashes and untrashes can be reversed from the audit log. Copies, shares and sent mail cannot.
- **Audit log.** Every write is recorded: tool, account, item, actor, and for mail the recipients, subject and attachment names. Failed calls are logged too (`failed: true`, the error with secrets removed, ids and counts only), so you can see why something did not happen. Never file contents, mail bodies or tokens.

### Who it is for

People with personal and work accounts, and especially people who run several companies or clients (founders,
consultants, agencies), where acting in the wrong account or sending or deleting something unreviewed is expensive.
Every request names its account (`work:/Contracts`, `personal:/Taxes`), so nothing happens "in whichever account".

### Why self-hosted

You run Crossdrive on your own server. Your sign-ins and refresh tokens (encrypted with AES-256-GCM) stay in your own
storage, not with a third-party broker, and you use your own Google and Microsoft app registrations, so nobody else
holds keys to your mail and files. It speaks plain MCP and is not tied to one AI vendor; so far only the Claude desktop
app has been verified as a client. Work and money tools (GitHub, Slack, Notion, Linear, Jira and Confluence, HubSpot,
Stripe, Xero, QuickBooks) and social and messaging services (Telegram, WhatsApp Business, Facebook Pages, Instagram,
YouTube, LinkedIn, Bluesky, Mastodon, Threads, Postiz) are in beta.

## Do you need this?

You need Crossdrive if you want multiple accounts behind one connector, and you want the rules to live on a server you
control rather than in a chat app:

- **You have more than a few accounts** (personal and work, or one per company or client) and want each under its own
  label, with no fixed limit.
- **You want per-account rules enforced by the server:** read-only accounts, mail off, draft or send, a recipient
  allowlist, trash-only delete, dry run, undo and an audit log.
- **You want your own hosting:** tokens stay in your storage, and any MCP client can connect (only the Claude desktop
  app has been verified so far).

If your assistant's built-in connectors already cover the accounts you need and you do not need these rules, they are
simpler: they need no setup.

If you do not have it yet, [Several Google accounts with an AI assistant: the built-in options, and when you still need more](https://vivek-gelp.github.io/crossdrive/blog/several-google-accounts-with-claude.html)
compares the other ways, including ones that need no new software.

<!-- DEMO GIF: 20 seconds, recorded with a client that has actually been tested against Crossdrive, "copy the signed contract from my company drive into my personal drive" -->

## What you should know before you connect anything

| | |
|---|---|
| **Scopes requested** | Drive (`drive`) and Gmail (`gmail.modify`, `gmail.compose`, `gmail.send`), per account, from your own Google Cloud project, and only when you grant Calendar for an account, `calendar.events`; only when you grant Contacts, `contacts.readonly` and `contacts.other.readonly` (read only); only when you grant Mail settings, `gmail.settings.basic` (filters and the vacation responder; never `gmail.settings.sharing`, so no forwarding). No Drive or Gmail scope that permits permanent deletion is requested; `calendar.events` would allow deleting events, but no tool does. |
| **Where tokens live** | Refresh tokens are encrypted with AES-256-GCM and stored in your own store: a free Supabase project (recommended) or a private Vercel Blob store. The key is an environment variable only you hold. |
| **What is logged** | Every completed write: tool, account, affected item, actor. Mail entries also record the recipients, the subject and attachment file names. Every failed tool call: the error (secrets and URL query strings removed) and argument ids and counts. Never file contents, mail bodies or tokens. The log is append-only and readable through the `audit` tool. |
| **Defaults** | No permanent delete (trash only). Mail is draft-only for new accounts, and new accounts start read + write: switch a work account to read-only on its card right after connecting it. A "disconnect everything" button revokes every token. |

## What has been tested

As of 12 November 2026, version 1.0.1 has been tested live against real Google accounts: two consumer Gmail accounts
and one Google Workspace account, the Workspace one in read-only mode, through four rounds on one Vercel deployment.
The client was a scripted OAuth client that went through the real consent screen in an unmodified Chrome. The fixes in
1.0.1 come from those rounds ([changelog](docs/CHANGELOG.md)).

Verified live:

- Setup and connecting: `/setup` and `/health` checks, client registration, the consent screen (Approve with full or
  read-only access, Deny, single-use authorization codes, token refresh, a clear error for a bad token), connecting
  three Google accounts under labels, and switching an account's mode and mail mode on `/connect` (in effect on the
  next call, about one second later).
- Reading: `accounts`, `status`, `list`, `find` across all three accounts with paging, `read` of a Google Doc, PDF,
  xlsx and docx, `tree`, `changes`, `shared`, `drives`, `duplicates` within and across accounts, and `audit`.
- Writing within an account: `mkdir`, `put` (text and binary files), `rename`, `move`, `trash`, `untrash`, `undo`,
  and `batch`, including one batch across two accounts.
- Across accounts: `copy` of single files and folder trees with the resume cursor, and `transfer` (copy and move) with
  hash verification. From a writable source, each file got a temporary reader grant that was audited and removed within
  seconds; folders were never shared; an abandoned folder copy left nothing shared. From a read-only source (consumer
  and Workspace), files were streamed and the source's permissions and `modifiedTime` stayed unchanged.
- Read-only accounts: every write tool, dry runs included, was refused before Google was called, and so was any copy or
  transfer into a read-only account or a move out of one.
- Gmail: search, read, labels, reading an attachment and saving it to Drive, drafts, labelling and trashing, sending
  and replying in mode `send`, and the refusals in modes `draft` and `off`.
- Paging of large `read` results, security headers, and the signed-out pages at phone width.
- Claude desktop app: on 12 November 2026 the Claude desktop app connected to a live instance through a custom
  connector. Observed working: the OAuth consent flow, `status`, `find` across three accounts, `mkdir` (dry run, then
  real), refusal of a write on a read-only account, and `trash`.

Google Sheets and Docs, Google Calendar and Google Contacts have since been tested live against real Google accounts
as well, so all six Google services (Drive, Gmail, Sheets, Docs, Calendar and Contacts) are verified live.

Not yet verified live:

- **OneDrive and Dropbox.** Never run against live accounts; beta, tested against in-memory fakes of their APIs only.
- **Hostinger mailboxes.** Never run against a live mailbox; beta, tested against an in-memory fake of Hostinger's
  Mail API only.
- **Other AI client apps.** ChatGPT, claude.ai on the web and the Claude mobile apps: not yet tested. Claude Code was
  not used in the live tests either. Apart from the Claude desktop check above, the live tests used a scripted OAuth
  client through real Chrome; the other client setup steps below follow those clients' documentation.
- **Google-native files on the streamed path.** Docs/Sheets/Slides export and re-import from a read-only source,
  Docs/Sheets/Slides staying native on the server-side path, and Forms and Drawings being skipped are covered by
  automated tests only.
- **Disconnect, reconnect and "Disconnect everything"** (the kill switch).
- **The recipient allowlist** (`CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS`).
- **The Deploy to Vercel button** from an account other than the repository owner's.
- Also not exercised live beyond their read-only refusal: the sharing tools (`share`, `unshare`, `transfer_ownership`,
  `shortcut`), large uploads (`upload_begin`, `scripts/bulk-upload.mjs`, `put` with `sourceUrl`), Shared Drive
  contents (none of the test accounts had one), static bearer tokens, a writable Workspace account as a copy source,
  and the signed-in `/connect` page at phone width.

## Deploy to Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fvivek-gelp%2Fcrossdrive&env=GOOGLE_CLIENT_ID,GOOGLE_CLIENT_SECRET,CROSSDRIVE_JWT_SECRET,CROSSDRIVE_ENC_KEY,CROSSDRIVE_ALLOWED_EMAILS&envDescription=Create%20a%20Google%20OAuth%20client%20and%20two%20random%20secrets%20first&envLink=https%3A%2F%2Fgithub.com%2Fvivek-gelp%2Fcrossdrive%2Fblob%2Fmain%2Fdocs%2Fsetup-vercel.md&project-name=crossdrive&repository-name=crossdrive&stores=%5B%7B%22type%22%3A%22blob%22%7D%5D)

Do the Google Cloud part first ([docs/setup-google.md](docs/setup-google.md)), because the button asks for the client
id and secret. You do not need to set `CROSSDRIVE_BASE_URL` on Vercel: Crossdrive uses the project's production domain
automatically. Set it only for a custom domain. Full walkthrough: [docs/setup-vercel.md](docs/setup-vercel.md).

If you are deploying from the account that owns this repository, use Vercel's Import flow instead of the button; the
button creates a copy of the repo and needs a new name.

## Quickstart

1. **Create a Google OAuth client** in your own Google Cloud project, with the Drive and Gmail APIs enabled and the
   consent screen set to Internal (Workspace) or published to Production (personal Gmail).
   [Step by step](docs/setup-google.md).
2. **Deploy to Vercel** with the button above and keep the private **Vercel Blob** store it offers: that is the
   easy start, no extra account. Know its limit: on the free Hobby plan Vercel allows 2,000 advanced operations
   (writes, listings) and 10,000 simple ones (reads) a month (Vercel's numbers as of 2026-09-23); every write tool call
   costs one advanced operation, and when the allowance runs out Vercel pauses the store for up to 30 days. For regular
   use move to a free Supabase project ([step by step](docs/setup-supabase.md#move-to-supabase-free)). Paste the
   client id (it ends in
   `.apps.googleusercontent.com`) and secret. Generate the two secrets with `openssl rand -base64 32` (run it twice).
   The base URL is taken from Vercel's production domain; set `CROSSDRIVE_BASE_URL` only for a custom domain, and then
   to the deployment's own address, never the GitHub repository URL.
3. **Open `<your URL>/setup`.** It checks every variable (including placeholder text left in the Google client id or
   secret) and lists the two redirect URIs to add to the Google client: `<your URL>/api/google/callback` and
   `<your URL>/oauth/google-callback`.
4. **Connect your accounts** at `<your URL>/connect`, in two steps. First sign in with an e-mail from
   `CROSSDRIVE_ALLOWED_EMAILS`; this only opens the admin page and connects nothing. The page opens with an overview
   (accounts per service, what needs attention, where data is kept). Then, in the **Google Drive & Gmail** card, pick
   a label (for example `work`, `personal`, `clientco`), click **Connect Google** and choose that
   Google account. The page confirms each connection by e-mail and label. New accounts start as read + write with mail
   as drafts only; switch an account to read-only (do it right away for a work account) or change its mail mode on its
   card. Repeat for each account. Google signs you in with the browser's own
   Google session: to connect several accounts, sign each of them in to the browser first (or be ready for Google to ask
   for that account's password).
5. **Add the connector to your AI client** using `<your URL>/api/mcp` ([details below](#connecting-clients)), then ask:
   "search all my drives for the 2026 lease".

## How it compares

Facts below are drawn from public issue trackers, documentation and user reports, and were last checked on 13 November
2026. Things move quickly; please open an issue if a row
is out of date. "Not known" means we could not find it documented and have not tested it.

| | Claude's built-in Drive/Gmail connector | Google's official Drive and Gmail MCP servers | taylorwilsdon/google_workspace_mcp | Crossdrive |
|---|---|---|---|---|
| Several Google accounts | One account per connector per Anthropic's help page (12 Nov 2026); user reports of a multi-account rollout, unconfirmed. For custom connectors, a request to attach two with the same URL is open | Not documented as a feature | A documented weak spot: OAuth 2.1 mode binds one identity per session, and a per-account client pull request was closed unmerged in November 2026 | Yes: user-chosen labels, `label:/path` addressing |
| Search across accounts in one request | Not known | Not documented | Not in OAuth 2.1 mode (one identity per session) | `find` fans out and reports per-account errors and `partial` |
| Cross-account copy or move of files and folder trees | Not known | Not offered, to our knowledge | Not offered, to our knowledge | Yes, resumable; Drive's server-side copy from a writable source, streamed through your deployment from a read-only one; `transfer` moves only after verifying |
| Permission controls | Per tool (always allow, needs approval, blocked), per the same user report; whether they can differ per account is not known | Not assessed here | Not assessed here | Per account, on the server: read-only or read + write, and mail off, draft or send; plus read-only consent per client |
| Clients | Claude's own apps | Not assessed here | Not assessed here | Any MCP client with OAuth or a bearer token; only the Claude desktop app verified so far |
| Shared Drive items | Silent empty results in an open issue | The hosted Drive connector omits the same flags, per the same issue | Not assessed here | Supported; unreachable ones return an explicit error |
| Gmail | Drafts, send, reply and labels are documented; an open issue reports the label and archive tools not working for some users | Draft only, no send | Send supported; a recipient allowlist is an open proposal | Per account: off, draft or send; draft is the default; optional recipient allowlist |
| Delete | Not assessed here | Not assessed here | Not assessed here | Trash only; no permanent delete tool exists |
| Dynamic client registration | Not applicable | Not supported | Not assessed here | Yes, stateless OAuth 2.1 with PKCE |
| Setup effort | None | Programme enrolment and an OAuth client flagged for AI agents (enforced from 11 November 2026) | Your own Google project plus a local or hosted install | Your own Google project plus a Vercel deploy |
| Breadth of Google products | Drive and Gmail | Drive and Gmail | **Better**: 120+ tools across twelve Google products | Drive, Gmail, Sheets and Docs content and Calendar, by design |
| Hosting | Anthropic | Google | Local or self-hosted | Self-hosted (Vercel) |

If you need Google products beyond Drive, Gmail, Sheets, Docs and Calendar (Slides, Forms, Chat, Tasks and more), or
full Docs and Sheets formatting, use google_workspace_mcp, and consider running both. If you
want Claude to read and draft in one Google account, the built-in connectors are the least work, and if the reported
multi-account rollout reaches you, the same may soon be true for a few accounts. Crossdrive is for people who want per-account rules
enforced on a server they run, operations between accounts, or a connection that is not tied to one AI app.

## Features

**Every account under a label.** Label each account yourself (`^[a-z][a-z0-9-]{0,23}$`) and connect as many as you like.
Paths are `label:/path` for My Drive, `label:~shared/Folder/...` for folders shared with the account, and
`label:drive/<Shared Drive name>/...` for Shared Drives. Every result carries `owner`, `shared` and `canEdit`; `shared`
means "owned by someone else and reached through sharing", not "this file has collaborators". Unknown arguments are
rejected with a "did you mean" hint, and tools that create or place something need an explicit destination.

**Search and organise.** `find` searches every Google account in parallel with timeouts and paging; an account that fails shows
up as an error entry and the response is marked `partial` rather than returning less without saying so. Also `list`,
`tree`, `duplicates` (including across accounts), `changes` (what changed in the last 24 hours or 7 days) and `inbox`.

**Move things between accounts.** `copy` copies files and whole folder trees between accounts in resumable slices:
with Drive's server-side copy when the source account is writable, and by streaming through your deployment when it is
read-only, so a read-only account is never modified. `batch` applies up to 100 moves, renames, trashes and copies with a dry-run preview and a
single batch id. `undo` reverses a move, rename, trash or untrash using the audit log.

**Gmail and Outlook.** Search, read (bodies as plain text, never raw HTML), label, archive, trash, draft, reply,
forward, and save attachments straight into Drive. Write rich mail: markdown tables and headings in a plain-text body
become proper HTML tables, or pass your own HTML (sanitised: tables, inline styles and `<style>` kept; scripts, forms
and event handlers removed), with inline `cid:` images. Every message carries the account's sender name and signature,
can go out from a verified send-as alias, can be scheduled with `sendAt`, and `mail_merge` sends one personal message per
Sheet row. Drafts can be listed, edited and discarded to Trash. Outlook mailboxes of connected Microsoft accounts (BETA) and mailboxes on Hostinger email
(BETA, connected with a Mail API token you paste on `/connect`; [docs/setup-hostinger.md](docs/setup-hostinger.md)) take the same tools, so
several Gmail, Outlook and Hostinger accounts sit side by side under their labels. Sending is off by default and can be limited to
an allowlist of recipients.

**Mail settings (optional grant).** With Mail settings granted for an account: Gmail filters (`mail_filters`,
`mail_filter_create`, `mail_filter_remove`) that label, archive, mark read or star incoming mail, never forward or trash
it; the out-of-office reply on Gmail and Outlook (`mail_autoreply`, `mail_autoreply_set`, with dates and who gets it);
and Outlook categories through `mail_label_create`. Every change has a dry run and an audit entry without the reply text.

**Calendar (optional grant).** On Google accounts granted Calendar, and in beta on Outlook: list events across every
account in parallel, find a free slot across all of them with `calendar_freebusy`, create and update events (with a
Meet or Teams link) and accept or decline invitations. Nobody is e-mailed unless the request asks for it, and there is
no delete or cancel tool.

**Proposals from a template, mailed per row.** Write a proposal once as a Google Doc (or Word file) with
`{{client}}`, `{{amount}}` and `{{date|on request}}` placeholders. `doc_from_template` fills a copy, headers and
footers included, and saves the Doc and a PDF next to the template; its dry run lists every placeholder and any
left unfilled. To send one to each prospect, give `mail_merge` the template as `attachTemplate`: every Sheet row gets
its own filled PDF attached to its own draft (or sent or scheduled), the link goes back to the sheet, and the dry run
checks the placeholders against the columns first. `convert` turns Office files into Google files and Google files
into PDF, Word, Excel or PowerPoint; `ocr` reads scanned PDFs and photos with Drive's own OCR. Temporary files go to
Trash, never deleted, and the audit log keeps the keys, never the values.
**Contacts (optional grant, read only).** `contacts_find` searches saved contacts and "Other contacts" (people the
account has e-mailed) on every Google account granted Contacts, and in beta Outlook contacts, merged and de-duplicated
by e-mail. `contacts_resolve` turns names into ranked addresses with an `ambiguous` flag, so the AI can fill To: fields
and show you the addresses before anything is sent.

**Large files.** `upload_begin` returns a pre-authorised Drive upload URL so the bytes go from your computer straight to
Google, and a browser upload link for chat apps whose sandbox cannot reach Google: you open it, pick a file, and it
goes from your browser to Drive, ready to attach to an e-mail. The same upload page is linked from `/connect`. `scripts/bulk-upload.mjs` mirrors a local folder into a drive with skip-if-exists and resume.

**Control from any browser.** The connect page lets you flip an account between read-only and write, change its mail
mode, reconnect it, disconnect it (which revokes the token at Google) or disconnect everything.

**Per-client consent.** Each MCP client that connects sees a consent screen naming the client and its redirect host, and
can be downgraded to read-only. This is the MCP specification's answer to the confused-deputy problem. The approval is
bound to the browser that was shown the screen (a short-lived cookie), so approve in the same browser, with cookies
enabled for your Crossdrive site. (In 1.0.0 the Approve button failed in Chrome with "Consent must be given from this
site"; fixed in 1.0.1.)

**BETA: OneDrive and Dropbox.** Microsoft Graph and Dropbox accounts can sit under the same labels. `transfer` copies or
moves files and folder trees between any two accounts across providers, resumable and verified by size or hash, with the
source trashed only after verification. **This part has not yet been tested against live Microsoft or Dropbox accounts;
it is tested against in-memory fakes of their APIs only.** Treat it as beta, run it on copies first and read
[docs/providers.md](docs/providers.md).

**BETA: Supabase organisations.** Connect each Supabase organisation under its own label and reach it through the
`supabase_*` tools: projects, health, tables, read-only SQL, logs, advisors, migrations, publishable keys and types at
level `read`; arbitrary SQL and migrations at `write`; creating, pausing and restoring projects at `manage`. New labels
start at `read`, every project is checked against the label's organisation, and nothing can delete a project. SQL at
`write` can still drop tables and rows. **Not yet tested against a live Supabase account.** See
[docs/setup-supabase-orgs.md](docs/setup-supabase-orgs.md).

**BETA: Work and money services.** Connect work tools under labels and reach them through their own `<service>_*`
tools, offered only while an account of that service is connected:

- **GitHub** (token): repositories, code, issues, pull requests, releases, Actions runs; issues, comments, reviews,
  labels, branches, multi-file commits and pull requests at `write`. Merging, committing to the default branch,
  releases and running Actions are extra abilities you tick per label on `/connect` (off by default). Never deletes.
- **Slack** (token): channels, DMs, threads, people, files, search; post, schedule and react at `write`.
- **Notion** (integration secret, personal access token or Sign in with Notion; one workspace per label): search,
  pages, databases and comments; create pages and rows, append text, update properties and comment at `write`.
- **Linear** (API key): teams, projects, cycles, issues, comments; create and update issues, comment, project updates.
- **Jira & Confluence** (Atlassian API token): issues and pages on an Atlassian Cloud site; issues, comments,
  transitions and pages at `write`.
- **HubSpot** (private app token): contacts, companies, deals, tickets, pipelines; create and update records, notes and
  tasks at `write`.
- **Stripe** (restricted key), **Xero** and **QuickBooks Online** (sign-in with your own registered app): read only.
  QuickBooks works with sandbox companies until you have Intuit production keys.

**BETA: Social and messaging services.** Publishing tools suggest **Ask me first**, so posts and messages wait in your
Outbox until you approve them:

- **Telegram bots** (bot token): the bot, its chats, admins and recent updates; send messages, photos and documents by URL, edit, pin.
- **Telegram personal account** (opt-in, `CROSSDRIVE_TELEGRAM_USER=1`, sign-in with code and two-step password): read
  your chats and search; send and reply only in existing chats, at most 20 messages an hour. Automating a personal
  account can get it limited or banned by Telegram.
- **WhatsApp Business** (Cloud API system user token): number health, templates and an inbox filled by Crossdrive's
  signed webhook; replies within the 24-hour window and approved templates (Meta charges per template message).
- **Facebook Pages** (system user token): posts, scheduled posts, comments and insights; post, schedule, reply, like,
  hide.
- **Instagram** (professional account, system user token): posts, reels, stories, comments, tags and insights; publish
  photos, carousels and reels by URL, reply, hide.
- **YouTube** (sign-in with your Google OAuth client): channel, videos, playlists, comments and analytics; edit details,
  schedule, playlists, reply. No uploads.
- **LinkedIn** (sign-in with your own Community-Management-only LinkedIn app, one label per page or your profile): the
  page and its posts, reaction and comment counts, share statistics; post text, link cards, images or a PDF from Google
  Drive (uploaded straight to LinkedIn), change a post's text, reshare. No deleting, comments or messages.
- **Bluesky** (handle and an app password, one label per account; app passwords may be withdrawn): your profile, posts,
  threads, mentions and search; post with links, mentions, tags and up to 4 Drive images with alt text, threads, replies,
  quotes, likes, reposts. No deleting, follows or messages.
- **Mastodon** (your instance and an access token, one label per account): your statuses, threads, mentions and home
  timeline; post with content warnings, polls and Drive images within the instance's limits, edit your own, favourite,
  boost. No deleting, follows or messages.
- **Threads** (sign-in with your own Meta app with the Threads API, one label per profile): your threads, their replies
  and your publishing quota; post text, an image, a video or a carousel, reply inside your own threads. No deleting.
- **Postiz** (your self-hosted Postiz, API key per organisation): channels, customers, posts with their state, errors
  and URLs, posting rules, free slots, media and analytics; cross-post to several channels in one call, scheduled at
  least 5 minutes ahead (never "now"), drafts, schedule or unschedule a draft, import media by URL. Postiz then
  publishes to LinkedIn, Instagram, X, TikTok and the rest through your own developer apps. Deploy kit for a small
  server: [deploy/postiz/](deploy/postiz/README.md).

Every service gets the same server-enforced safety kit: labels start read only, writes need level `approve` (queued for you) or `write`, every write
has a dry run and an audit entry, nothing deletes, and content comes back as untrusted data. **None of these services
has been tested against a live account yet.** See [docs/services/](docs/services/README.md).

## Tools

93 tools, plus the tools of each connected service ([docs/services/](docs/services/README.md)). Full reference with arguments: [docs/tools.md](docs/tools.md). Most write tools accept `dryRun`; tools.md lists
which do not. The Drive and sharing tools work on Google accounts and the mail tools on Gmail, Outlook and Hostinger mailboxes; the `cloud_*`
tools, `transfer`, Outlook mail and Hostinger mail are BETA, not yet tested against live Microsoft, Dropbox or Hostinger accounts. The `supabase_*`
tools work on Supabase labels only and are BETA, not yet tested against a live Supabase account.

| Tool | Access | What it does |
|---|---|---|
| `accounts` | read | Connected accounts with provider, email, storage (Google), mode and mail mode |
| `status` | read | Token health per account: whether the refresh token still works, granted scopes, mode, mail mode |
| `drives` | read | Shared Drives an account belongs to, with their `label:drive/<name>` paths |
| `find` | read | Search all Google accounts or one; per-account errors, `partial`, timeouts, paging |
| `list` | read | One level of a folder |
| `tree` | read | A folder tree to a given depth with counts and sizes |
| `shared` | read | Items other people have shared with an account |
| `read` | read | File content as text, wrapped as untrusted data |
| `inbox` | read | Loose files in the root and in the configured inbox folder |
| `permissions` | read | Who has access to a file |
| `duplicates` | read | Duplicate groups within or across accounts, with a suggested keeper |
| `changes` | read | Files modified since a time, across accounts |
| `audit` | read | Recent write-log entries, and failed calls (`failedOnly`) |
| `mkdir` | write | Create a folder (idempotent) |
| `put` | write | Upload small content, or stream a web file into Drive |
| `upload_begin`, `upload_finish` | write | Pre-authorised large upload from the client's machine, or a browser upload link (`/upload/<token>`, owner sign-in, one file, 30 minutes) whose file `upload_finish {uploadId}` returns |
| `move`, `rename` | write | Move or rename within an account |
| `trash`, `untrash` | write | Trash is the only delete |
| `undo` | write | Reverse a move, rename, trash or untrash from the audit log |
| `copy` | write | Copy files or folder trees, within or across accounts, resumable |
| `batch` | write | Up to 100 operations with dry-run and one batch id |
| `share`, `unshare`, `transfer_ownership` | write | Sharing changes, each audited with email and role |
| `shortcut` | write | Create a Drive shortcut |
| `sheet_read` | read | Google Sheet values by A1 range, or the tabs and the first tab |
| `sheet_append`, `sheet_update`, `sheet_create`, `sheet_add_tab` | write | Add rows, update cells, create a Sheet, add a tab; Google Sheets only, dry run, values never logged |
| `doc_append`, `doc_replace_text`, `doc_create` | write | Append text (simple markdown), find and replace, create a Doc; Google Docs only, dry run, text never logged |
| `convert` | write | Office/ODF/CSV to Google Doc/Sheet/Slides, or Google files to PDF, Word, Excel, PowerPoint, text or CSV; the source is never changed |
| `ocr` | write | Text of a scanned PDF or image through a temporary Google Doc (Drive's OCR), moved to Trash afterwards |
| `doc_from_template` | write | Fill `{{key}}` placeholders in a copy of a Google Doc or Word template; keep the Doc, a PDF or both; unfilled placeholders reported |
| `mail_search`, `mail_read`, `mail_labels`, `mail_attachment` | read | Gmail, Outlook or Hostinger mail search, read, label list, attachment text |
| `mail_drafts`, `mail_aliases` | read | List drafts; list the send-as addresses usable as `from` |
| `mail_followups` | read | Sent threads still awaiting a reply, across all mail accounts |
| `mail_draft` | write | Create a draft; nothing is sent. Body as plain text (markdown tables and headings rendered) or sanitised HTML; Drive, generated or inline (`cid:`) attachments |
| `mail_draft_update`, `mail_draft_discard` | write | Replace a draft's content; move a draft to Trash (never a permanent delete) |
| `mail_send`, `mail_reply`, `mail_forward` | write | Send, reply or forward (with the original attachments); only for accounts whose mail mode is `send`, or as a draft; `sendAt` schedules it as a real draft sent at that time |
| `mail_scheduled`, `mail_unschedule` | read, write | List scheduled mails; remove a schedule (the draft stays) |
| `mail_merge` | write | Personalised mail per Google Sheet row (`{{column}}` templates): drafts, send or schedule; dry run by default, daily cap, resumable, optional status column; `attachTemplate` attaches a document generated per row |
| `mail_label` | write | Label, archive, trash, mark read; no permanent delete |
| `mail_label_create` | write | Create a Gmail label, or an Outlook category with the Mail settings grant (idempotent) |
| `mail_filters`, `mail_filter_create`, `mail_filter_remove` | read, write | List, create and remove Gmail filters (label, archive, mark read, star; never forwarding or trash); needs the account's Mail settings grant |
| `mail_autoreply`, `mail_autoreply_set` | read, write | Read and set the out-of-office reply on Gmail and Outlook; setting needs mail mode `send` and the Mail settings grant |
| `calendar_list`, `calendar_events`, `calendar_freebusy` | read | Calendars, events across accounts, busy blocks and free slots (needs the account's Calendar grant) |
| `calendar_event_create`, `calendar_event_update`, `calendar_event_respond` | write | Create or change events, respond to invitations; `dryRun`; no delete or cancel |
| `contacts_find`, `contacts_resolve` | read | Search contacts and "Other contacts" across accounts (de-duplicated by e-mail); resolve names to ranked addresses (needs the account's Contacts grant) |
| `transfer` (beta) | write | Copy or move files and trees between any two accounts, across providers |
| `cloud_list`, `cloud_find`, `cloud_read` (beta) | read | List, search and read on OneDrive and Dropbox accounts |
| `cloud_mkdir`, `cloud_move`, `cloud_rename`, `cloud_trash` (beta) | write | Write operations on OneDrive and Dropbox accounts |
| `supabase_projects`, `supabase_project`, `supabase_tables`, `supabase_extensions`, `supabase_migrations`, `supabase_query`, `supabase_logs`, `supabase_advisors`, `supabase_api_info`, `supabase_types` (beta) | read | A Supabase organisation's projects, health, schema, read-only SQL, logs, advisors, publishable keys, types |
| `supabase_execute_sql`, `supabase_apply_migration` (beta) | write | SQL and migrations; label level `write`, `dryRun`, audited as a fingerprint |
| `supabase_create_project`, `supabase_pause_project`, `supabase_restore_project` (beta) | write | Project management; label level `manage`; creating needs `confirmCost: true` |
| `<service>_*` (beta) | read / write | Tools of each connected service, e.g. `github_*`; listed per service in [docs/services/](docs/services/README.md) |

## Safety model

Safety is enforced by the server, not requested of the model. Annotations such as `readOnlyHint` are set honestly but
are never relied on.

- **No permanent delete.** No tool exists for it and no Gmail scope that allows it is requested. Trash is recoverable.
- **Read-only accounts** cannot reach a write tool at all: the tool is refused in code before Google is called. Every
  write reads the account's mode and mail mode fresh from storage, so a switch on the connect page (or a disconnect)
  applies to the very next call on every server instance. A read-only account can still be the *source* of a
  cross-account copy, and it is only read: the file is streamed through the server, and no permission is added to it.
  Before 1.0.1 it was not: the source got a temporary writer share. Writable sources share one file at a time, as
  reader, and every grant and removal is audited. An expiry is set on that grant only where Google allows it (Google
  Workspace); consumer Gmail accounts refuse one, so there the protection is the immediate removal plus the leftover
  listing in `status` ([details](docs/security.md#cross-account-copies-google-to-google)).
- **Unknown arguments are rejected.** A misnamed argument is an error that names it and suggests the right one, never
  silently ignored, and `mkdir`, `move`, `copy` and `upload_begin` (for its `uploadUrl`) need an explicit destination. (In 1.0.0 `mkdir` with
  `path` instead of `parentPath` created the folder at the My Drive root.)
- **Mail modes** per account: `off`, `draft` or `send`. New accounts start at `draft`. Send can be restricted with
  `CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS`. The sender is never inferred.
- **Untrusted content.** File and mail content is returned wrapped and labelled as data, URLs found inside documents are
  never fetched, and no forwarding filters can be created.
- **Dry run and undo.** Most write tools accept `dryRun` ([which ones](docs/tools.md)); `batch` and `transfer` preview by
  default; `undo` reverses moves, renames, trashes and untrashes.
- **Audit.** Append-only, actions only, never bodies or tokens (mail entries carry recipients and subject).
- **Revocation.** Disconnect an account (token revoked at Google or Dropbox; Microsoft offers no per-token revoke) or
  everything, from the connect page.
- **Tokens.** Encrypted at rest; read-only static tokens for scripts; OAuth artefacts are signed JWTs, so rotating
  `CROSSDRIVE_JWT_SECRET` invalidates every issued token.

The threat model and what is deliberately not built: [docs/security.md](docs/security.md).

## About the Google "unverified app" screen

Because you create the OAuth client in your own Google Cloud project, Google treats it as your own app.

- **Google Workspace users:** set the OAuth consent screen user type to **Internal**. Members of your organisation never
  see a warning. Workspace admins can still block third-party apps, in which case see the troubleshooting section of the
  setup guide.
- **Personal Gmail users:** the consent screen type has to be **External**. You will see "Google hasn't verified this
  app" once per account, for your own app. Click **Advanced**, then **Go to (your app name) (unsafe)**. Nothing is wrong;
  you are the developer.
- **Publish to Production.** While an External app is in Testing mode Google expires its refresh tokens after 7 days, so
  your connections would silently die weekly. Publishing to Production removes that. You do not need to submit for
  verification for your own use.
- **Why there is no shared, verified Crossdrive client yet.** Drive and Gmail are restricted scopes. A public app using
  them needs Google's verification and an annual third-party security assessment (CASA), and until then is capped at 100
  users. Self-hosting avoids all of that and keeps your tokens in your own account. A verified hosted option is on the
  roadmap; the groundwork is in [docs/google-verification/](docs/google-verification/README.md).

## Connecting clients

Your MCP endpoint is `<your URL>/api/mcp`.

These steps follow each client's documentation. Of these apps, only the Claude desktop app has been used against a live
Crossdrive instance so far (see [What has been tested](#what-has-been-tested)); if one does not work, please open an issue.

- **Claude on the web and desktop:** Settings, Connectors, Add custom connector, paste the URL. Claude discovers the
  OAuth server, signs you in with an allowed email and shows you Crossdrive's consent screen; click Approve. Claude's
  mobile apps use connectors added on the web or desktop.
- **Claude Code:**

  ```bash
  claude mcp add --transport http crossdrive https://YOUR-DEPLOYMENT.vercel.app/api/mcp
  ```

  then run `/mcp` inside Claude Code to finish the browser login.
- **ChatGPT:** add a custom MCP connector (developer mode) with the same URL and OAuth. Connector availability depends
  on your ChatGPT plan.
- **Other clients:** send `Authorization: Bearer <token>` with a value from `CROSSDRIVE_STATIC_TOKENS` (full access) or
  `CROSSDRIVE_READONLY_TOKENS` (read tools only). For stdio-only clients use `mcp-remote`:

  ```json
  {
    "crossdrive": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://YOUR-DEPLOYMENT.vercel.app/api/mcp", "--header", "Authorization: Bearer ${CROSSDRIVE_TOKEN}"]
    }
  }
  ```

## Configuration

Copy `.env.example`. The legacy `VAULT_` prefix is still accepted for every `CROSSDRIVE_` variable.

| Variable | Purpose |
|---|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Your Google OAuth client |
| `CROSSDRIVE_JWT_SECRET` | Signs OAuth artefacts; rotating it revokes every issued token |
| `CROSSDRIVE_ENC_KEY` | 32 random bytes, base64; encrypts stored refresh tokens |
| `CROSSDRIVE_ALLOWED_EMAILS` | Comma-separated emails allowed to sign in and administer |
| `CROSSDRIVE_BASE_URL` | Public URL of the deployment. Optional on Vercel, where it defaults to the production domain; set it for a custom domain or when hosting elsewhere |
| `CROSSDRIVE_STATIC_TOKENS`, `CROSSDRIVE_READONLY_TOKENS` | Optional bearer tokens for scripts and other clients |
| `CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS` | Optional allowlist of recipients for `mail_send`, `mail_reply`, `mail_forward`, scheduled mail and `mail_merge` |
| `CROSSDRIVE_MERGE_DAILY_CAP` | Messages `mail_merge` may send or schedule per account per day (default 400) |
| `CROSSDRIVE_NAMING_RULE` | `date-entity` enforces `YYYY-MM-DD_Company_WhatItIs.ext` on uploads and renames; default off |
| `CROSSDRIVE_INBOX_FOLDER` | Name of the inbox folder `put` defaults to and `inbox` reports |
| `CROSSDRIVE_OPERATOR`, `CROSSDRIVE_CONTACT` | Name and contact shown on the privacy and terms pages |
| `CROSSDRIVE_PUBLIC_SITE` | Optional https origin of a second domain of the same deployment (such as `https://crossdrive.example.com`) that serves the public website: sign-up under the hero, then screenshots; admin, OAuth and API routes there redirect to `CROSSDRIVE_BASE_URL` ([details](docs/signup.md#public-website-on-a-second-domain)) |
| `CROSSDRIVE_SIGNUP` | `on` adds the consent-based launch news e-mail sign-up to the home page, with `/unsubscribe` and the owner-only `/signups` export ([details](docs/signup.md)); off by default |
| `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_TENANT` | OneDrive (BETA, not yet tested against live accounts); `MS_TENANT` is optional, default `common` |
| `DROPBOX_CLIENT_ID`, `DROPBOX_CLIENT_SECRET` | Dropbox (BETA, not yet tested against live accounts) |
| `CROSSDRIVE_SUPABASE_OAUTH_CLIENT_ID`, `CROSSDRIVE_SUPABASE_OAUTH_CLIENT_SECRET` | Supabase organisations as accounts through OAuth (BETA; [setup](docs/setup-supabase-orgs.md)). Callback URL `<base>/connect/supabase/callback`. Optional: a personal access token needs neither and connects several organisations. Not the store |
| `CROSSDRIVE_SUPABASE_URL`, `CROSSDRIVE_SUPABASE_SERVICE_KEY` | Supabase project URL and secret key (`sb_secret_...`, never the publishable key): the recommended free store for regular use ([setup](docs/setup-supabase.md)). Used when both are set |
| `CRON_SECRET` | Optional, Vercel's standard cron secret: when set, `/api/stats/compact` accepts only Vercel's cron calls |
| `BLOB_READ_WRITE_TOKEN` | Set by a Vercel Blob store: the easy start; used when Supabase is not configured. Hobby plans allow 2,000 advanced and 10,000 simple Blob operations a month ([limits](docs/setup-supabase.md#vercel-blob-limits-on-the-free-hobby-plan)) |

## Visit stats

Crossdrive counts views of its public pages (`/`, `/setup`, `/privacy`, `/terms`) on its own server: no cookies, no
third-party scripts, no IP addresses stored. The owner sees weekly visits, referrers and `utm_` campaigns on `/stats`
(admin only; JSON at `/api/stats?range=7|30|90`). Counting is on with the Supabase store and off on Vercel Blob, whose
free operations it would use up. What is counted, how to tag links and the limits: [docs/stats.md](docs/stats.md).

## Limits and non-goals

- **Copy method.** Cross-account copies from a read-only account are streamed through your Vercel function: the bytes
  pass through it and count against its run time and bandwidth.
- **Google-native files from a read-only account.** Docs, Sheets and Slides are exported to docx, xlsx or pptx and
  imported back; comments, revision history and some formatting are lost. Forms, Sites, Drawings and Maps are not
  copied, and shortcuts are skipped. (Not yet observed live except for shortcuts.)
- **Writable sources.** Cross-account copies from a writable account briefly add a reader permission for your other
  account on each file, which changes the file's `modifiedTime`. On consumer Gmail accounts Drive refuses an expiry on
  that permission, so if its removal failed it would have no time limit. Removal failures are reported and listed by
  `status`.
- **Speed.** A cross-account copy from a writable source takes about 3 to 4 seconds per file. Large folders need many
  calls: a client must keep following the `resume` (or `cursor`) value until `done` is true.
- **Comments and history.** Drive's server-side copy never copies comments or revision history, with either method.
- **Fresh paths.** For a few minutes after a folder is moved, results from other server instances can still show the
  old path, and path lookups of just-moved items can briefly fail. Use ids for follow-up calls right after moving
  folders.
- **Argument names differ between tools.** `mkdir` takes `parentPath`, `put` and `list` take `path`, `move` and `copy`
  take `toPath`. An unknown argument is rejected with the accepted names, so a client can correct itself.
- **New accounts start read + write with mail as drafts.** Set a work account read-only on its card immediately after
  connecting it.
- **Admin session.** The `/connect` sign-in lasts one hour. Each additional Google account must be signed in to the
  same browser to connect it.
- **`shared` flag.** `shared` on a result means "owned by someone else and visible through sharing", not "this file has
  collaborators".
- On Google: Drive, Gmail, Sheets and Docs content (cell values and document text, not formatting) and
  Calendar events. No Slides, Forms, Chat or Tasks, and no calendar delete; use another server for those.
- One owner per deployment. It is not a multi-tenant hosted service.
- Folder copy runs in slices (the client follows a resume cursor) because serverless requests are time-limited.
- `put` with inline content is for small files because Vercel limits request bodies to about 4.5 MB; use
  `upload_begin` or `sourceUrl` for anything bigger.
- Scanned PDFs and images are read only through `ocr` (Google Drive's OCR, with Drive's limits); `read` itself does
  not OCR.
- Never built: permanent delete, forwarding filters, fetching URLs found inside documents.
- OneDrive and Dropbox support is BETA and not yet tested against live accounts.
- Hostinger mail is BETA and not yet tested against a live mailbox. Its API has no threads, labels or aliases as
  senders: conversations are rebuilt from reply headers, labels are folders, and message ids change when a message
  moves ([docs/tools.md](docs/tools.md#hostinger-mailboxes-beta)).
- Crossdrive is not a backup tool or a bulk migration service; rclone and similar tools are better at that.

## Roadmap

Not promises, in rough order of interest:

- A rules engine on the changes feed ("anything landing in the inbox that matches X goes to Y with name Z").
- Local stdio and Docker mode for people who do not want remote hosting.
- Folder-scoped tokens (a token confined to one subtree).
- A verified hosted option, if there is demand and the verification work is worth it.
- Promote OneDrive, Dropbox and Hostinger mail out of beta once they have been tested against live accounts.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first; [CLAUDE.md](CLAUDE.md) describes the
architecture and the invariants a change must not break. Report security problems privately as described in
[SECURITY.md](SECURITY.md). Release notes: [docs/CHANGELOG.md](docs/CHANGELOG.md).

## Licence

Crossdrive is **fair-code**: source-available under the [Megagrid Sustainable Use License](LICENSE.md). You may use,
self-host and modify it for free, including inside your company for commercial work. You may not sell it as a hosted
service, resell or white-label it. It is not OSI open source.

Versions up to and including 1.11.0 were released under the MIT License, and copies of those versions stay under MIT.
The Sustainable Use License applies from the next release onward.

Third-party material keeps its own licence: the bundled Space Grotesk font is under the SIL Open Font License 1.1
([app/fonts/OFL-SpaceGrotesk.txt](app/fonts/OFL-SpaceGrotesk.txt)), and dependencies are under their own licences.
