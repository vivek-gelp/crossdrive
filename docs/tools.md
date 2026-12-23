# Tool reference

Crossdrive registers 93 tools on one MCP endpoint (`/api/mcp`). Read-only tokens (`CROSSDRIVE_READONLY_TOKENS`, or a
client downgraded to read-only on the consent screen) see the read tools only; accounts set to read-only refuse every
write tool in code. `dryRun` is accepted by `mkdir`, `put`, `move`, `rename`, `trash`, `untrash`, `copy`, `share`,
`unshare`, `batch` (default true), `undo`, `mail_label`, `mail_label_create`, `mail_filter_create`, `mail_filter_remove`, `mail_autoreply_set`, `mail_draft_update`,
`mail_draft_discard`, `mail_forward`, `mail_unschedule`, `mail_merge` (default true), `transfer` (default true), `calendar_event_create`, `calendar_event_update`,
`calendar_event_respond`, `convert`, `ocr`, `doc_from_template` and the `sheet_*` and `doc_*` write tools. The other write tools have no dry
run: `upload_begin`/`upload_finish`, `transfer_ownership`, `shortcut`, `mail_draft` (it only creates a draft),
`mail_send`, `mail_reply` and the beta `cloud_mkdir`, `cloud_move`, `cloud_rename` and `cloud_trash`. Every beta
`supabase_*` write and manage tool accepts `dryRun` (default false).

The Drive and sharing tools work on Google accounts only; given a OneDrive or Dropbox label they return an error
that points to the `cloud_*` tools and `transfer`. The mail tools work on Google (Gmail), Microsoft (Outlook, BETA)
and Hostinger (BETA) accounts; see [Outlook accounts](#outlook-accounts-beta) and
[Hostinger mailboxes](#hostinger-mailboxes-beta). A Hostinger label is mail only: every other tool refuses it. The calendar tools work on Google and Microsoft (BETA)
accounts that were granted Calendar; see [Calendar](#calendar-google-and-outlook). The contacts tools (read only) work on
Google and Microsoft (BETA) accounts that were granted Contacts; see [Contacts](#contacts-google-and-outlook). The mail settings tools (filters, auto-replies, Outlook categories) need the Mail settings grant; see [Mail settings](#mail-settings-filters-auto-replies-categories). Supabase labels (BETA) work with the `supabase_*` tools only;
every other tool refuses them, and the `supabase_*` tools refuse every other label; see
[Supabase organisations](#supabase-organisations-beta).

**Unknown arguments are rejected.** Every tool, including each item of a `batch` and nested objects such as `saveTo`,
refuses an argument it does not know, before anything runs. The error names the unknown argument, lists the accepted
ones and suggests the likely intended one, for example `unknown argument "path" (did you mean "parentPath"?)`. Argument
names differ between tools (`mkdir` takes `parentPath`, `put` and `list` take `path`, `move` and `copy` take `toPath`),
so read the error rather than retrying blindly. (Before 1.0.1 an unknown argument was silently ignored.)

**Destinations are explicit.** `mkdir` needs `parentPath` or `parentId`, `move` needs `toPath` or `toFolderId`, `copy`
needs `toPath` or `toFolderId`, and `upload_begin` needs `path` or `folderId` for its `uploadUrl`; for the My Drive
root pass `label:/`. Only `put`, the browser upload link of `upload_begin` (and saving a mail attachment with `saveTo`)
have a default: the configured inbox folder.

## Addressing

- `label:/Folder/Sub` walks My Drive from the root of the account called `label`.
- Tools that take an `account` argument (`list`, `tree`, `mkdir`, `put`, `move`, ...) need it even when the path names
  the label: `list {account: "personal", path: "/Folder"}` or `path: "personal:/Folder"` (the label in the path must
  then match `account`). `find` (optional `account`) also scopes itself to the label named in its `path`.
- `label:~shared/Top Folder/Sub` starts at a folder shared with that account (matched by exact name).
- `label:drive/Shared Drive Name/Sub` starts at a Shared Drive (see `drives`).
- Files can also be addressed by `fileId`.
- Labels match `^[a-z][a-z0-9-]{0,23}$`. Names are folder and file names only.

Every Drive result carries `path`, `owner` (an email, `me`, or `unknown` when Drive withholds the owner of an item
shared with the account), `shared` and `canEdit`. `shared: true` means the item is owned by someone else and reached through sharing; it does not
mean "this file has collaborators" (a file you own and have shared with others is `shared: false`). `canEdit` is
Drive's own permission for the account; an account set to read-only in Crossdrive still refuses every write even where
`canEdit` is true. Shared Drive items count as `me`. File and
mail content in results is wrapped and labelled as untrusted data. `mkdir`, `put`, `move`, `rename`, `trash` and `untrash`
return the `auditId` of their audit entry (the id `undo` takes).

## Accounts and health

| Tool | Access | Description |
|---|---|---|
| `accounts` | read | Connected accounts (a Hostinger mailbox is listed as mail only): label, provider, email, storage used and quota (Google), Gmail granted (Outlook mail granted for Microsoft), `calendar` (Calendar granted), `contacts` (Contacts granted), `mailSettings` (Mail settings granted), mode (read-only or write), mail mode, and `group` (the company or brand the owner set on `/connect`, when set; no tool changes it). OneDrive and Dropbox accounts are listed with a note instead of storage |
| `status` | read | Per account: whether a live token refresh works (or its error), granted scopes, `calendarGranted`, `contactsGranted`, `mailSettingsGranted`, provider, mode, mail mode, `group` (company, when set), connection age; plus configuration warnings (including a publishable or anon key in `CROSSDRIVE_SUPABASE_SERVICE_KEY`) and informational `notices` (the Vercel Blob free-tier limit). `temporaryGrants` lists temporary copy grants Crossdrive created that Drive still shows (normally none) |
| `drives` | read | Shared Drives an account belongs to, each with its `label:drive/<name>` path. A consumer (gmail.com) account returns an empty list with a note |

## Finding and browsing

| Tool | Access | Description |
|---|---|---|
| `find` | read | Name and full-text search across all Google accounts or one, 20 s timeout per account. Each page is sorted newest first; Drive returns full-text matches in relevance order, so a later page can hold newer items than an earlier one. Paging with `pageToken` never returns an item twice. Returns per-account errors and `partial: true` if any account failed or timed out. OneDrive and Dropbox accounts are skipped and listed under `skipped` (use `cloud_find`). Options include `includeShared`, `foldersOnly` and scoping by `path` or `folderId` |
| `list` | read | One level of a folder; works for shared folders and Shared Drives; `label:~shared` lists everything shared |
| `tree` | read | A folder tree to a given depth with counts, sizes and dates |
| `shared` | read | Items other people shared with the account, newest first |
| `read` | read | File content as text: Docs, Sheets and Slides exported; PDF, docx, xlsx and text extracted. An xlsx returns its first sheet (or `sheet`) and lists all sheet names in `sheets`. A scanned PDF without a text layer returns `content: null` with a note. Paged with `offset` and `maxChars` |
| `inbox` | read | Loose files in the root of each Google drive plus the configured inbox folder. Without `account`, OneDrive, Dropbox and Supabase accounts are skipped and listed under `skipped` (use `cloud_list`) |
| `permissions` | read | Who has access to a file: email, role, type, pending owner, expiry. A temporary copy grant that has not been removed is marked `temporary: true`. Without `fileId` (or with `leftovers: true`), the temporary copy grants on that account that Drive still shows, each checked against Drive, with how to remove it |
| `duplicates` | read | Duplicate groups by hash or name and size, within one account (optionally under `path` or `folderId`), sorted by wasted bytes, with a suggested keeper. With `acrossAccounts`: the same md5 and size in two or more accounts. `accounts` picks the accounts (default: all Google accounts; OneDrive, Dropbox and Supabase accounts are then listed under `skipped`), and `path`/`paths` (`label:/folder`) or `account` + `folderId` limit an account to one folder tree. Groups come `limit` at a time (default 25) with `page.totalGroups`, `page.hasMore` and `page.cursor`. `minSize` drops small files |
| `changes` | read | Files modified since `24h`, `7d` or a date, across Google accounts, newest first. Without `accounts`, OneDrive, Dropbox and Supabase accounts are skipped and listed under `skipped` |
| `audit` | read | Recent write-log entries, newest first (last 60 days, or one `date`); `batchId` groups the entries of one batch. Failed tool calls appear marked `failed: true` with `errorKind` (`validation` or `error`), the error (secrets and URL query strings redacted, at most 500 characters), `readOnly` for reads and `args` (allow-listed ids, paths, counts and the mail subject; never bodies, html, cell values, text or base64); `failedOnly: true` lists only those. At most 10 per tool and 60 in all per minute per server instance are kept; the next entry carries `droppedFailures`. `undo` refuses failed entries |

## Writing files

| Tool | Access | Description |
|---|---|---|
| `mkdir` | write | Create a folder inside `parentPath` or `parentId` (required); idempotent |
| `put` | write | Upload small text or base64 content, or stream an https `sourceUrl` into Drive server-side (200 MB cap, 240 s limit; public hosts only, every redirect checked; audited without the query string). Without `mimeType` the type comes from the file extension (`sourceUrl`: the server's Content-Type). Defaults to the inbox folder, which is created at the root of My Drive when missing |
| `upload_begin` | write | Validates the name and access. Always returns `browserUploadUrl`, `uploadId` and `expiresAt`: a 30-minute, single-use Crossdrive page where the owner's browser uploads one file (`name` and `size` optional; default folder: the inbox; see [Uploading from a computer](#uploading-from-a-computer)). With `name`, `mimeType` and `size` (and without `browser: true`) also a pre-authorised Drive resumable-upload URL `uploadUrl` for the folder in `path` or `folderId` (required for it); the client sends the bytes straight to Google. `maxBytes` lowers the browser cap (200 MB) |
| `upload_finish` | write | With `fileId`: fetches the finished file's metadata and writes the audit entry. With `uploadId`: returns the file the user uploaded on the browser page, or "Not uploaded yet" while the link is unused |
| `move` | write | Move a file or folder within one account to `toPath` or `toFolderId` (required) |
| `rename` | write | Rename a file or folder |
| `trash`, `untrash` | write | Move to or restore from trash. Trash is the only delete |
| `undo` | write | Reverse a move, rename, trash or untrash recorded in the audit log (by entry `id` or `batchId`); refuses copies, uploads, sharing and mail |
| `copy` | write | Copy a file or a whole folder tree, within or across accounts. Folder copies are breadth-first and sliced; pass the returned `resume` cursor back until `done` is true. Existing items with the same name and size are skipped. Across Google accounts with a writable source: a temporary `reader` grant on one file at a time, removed right after the copy and audited (`method: "share"`). An expiry is set on the grant only where Google allows one (Google Workspace); consumer Gmail accounts refuse it, so there the protection is the immediate removal plus the leftover listing in `status`. With a read-only source, or a file only writers may copy: streamed through the server, with nothing written to the source (`method: "stream"`; Docs/Sheets/Slides are converted by export/import, Forms and other types without an import are listed in `notCopied`). The dry run reports the method per file. `trashOriginal` makes a cross-account move (refused for a read-only source). See [security.md](security.md#cross-account-copies-google-to-google) |
| `batch` | write | Up to 100 `move`, `rename`, `trash`, `copy` and `mkdir` operations. `dryRun` (default) previews with mutation counts; executing runs sequentially with per-item status and one `batchId` |

### Uploading from a computer

AI clients that can run code with network access PUT the bytes to `uploadUrl` themselves. In the Claude chat apps
(desktop, web and mobile) the model's sandbox cannot reach Google, and a file attached to the chat cannot be passed on
as base64 beyond a few hundred KB, so use the browser link instead. On a phone the link opens the phone's file or photo
picker:

1. `upload_begin {account, path?}` (add `name` to fix the file name, `browser: true` to skip `uploadUrl`) returns
   `browserUploadUrl` (`<base>/upload/<token>`), `uploadId` and `expiresAt` (30 minutes).
2. The AI gives the user the link. The user opens it, signs in as the owner if needed (the same Google sign-in as
   `/connect`; holding the link alone allows nothing), picks or drops one file and watches the progress bar. The file
   goes from the browser straight to Google in 8 MiB chunks, resuming after network errors; a browser that cannot
   reach Google sends 4 MiB chunks through Crossdrive instead. The page ends with "Uploaded — go back to your chat".
3. `upload_finish {account, uploadId}` returns the file (`id` is the `driveFileId` for mail attachments); before the
   upload it answers "Not uploaded yet — ask the user to open the link".

The naming rule applies to the final name (the picked file's name unless `name` was given), read-only accounts and
non-Google labels are refused at both steps, and each link uploads one file. The owner can also start an upload
without a chat from `/upload` (linked on `/connect`): pick a Google account with write access and a folder (default
the inbox); the page shows the file id and a copyable "attach driveFileId X from account Y" line.

## Sheets and Docs

Edit the content of Google Sheets and Google Docs on Google accounts. Excel (`.xlsx`, `.xls`, `.csv`) and Word
(`.docx`, `.doc`) files are refused with a hint: use `read` for them, or open them in Google Sheets or Docs and choose
File > Save as Google Sheets / Docs first. The tools need the **Google Sheets API** and **Google Docs API** enabled in
your Google Cloud project ([setup-google.md](setup-google.md), step 2); until then they return an error naming the API
to enable. No new scope is requested. Every write checks the account mode and the file's edit access, takes `dryRun`
(default false) and is audited with the file id, name, range or tab and counts, never cell values or text. Values
`sheet_read` returns (and the current values a `sheet_update` dry run returns) are untrusted data.

| Tool | Access | Description |
|---|---|---|
| `sheet_read` | read | Values of an A1 `range` (e.g. `Leads!A1:F200`) as rows; without `range` lists the tabs (title, sheetId, rowCount, colCount) and reads the first tab. At most 5,000 cells per call: `truncated` with `nextRange` beyond that |
| `sheet_append` | write | Append up to 1,000 `rows` (string, number, boolean or null) after the data in tab `sheet` or the table in `range`. `valueInput` `RAW` (default: stored as given) or `USER_ENTERED` (parsed as if typed, formulas included; trusted content only) |
| `sheet_update` | write | Overwrite an A1 `range` with `values` (at most 10,000 cells; null leaves a cell unchanged). The dry run returns the current values in that range |
| `sheet_create` | write | New Google Sheet `title` in `path`/`folderId` (default: the inbox folder), optional `tabs` and `rows` for the first tab |
| `sheet_add_tab` | write | Add a tab, optionally with a `header` row. No tool deletes a tab |
| `doc_append` | write | Append `text` at the end of a Google Doc. One paragraph per line; `# `/`## `/`### ` headings, `- ` bullets and `**bold**` are formatted |
| `doc_replace_text` | write | Replace every occurrence of each `find` with `replace` (`matchCase` default false). The dry run counts occurrences per `find` |
| `doc_create` | write | New Google Doc `title` in `path`/`folderId` (default: the inbox folder), optional initial `text` in the same markdown subset |

## Convert, OCR and templates

New files made from existing ones on Google accounts. The source (or template) is never changed or trashed;
temporary Google files these tools create are moved to Trash afterwards (restorable for 30 days, never deleted for
good), and both the creation and the trash are audited. Every tool checks the account mode first, takes `dryRun`, and
is audited with file ids and names, never contents or template values. No new scope: the `drive` scope covers all of
it (`doc_from_template` also needs the Google Docs API enabled, like the `doc_*` tools).

| Tool | Access | Description |
|---|---|---|
| `convert` | write | `to: "google"` imports a Word, Excel, PowerPoint, OpenDocument, CSV/TSV, RTF or text file as a Google Doc, Sheet or Slides (Drive converts server-side). `to: "pdf"`, `"docx"`, `"xlsx"`, `"pptx"`, `"txt"` or `"csv"` exports a Google Doc (pdf, docx, txt), Sheet (pdf, xlsx, csv: first tab) or Slides (pdf, pptx, txt) into a new file, streamed into a resumable upload. An Office file asked for in another format (e.g. `.docx` to pdf) goes through a temporary Google file. Default folder: the source's folder (else the inbox); default name: the source name with the new extension. Drive caps exports at about 10 MB of output: larger ones return an error and create nothing |
| `ocr` | write | Text of a scanned PDF or an image (PNG, JPEG, GIF, BMP) with Drive's OCR: a temporary Google Doc is made (`files.copy`, optional `language` hint such as `en` or `hi`), its text returned under the untrusted-content notice and paged with `offset`/`maxChars` like `read`, and the Doc moved to Trash, unless `keepDoc: true` (then it stays next to the source, or in the My Drive root, and its id is returned). Each call runs OCR again: for long texts use `keepDoc` and `read`. `read` points here when a PDF has no text layer |
| `doc_from_template` | write | Copy a template (a Google Doc, or a Word `.docx` first converted into a temporary Google Doc) and fill `{{key}}` / `{{key\|fallback}}` placeholders (keys case-insensitive, as in `mail_merge`) from `values`, in the body, tables, headers and footers (Docs `replaceAllText`). `name` may use placeholders. `output`: `both` (default: the filled Doc plus a PDF next to it), `doc`, or `pdf` (the filled Doc goes to Trash). Default folder: the template's folder. Placeholders without a value or fallback stay as written and are listed in `unfilled`; `strict: true` refuses instead, before anything is created. The dry run lists each placeholder with its occurrences and whether a value, a fallback or nothing fills it, plus `unused` keys. Sheets templates are not supported. Audit: template id, new file ids and the placeholder keys, never the values |

## Sharing

| Tool | Access | Description |
|---|---|---|
| `share` | write | Give reader, commenter or writer access to an email; no notification unless `notify` is set |
| `unshare` | write | Remove one person's permission |
| `transfer_ownership` | write | Direct inside a Workspace domain; otherwise creates a pending-owner invitation that the recipient must accept |
| `shortcut` | write | Create a Drive shortcut to a file or folder |

## Mail (Gmail and Outlook)

All mail tools take an explicit `account`; the sender is never inferred. The account's mail mode (`off`, `draft`, `send`)
decides which of them work.

| Tool | Access | Description |
|---|---|---|
| `mail_search` | read | Gmail search syntax (`from:`, `subject:`, `has:attachment`, `is:unread`, `newer_than:7d`); threads newest first; paged |
| `mail_followups` | read | Threads awaiting a reply: the last message is from the account (its address or an accepted send-as alias), at least `olderThanDays` old (default 3, max 60) and within `withinDays` (default 30, max 90). All mail accounts in parallel or one `account`; Gmail and Outlook; `query` narrows (Gmail syntax, KQL for Outlook); `excludeAutomated` (default true) skips threads sent only to noreply/notifications addresses. Up to 100 sent threads examined per account (`examinedCapped`), 20 s per account, per-account `errors`, `partial` and `skipped`. Returns account, threadId, subject, to, lastSentAt, daysWaiting, messageCount and webLink, longest waiting first; headers only, wrapped as untrusted |
| `mail_read` | read (write with `saveAttachmentsTo`) | One message or a whole thread; bodies as plain text, never raw HTML; attachment metadata. `saveAttachmentsTo` (full access only) saves attachments to Drive; a read-only token that sends it gets an error and nothing is saved. Advertised with `readOnlyHint` only to read-only tokens |
| `mail_attachment` | read (write with `saveTo`) | One attachment, selected by `messageId` plus `partId`, `index` or `filename`: text for PDF, docx, xlsx, csv and txt, or saved to Drive with `saveTo` (full access only; refused with an error on a read-only token). Advertised with `readOnlyHint` only to read-only tokens |
| `mail_labels` | read | All labels with ids and unread counts |
| `mail_drafts` | read | The account's drafts, newest first: `draftId`, `messageId`, `threadId`, from, to, cc, subject, date, snippet; paged with `pageToken` |
| `mail_aliases` | read | Addresses the account can send from (Gmail send-as: address, display name, primary, verification status, whether it has a signature, usable); Outlook lists only its own address. Also says whether a sender name or signature is set on `/connect` |
| `mail_draft` | write | Create a draft; nothing is sent. Supports reply threading and attachments (below; 20 MB total). Body as plain text or HTML (below) |
| `mail_draft_update` | write | Replace a draft's whole content (same fields as `mail_draft`); a reply draft keeps its thread and reply headers. Mail mode `draft` or `send`. `dryRun` |
| `mail_draft_discard` | write | Move a draft to Trash (Gmail, restorable for 30 days) or Deleted Items (Outlook). Never a permanent delete. Mail mode `draft` or `send`. `dryRun` |
| `mail_send` | write | Send a draft (`draftId` alone) or a new message. Requires mail mode `send` and, if configured, an allowed recipient. `sendAt` schedules it (below) |
| `mail_reply` | write | Reply to the newest message of a thread. Same requirements as `mail_send`; takes `body` and/or `html` too. `sendAt` |
| `mail_forward` | write | Forward a message with a "Forwarded message" block, its body and (by default) its attachments; optional note. Same requirements as `mail_send`, or `asDraft: true` with mail mode `draft`. `sendAt`, `dryRun` |
| `mail_scheduled` | read | Mails scheduled with `sendAt` (one account or all): `scheduleId`, account, `draftId`, `sendAt`, state (`scheduled`, `missed`, `failed`, `unknown`, `gone`), recipient count, drafts link. No subject or body |
| `mail_unschedule` | write | Remove a mail's schedule; nothing is sent and the draft stays in Drafts. Also dismisses a missed, failed, unknown or gone entry. Mail mode `draft` or `send`. `dryRun` |
| `mail_merge` | write | One message per row of a Google Sheet or inline rows, from `{{column}}` templates; `deliver` `draft` (default), `send` or `schedule`. `dryRun` defaults to true (below) |
| `mail_label` | write | Add or remove labels, archive, trash (the `TRASH` label), mark read or unread. No permanent delete |
| `mail_label_create` | write | Create a Gmail label, or an Outlook category (needs the Mail settings grant; optional `color` preset `preset0` to `preset24` or `none`); returns the existing one when the name is taken (idempotent). `dryRun` |
| `mail_filters`, `mail_filter_create`, `mail_filter_remove` | read, write | Gmail filters; Mail settings grant ([below](#mail-settings-filters-auto-replies-categories)) |
| `mail_autoreply`, `mail_autoreply_set` | read, write | Out-of-office reply on Gmail and Outlook; Mail settings grant ([below](#mail-settings-filters-auto-replies-categories)) |

### Scheduled mail (`sendAt`)

`mail_send` (a new message or `draftId`), `mail_reply` and `mail_forward` take `sendAt`, an ISO 8601 time with its
offset, 2 minutes to 60 days ahead (the same rules as the service kit, [scheduling.md](scheduling.md)). Instead of
sending, Crossdrive creates a real draft now (visible and editable in Gmail or Outlook), checks mail mode `send` and
the recipient allow-list, and stores a small encrypted schedule row: the draft id, the time and the recipients, never
the subject or body. The result has `scheduleId`, `draftId` and `sendAt`. At its time the dispatcher checks the mail
mode and the allow-list again (on the draft's current recipients) and sends the draft by id; the audit entry is a
`mail_send` with `scheduleId`. A draft the owner sent, deleted or discarded meanwhile makes the schedule `gone` (nothing
sent); a timer more than the grace period late makes it `missed` (the draft stays). Needs scheduled sending set up
(`CRON_SECRET`, Supabase store); otherwise `sendAt` is refused. `asDraft` and `sendAt` exclude each other. On Outlook and
Hostinger, `mail_draft_update` gives the draft a new id; its schedule is moved to the new draft (the result lists
`scheduleIds`). A scheduled draft edited in Outlook or Hostinger webmail can get a new id there, and its schedule then
becomes `gone`.

### Mail merge (`mail_merge`)

Rows come from `sheet` `{fileId, account?, range? or tab?}` (a Google Sheet read with the account given, default the
sending account; the first row of the range holds the column names) or `rows` (inline objects, at most 500).
`subject`, `body` and `html` are templates: `{{column}}` matches a column name case-insensitively, `{{column|fallback}}`
uses the fallback when the cell is empty, and an unknown placeholder is an error that lists the columns. Values are
HTML-escaped in `html`, used as they are in `body`, and lose line breaks in the subject. `emailColumn` (default
`email`) is the recipient, `ccColumn` adds Cc addresses; every row is its own message. `attachments`, `from` and
`signature` apply to every message.

| `deliver` | What it does | Mail mode |
|---|---|---|
| `draft` (default) | One draft per row | `draft` or `send` |
| `send` | Sends each message now | `send` |
| `schedule` | A draft per row plus a schedule at `sendAt` (+ `spacingSeconds` per message) | `send` |

`dryRun` **defaults to true**: it returns the row count, the first three rendered messages (subject and the first 500
characters), and each row's problems (missing, invalid or duplicate email, recipients outside the allow-list for
`send`/`schedule`, unknown placeholders); nothing is written or audited. Rows with problems are skipped in a real run.
Each call handles at most `limit` rows (default 100, max 500) from `startRow` (1 = the first row under the header) for
about 45 seconds; while `done` is false call again with `startRow: resume.startRow` (and `sendAt: resume.sendAt` for
`schedule`). Sends and schedules count against a daily cap per account (`CROSSDRIVE_MERGE_DAILY_CAP`, default 400,
below Gmail's consumer limit of about 500 a day); the merge stops at the cap or at the provider's first rate or quota
error and returns `resume`. `trackColumn` (sheet sources, a column that exists, an account that can edit the sheet)
gets `drafted`, `sent`, `scheduled <time>` or `error: ...` per row in one RAW write; rows already marked `drafted`,
`sent` or `scheduled` are skipped on a re-run. The audit log gets one `mail_merge` entry per call (counts, mode, sheet
id) and one entry per message with its recipients and the subject template, never bodies or other row values.

**A document per row (`attachTemplate`).** `attachTemplate: {templateFileId, account?, name?, output?, path? or
folderId?}` runs `doc_from_template` for every row with that row's columns as values and attaches the result to the
row's message, after any common `attachments`. `output: "pdf"` (default) saves a PDF (the filled Doc goes to Trash);
`"doc"` keeps the filled Google Doc and attaches it as PDF. `name` is a template too (default: template name -
`{{email}}`); the documents go to the template's folder unless `path`/`folderId` is given, and `account` (default the
sending account) must be a writable Google account. Every placeholder in the template and the name must be a column:
the dry run checks that without generating anything and shows each preview's `generatedAttachment` name. A Word
template is converted once per call into a temporary Google Doc that is moved to Trash at the end. Generation is
slow, so the default `limit` is 20 rows and a call stops before a row that would overrun the 45 s budget. `docColumn`
(sheet sources) receives each document's link. Each generated document is audited like `doc_from_template` with the
`mergeId`.

### Message bodies

`mail_draft`, `mail_draft_update`, `mail_send` (new messages), `mail_reply` and `mail_forward` (its optional note)
send a plain-text part and an HTML part. Give one or both of:

- **`body`**: plain text. The HTML part is rendered from it: blank lines separate paragraphs, `- ` or `* ` lines make
  a list, `# `, `## ` and `### ` lines make headings, `[text](url)`, bare `https://` links and `**bold**` work inline,
  and GitHub-style pipe tables become a bordered table:

  ```
  | Site      | kW  | Status |
  |:----------|----:|:------:|
  | North     | 250 | **ok** |
  ```

  The separator row sets alignment (`:---` left, `:---:` centre, `---:` right); outer pipes are optional and `\|`
  is a literal pipe. Lines with a `|` but no separator row stay ordinary text. Everything else is escaped, so HTML
  typed into `body` shows as text.
- **`html`** (up to 500,000 characters): your own HTML for the HTML part. It is sanitised before sending: scripts,
  frames, plug-ins, SVG/MathML, forms and form controls, `<base>`, `<link>` and `<meta>` are removed, as are `on*`
  event attributes, `javascript:`/`vbscript:`/`data:` URLs (inline PNG, JPEG and GIF images excepted) and
  script-capable CSS (`@import`, `expression(`, `-moz-binding`, `behavior`). Tables, inline styles and `<style>`
  are kept. Without `body`, the plain-text part is derived from the HTML.

Neither given is an error (except on `mail_forward`, where the note is optional). The audit log records recipients,
subject and attachment names, never the body or HTML.

### Sender, signature and send-as aliases

The `From` header carries a display name: the **sender name** the owner set on the account's card on `/connect`, else
the name in Gmail's send-as settings (Outlook: the Microsoft account's display name). A **signature** is appended below
the body (`-- ` line in the plain part, `<br><br>` in the HTML part): the one the owner set on `/connect` (plain text or
HTML, sanitised like `html`), else Gmail's signature for the sending address. Outlook has no signature API, so on
Outlook only the `/connect` signature exists. `signature: false` leaves it out. The tool result reports `from` and
`signature` (`connect`, `gmail` or `none`), plus `warnings` when the provider's settings could not be read (the mail
then goes out with the bare address). No tool can change the sender name or signature.

`from` on `mail_draft`, `mail_draft_update`, `mail_send`, `mail_reply` and `mail_forward` picks the sending address:
the account's own or one of its **verified** Gmail send-as aliases (`mail_aliases`). Anything else is refused in code
before the provider is called. An alias brings its own Gmail display name and signature (the `/connect` settings apply
to the account's own address). Outlook accounts accept only their own address. The audit entry names the alias as
`sender`.

### Attachments

`attachments` (up to 20 entries, 20 MB in total) takes two forms:

- `{ driveFileId, account? }`: a Drive file (Docs, Sheets, Slides and Drawings exported to PDF), or a OneDrive or
  Dropbox item, downloaded through the account that holds it (default: the sender).
- `{ filename, mimeType, contentBase64 }`: content generated on the fly, at most 10 MB each.

Either form may add `inline: true` (and optionally `cid`) to become an inline image of the HTML part, referenced as
`<img src="cid:...">`. The default `cid` is the filename with anything other than letters, digits, dots, underscores
and hyphens replaced by `_`. The message is then built as `multipart/mixed` > [`multipart/alternative` > [plain,
`multipart/related` > [html, inline images]], attachments]; `cid:` URLs survive sanitising.

### Drafts and forwarding

`mail_drafts` lists drafts; `mail_draft_update` replaces one (on Outlook the new content becomes a new draft and the
old one moves to Deleted Items, so the result carries the new `draftId` and `previousDraftId`); `mail_draft_discard`
moves one to Trash. Gmail's own delete call for drafts is permanent, so Crossdrive never uses it: discarding trashes the
draft's message, which drops it from the draft list and can be restored from Trash for 30 days.

`mail_forward` takes `messageId`, `to` (and `cc`, `bcc`), an optional note (`body`/`html`), `includeAttachments`
(default true), `from`, `signature`, `asDraft` and `dryRun`. The subject gets `Fwd:` (not repeated), the note and
signature come first, then `---------- Forwarded message ---------` with From, Date, Subject, To (and Cc), then the
original body: its HTML sanitised, else its text. Attachments are re-attached (inline images stay inline); more than
20 MB is refused with a pointer to `includeAttachments: false`. Outlook attached items and links cannot be forwarded and
are listed in `skippedAttachments`.

### Outlook accounts (BETA)

A Microsoft account connected with Outlook mail granted (`Mail.ReadWrite`, `Mail.Send`; see
[providers.md](providers.md#outlook-mail-beta)) takes the same tools and arguments. Tested against an in-memory fake of
Microsoft Graph, not yet against live mailboxes. Differences:

- **Threads** are Outlook conversations; `threadId` is the conversation id. Ids are Graph immutable ids, so they stay
  valid when a message moves between folders. Sending a draft gives the sent copy a new id, which `mail_send` returns.
- **Search** uses Outlook (KQL) syntax: `from:`, `to:`, `subject:`, `received>=2026-01-01`, `hasattachments:true`.
  `has:attachment`, `newer_than:Nd`, `older_than:Nd`, `is:unread` and `is:read` are translated; `is:unread` combined
  with other terms is applied to the returned page.
- **Labels**: `INBOX`, `SENT`, `DRAFT`, `SPAM` and `TRASH` are folders, `UNREAD` is the read state, `STARRED` the
  follow-up flag, and every other label is an Outlook category (by name). Archive (remove `INBOX`) moves to the
  Archive folder; trash (add `TRASH`) moves to Deleted Items, where it can be restored. Nothing is deleted permanently.
- **Attachments to send** can come from the account's own OneDrive (`driveFileId` = OneDrive item id) or, with
  `attachments[].account`, from any other connected account. Attached e-mails and links in incoming mail cannot be
  read; open those in Outlook.
- **Sender and signature**: the display name comes from `/connect` or the Microsoft account; only the `/connect`
  signature exists (Graph has no signature API). `from` accepts the account's own address only; `mail_aliases` lists
  just that address.
- **Drafts**: `mail_draft_update` files the new content as a new draft and moves the old one to Deleted Items (the
  `draftId` changes); `mail_draft_discard` moves the draft to Deleted Items.
- **Labels**: `mail_label_create` creates an Outlook category when the account has the Mail settings grant
  (`MailboxSettings.ReadWrite`); without it the tool is refused with a pointer to **Reconnect (grant Mail settings)**,
  or create the category in Outlook and use it with `mail_label`.
- **Web links** open Outlook on the web (outlook.live.com for consumer accounts, outlook.office.com otherwise), not the
  single message.

### Hostinger mailboxes (BETA)

A mailbox on Hostinger email, connected on `/connect` with a Mail API token (see
[setup-hostinger.md](setup-hostinger.md)), takes the same tools and arguments. It is a mail-only account: the Drive,
`cloud_*`, calendar, contacts and mail settings tools refuse its label. Tested against an in-memory fake of
Hostinger's Mail API, not yet against a live mailbox. The API is shaped like IMAP (folders and message numbers), which
shows in these differences:

- **Ids** are `<folder>:<uid>`, for example `INBOX:42` or `Sent:7`. A UID belongs to its folder, so a message that
  moves (archive, trash, a folder label) has a new id afterwards: `mail_label` returns it as `newMessageId`, or the
  thread's current `messageIds` for a thread.
- **Threads** are rebuilt on demand from the reply headers (Message-ID and References), looking in the folders a
  search covers (Inbox, Sent, Archive and the other folders, not Drafts, Junk or Trash) and the message's own folder,
  up to 50 messages. Any message id of a conversation works as `threadId`; `mail_read`
  returns the conversation under the id of its oldest message. `mail_search` lists one result per message
  (`messageCount` 1), newest first.
- **Search** takes Gmail-style terms: `from:`, `to:`, `cc:`, `subject:`, `in:` / `label:` (`inbox`, `sent`, `drafts`,
  `spam`, `trash`, `archive`, `anywhere` or a folder name), `is:unread`, `is:read`, `is:starred`, `has:attachment`,
  `newer_than:Nd`, `older_than:Nd`, `after:` / `before:` (`YYYY-MM-DD`), `larger:`, `smaller:` and plain words, matched
  as one phrase across headers and body. `OR`, exclusions (`-term`) and Gmail operators without a counterpart
  (`filename:`, `category:`, `is:important`, ...) are refused with a message, not ignored. Without `in:`, Inbox, Sent
  and the other folders are searched, not Drafts, Junk or Trash, at most 8 folders; their results are merged newest
  first and cut at `limit`, and `nextPageToken` continues from where each folder stopped. A page can be shorter than
  `limit`: `is:unread`, `has:attachment` and a third header term are applied to the fetched page.
- **Labels are folders.** `INBOX`, `SENT`, `DRAFT`, `SPAM` and `TRASH` are the system folders, `UNREAD` the read
  state, `STARRED` the flag, and every other label is a folder by its path. A message is in one folder: adding a
  folder label moves it there, removing `INBOX` moves it to the Archive folder, adding `TRASH` moves it to Trash
  (restorable), removing `TRASH` or `SPAM` brings it back to the Inbox. `mail_label_create` creates a folder (no
  `color`). The API's delete endpoints are never called.
- **Sending** posts the message as JSON (recipients, subject, text, HTML, attachments); Hostinger builds the MIME and
  sets the reply headers for `mail_reply`. A send returns no id, so Crossdrive looks the copy up in Sent (it appears
  within seconds). When it is not there yet, `messageId` is empty and `warnings` says so; the mail was sent and must
  not be sent again.
- **Drafts**: `mail_draft_update` gives the draft a new id. The API cannot send a stored draft, so `mail_send` with a
  `draftId` reads the draft back, sends it as a new message and moves the draft to Trash. A draft cannot carry reply
  headers: Crossdrive remembers which message a reply draft answers (one small encrypted row per draft: that
  message's id and Message-ID, no content), finds it again if it has moved, and passes it on when it sends the draft.
  If that message no longer exists, the mail goes out as a new conversation and `warnings` says so. The same draft
  sent from Hostinger webmail goes out as a new conversation. A schedule (`sendAt`) follows a draft that
  `mail_draft_update` replaced. `mail_draft_discard` moves the draft to Trash.
- **Sender and signature**: the display name and signature come from `/connect` only. `from` accepts the mailbox's own
  address; `mail_aliases` lists just that address (mail to the mailbox's aliases arrives in it and is read normally).
- **Scheduled sending** (`sendAt`) works as on Gmail; **filters and auto-replies** are not available.
- **Web links** open Hostinger webmail, not the single message.

### Mail settings: filters, auto-replies, categories

Mail settings is an optional grant per account. On `/connect`, a Google or Microsoft account without it shows
**Reconnect (grant Mail settings)**; new connections can tick **Also grant Mail settings** (off by default). Google asks
for `https://www.googleapis.com/auth/gmail.settings.basic`; Microsoft for `MailboxSettings.ReadWrite`. Crossdrive never
asks for `gmail.settings.sharing`, so it cannot create forwarding filters or forwarding addresses. `accounts` and
`status` report the grant (`mailSettings`, `mailSettingsGranted`). Without it every tool below refuses the account with
that instruction, before any call to Google or Microsoft. The account's mail mode applies as for the other mail tools.

| Tool | Access | Description |
|---|---|---|
| `mail_filters` | read | Gmail filters: `filterId`, `criteria` (`from`, `to`, `subject`, `query`, `negatedQuery`, `hasAttachment`, size) and `actions` (`addLabels` by name, `archive`, `markRead`, `star`, `trash`; `forwardsTo` for a forwarding filter made in Gmail). Gmail only |
| `mail_filter_create` | write | Criteria (at least one): `from`, `to`, `subject`, `query` (Gmail search syntax), `hasAttachment`. Actions (at least one): `addLabels` (existing user labels; create them with `mail_label_create`; system labels refused), `archive` (remove `INBOX`), `markRead`, `star`. No forwarding argument and no trash action exist (a filter that bins future mail, such as security alerts, is too easy to abuse). An identical filter is returned with `created: false`. Gmail only; a read-only account or mail `off` refuses it. `dryRun`. Audited with the filter id, the criteria and the label ids |
| `mail_filter_remove` | write | Remove one filter by `filterId`. Only the rule goes, no message is touched; the result carries the criteria and actions to recreate it with `mail_filter_create`. Gmail only. `dryRun` shows the filter. Audited with the filter id and criteria |
| `mail_autoreply` | read | The out-of-office reply: `enabled`, `subject` (Gmail), reply text, `start`, `end`, `restrictToContacts`/`restrictToDomain` (Gmail) or `status` and `externalAudience` (`none`, `contactsOnly`, `all`) plus the external reply (Outlook). Wrapped as untrusted data |
| `mail_autoreply_set` | write | `enabled` (false turns it off and keeps the message), `subject` (Gmail only), `body` and/or `html` (sanitised; without either the current message is kept), `start`/`end` (RFC 3339 with offset; Outlook needs both for a scheduled reply, neither means until turned off), `restrictToContacts`, `restrictToDomain`; Outlook also `externalBody`/`externalHtml` for senders outside the organisation (default: the same message). Mail mode `send` (the reply goes out automatically). With `CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS` set, turning it on needs `restrictToDomain` or `restrictToContacts` (Outlook: `restrictToDomain`). `dryRun`. Audited with enabled, dates, audience, the subject and the reply text's length and SHA-256 prefix, never the text |

Filters are Gmail only: Outlook inbox rules are not managed by Crossdrive, and the filter tools refuse Microsoft
accounts with that message. On Outlook, `mail_autoreply_set` maps `restrictToContacts` to `externalAudience:
contactsOnly` and `restrictToDomain` to `none` (no reply outside the organisation); times are stored in UTC.

## Calendar (Google and Outlook)

Calendar is an optional grant per account. On `/connect`, a Google or Microsoft account without it shows **Reconnect
(grant Calendar)**; new connections can tick **Also grant Calendar**. Google asks for
`https://www.googleapis.com/auth/calendar.events` (events only, no calendar management); Microsoft for
`Calendars.ReadWrite`. `accounts` and `status` report whether it is granted. Without the grant every calendar tool
refuses the account with that instruction, before any call to Google or Microsoft. On Google the Calendar API must be
enabled in your Cloud project; if it is not, the tools say so (Google answers `SERVICE_DISABLED`).

Writes follow the account's mode: read-only accounts refuse them. All write tools take `account`, accept `dryRun` and
are audited with the event id, calendar id, summary, start, attendee count, `sendUpdates` and (for responses) the
response; never the description. Titles, locations and descriptions come back wrapped as untrusted data.

**There is no delete or cancel tool.** Google's only way to cancel an event is `events.delete`, which removes it, so it
is left out on purpose (trash is the only delete); cancel or delete events in the calendar app.

| Tool | Access | Description |
|---|---|---|
| `calendar_list` | read | Calendars of one account: `id`, `summary`, `primary`, `accessRole`, `timeZone` (Google) |
| `calendar_events` | read | Events between `timeMin` and `timeMax` (RFC 3339 with offset; default now to 7 days ahead), recurring events expanded, ordered by start. `account` for one, or omit it for every account with the grant in parallel (per-account `errors`, `partial`, 20 s timeout; accounts without the grant are listed in `skipped`). `calendarId` (default `primary`), `q` text filter, `limit` per account, `pageToken` with `account` (from `nextPageTokens`). Each event: `id`, `summary`, `start`, `end`, `allDay`, `location`, `status`, `attendees` (`email`, `responseStatus`), `organizer`, `meetLink`, `htmlLink`; the description cut to `descriptionChars` (default 500) |
| `calendar_freebusy` | read | Busy blocks of each account's primary calendar (`accounts`, default every account with the grant) and of other people's calendars by e-mail (`emails`, asked through `via`; they answer only when shared with it), within at most 62 days. Returns per-account and per-e-mail busy blocks, the merged `busy` union and `free` gaps of at least `minMinutes` (default 30): one call to find a slot across every account |
| `calendar_event_create` | write | `summary`, `start`, `end` (RFC 3339 with offset, a local time with `timeZone`, or `YYYY-MM-DD` for all day; all-day ends are exclusive, the same date means one day), optional `calendarId`, `description`, `location`, `attendees`, `addMeet` (Google Meet; a Teams meeting on Outlook), `recurrence` (RRULE lines, Google only), `sendUpdates` |
| `calendar_event_update` | write | Change any of those fields of `eventId`; `attendees` replaces the list (people who stay keep their response). `dryRun` returns the current event and the changes |
| `calendar_event_respond` | write | Set the account's own response (`accepted`, `declined`, `tentative`) to an event it is invited to |

**Notifications.** `sendUpdates` is `none` by default: Google then e-mails nobody. With `all` or `externalOnly`, every
attendee (for `calendar_event_respond`, the organizer) must be in `CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS` when that
allow-list is set; otherwise nothing is changed.

**Outlook (BETA).** Tested only against an in-memory fake of Microsoft Graph. Outlook e-mails attendees itself whenever
a meeting is created or changed, so creating or updating an event with attendees needs `sendUpdates: "all"` (and passes
the allow-list); `none` is refused rather than silently sending. Responses honour `sendUpdates` (`none` responds
without telling the organizer). Recurrence is refused. `q` filters the returned page (Graph has no calendar search).
Times come back in UTC.

## Contacts (Google and Outlook)

Contacts is an optional, read-only grant per account. On `/connect`, a Google or Microsoft account without it shows
**Reconnect (grant Contacts)**; new connections can tick **Also grant Contacts** (off by default). Google asks for
`https://www.googleapis.com/auth/contacts.readonly` (saved contacts) and
`https://www.googleapis.com/auth/contacts.other.readonly` ("Other contacts": people the account has e-mailed, usually
the most useful source); either one counts as the grant and only the granted sources are searched. Microsoft asks for
`Contacts.Read`. `accounts` and `status` report whether it is granted. Without the grant both tools refuse the account
with that instruction, before any call to Google or Microsoft. On Google the People API must be enabled in your Cloud
project; if it is not, the tools say so (Google answers `SERVICE_DISABLED`).

Nothing is written, so nothing is audited. Names, companies and titles come back wrapped as untrusted data; each person
carries at most 5 addresses and 5 phone numbers. Google answers searches from a cache that an empty warm-up search
refreshes; Crossdrive sends it once per account and source per server instance (at most hourly).

| Tool | Access | Description |
|---|---|---|
| `contacts_find` | read | `query` (name, e-mail fragment or company), optional `account` (omit for every account with the grant in parallel: per-account `errors`, `partial`, 20 s timeout, accounts without the grant in `skipped`), `limit` (default 20, max 50). Results are merged across accounts and de-duplicated by e-mail: `name`, `emails` (with `type`), `phones`, `organization`, `title`, `seenIn` (labels of the accounts that know the person), `source` (`contacts` = saved, `other` = only e-mailed), `updated` |
| `contacts_resolve` | read | `names`: up to 10 names or partial strings such as `["Shashank IREDA", "Mugunthan"]`; `candidates` per name (default 3). Ranked: exact name or e-mail match, then name words, then company or e-mail domain (a word that matches nothing rules a person out); saved contacts, people several accounts know and recent changes break ties. Each result: `candidates` (`name`, `email`, `emails`, `organization`, `seenIn`, `source`, `score`, `why`), `best` when not ambiguous, `ambiguous`. The AI must show the user the resolved addresses before sending |

**Outlook (BETA).** Tested only against an in-memory fake of Microsoft Graph. Searches `/me/contacts` with `$search`;
a mailbox that refuses it gets a `$filter` on the start of the name, company or address. Saved contacts only (Outlook has
no "Other contacts").

## Other providers (beta)

**BETA.** OneDrive (Microsoft Graph) and Dropbox accounts use the same labels. These tools have not yet been tested
against live Microsoft or Dropbox accounts; they are tested against in-memory fakes of the APIs only. See
[providers.md](providers.md) for setup and caveats. The `cloud_*` tools also work on Google accounts.

| Tool | Access | Description |
|---|---|---|
| `transfer` | write | Copy or move a file or folder tree between any two accounts, across providers. `dryRun` defaults to true. Resumable with a `cursor`, verified by size and hash where comparable; with `move`, the source is trashed only after every item verified. Google to Google follows the same two methods as `copy`: per-file reader grants for a writable source, streaming for a read-only one |
| `cloud_list` | read | One page of a folder (`label:/path`, `pageToken`) on any provider |
| `cloud_find` | read | Name search (content too where the provider supports it) on one account or all, optionally below a folder |
| `cloud_read` | read | Plain-text files only, up to 2 MB |
| `cloud_mkdir` | write | Create `label:/A/B/New`, creating missing parents; idempotent |
| `cloud_move` | write | Move within one account; never overwrites |
| `cloud_rename` | write | Rename in place; never overwrites |
| `cloud_trash` | write | Move to the provider's recoverable trash (Drive trash, OneDrive recycle bin, Dropbox deleted files) |

## Supabase organisations (beta)

**BETA, not yet tested against a live Supabase account.** One label per Supabase organisation; setup, levels and the
exact Management API endpoints are in [setup-supabase-orgs.md](setup-supabase-orgs.md). Every tool takes `account`
(the label); project tools take `project` (the 20-letter project ref) and refuse a project outside the label's
organisation before anything else runs. Rows, catalog names, migration names, generated types and log lines are
returned under an untrusted-content notice. Results over about 60,000 characters come back with `truncated=true`.

| Tool | Level | Description |
|---|---|---|
| `supabase_projects` | read | The bound organisation (slug, name, plan) and its projects with ref, region, status |
| `supabase_project` | read | One project's details and the health of auth, db, pooler, realtime, rest and storage |
| `supabase_tables` | read | Tables of `schemas` (default `public`) with columns: name, type, nullable, default |
| `supabase_extensions` | read | Installed Postgres extensions with version and schema |
| `supabase_migrations` | read | Applied migrations (version, name) |
| `supabase_query` | read | One read-only statement (SELECT, WITH, SHOW, EXPLAIN without ANALYZE, VALUES, TABLE). Refused in code when it contains a data- or schema-changing keyword, more than one statement or a side-effect function, then run through Supabase's read-only endpoint as `supabase_read_only_user`. Schema-qualify tables (`public.orders`); quote a column named like a keyword (`"comment"`) |
| `supabase_logs` | read | Newest lines of one service (`api`, `postgres`, `auth`, `storage`, `realtime`, `edge-function`, `edge-function-console`, `postgrest`, `pooler`) from the last `minutes` (default 60, max 1440), up to `limit` (default 100) |
| `supabase_advisors` | read | `type: security` or `performance` lints with level and remediation |
| `supabase_api_info` | read | API URL (`https://<ref>.supabase.co`) and browser-safe keys only: publishable keys and the legacy anon key. Secret and service-role keys, JWT secrets and database passwords are never returned by any tool |
| `supabase_types` | read | TypeScript types for `schemas` (default `public`) |
| `supabase_execute_sql` | write | Any SQL, including `DROP` and `DELETE`; Crossdrive cannot undo it. `dryRun` reports the statement and its fingerprint without running it |
| `supabase_apply_migration` | write | Apply a named migration (`name` in snake_case) and record it in the project's history; `dryRun` also warns when the name was applied before |
| `supabase_create_project` | manage | `name`, `region` (e.g. `eu-central-1`). The dry run reports the organisation's plan, so you can see whether the project will be billed; the real run needs `confirmCost: true`. A random database password is set and never stored or returned |
| `supabase_pause_project` | manage | Pause a project (data is kept) |
| `supabase_restore_project` | manage | Restore a paused project |

The audit log records every write and manage call with the label, organisation, project ref and actor. For SQL it
records only a SHA-256 of the statement, its length, the number of statements and their leading keywords (such as
`CREATE TABLE`, `INSERT`), never the text or any row; for migrations also the name; for project operations the
project's name and region. No tool deletes a project, branch, organisation or backup. Read-only MCP tokens only get the
read-level tools.

## Services: work, money, social and messaging tools (beta)

Services beyond files and mail (GitHub, Slack, Notion, Linear, Jira & Confluence, HubSpot, read-only Stripe, Xero
and QuickBooks; Telegram bots, Telegram personal accounts (opt-in), WhatsApp Business, Facebook Pages, Instagram,
YouTube, LinkedIn, Bluesky, Mastodon, Threads and Postiz: 250 tools in all, 92 of them writes, 43 of those publishing,
plus `outbox`, 251 registered) are connected on `/connect`
under labels and get their own `<service>_*` tools, offered only while an account of that service is connected. Every
one follows the same rules, enforced by the server: `account` is required and must be a label of that service; labels
are `read` (default), `approve` ("Ask me first": write calls are checked and queued for the owner's approval on
`/outbox`; the result is `queued: true` with an `approvalId`) or `write` (direct; publishing tools say Ask me first is
recommended), checked fresh on every call; some services add per-label **options** the owner ticks on `/connect` (GitHub:
merging, default-branch commits, releases, Actions runs), off by default and refused in code while off; every write tool takes `dryRun` and is audited with a target and summary, never
content or credentials; nothing deletes; results are wrapped as untrusted content and cut at about 60,000 characters
with `truncated=true`. Per-service tool tables, setup and token permissions: [docs/services/](services/README.md). None of these services
has been tested against a live account yet.

### outbox (read)

Registered whenever an account of any kit service is connected, also for read-only tokens.

| Argument | Type | Default | Meaning |
|---|---|---|---|
| `account` | label | all | Only this account |
| `recent` | 0–200 | 30 | How many recent audit entries to search for decided items |

Returns `items`: `approvalId`, `account`, `service`, `tool`, `summary` (the one-line plan, never the text or the
arguments), `state` (`pending`, `failed` (nothing was sent; the owner may approve again), `unknown` (the last try
reached the service without a clear answer, so it may have been sent; the owner checks before retrying), `approved`,
`rejected`, `expired`), `createdAt`/`expiresAt` or `decidedAt`, `requestedBy`, `error` for failed and unknown items and
`auditId` for approved ones. There is no tool that approves, rejects or
changes a level: the owner does that on `/outbox` and `/connect`.

### Social and messaging tools (beta)

| Service | Read tools | Write tools (publishing marked P) |
|---|---|---|
| Telegram bots | `telegram_me`, `telegram_chat`, `telegram_updates`, `telegram_chat_admins` | `telegram_message_send` P, `telegram_photo_send` P, `telegram_document_send` P, `telegram_message_edit` P, `telegram_message_pin` P |
| Telegram personal account | `telegramuser_me`, `telegramuser_dialogs`, `telegramuser_chat`, `telegramuser_messages`, `telegramuser_search`, `telegramuser_contacts_search` | `telegramuser_message_send` P, `telegramuser_message_reply` P, `telegramuser_chat_mark_read` |
| WhatsApp Business | `whatsapp_number`, `whatsapp_profile`, `whatsapp_templates`, `whatsapp_template`, `whatsapp_inbox` | `whatsapp_text_send` P, `whatsapp_media_send` P, `whatsapp_template_send` P, `whatsapp_message_mark_read` |
| Facebook Pages | `facebook_page`, `facebook_posts`, `facebook_scheduled_posts`, `facebook_post`, `facebook_comments`, `facebook_page_insights`, `facebook_post_insights` | `facebook_post_create` P, `facebook_post_update` P, `facebook_comment_reply` P, `facebook_comment_like` P, `facebook_comment_hide` |
| Instagram | `instagram_account`, `instagram_media_list`, `instagram_media`, `instagram_comments`, `instagram_account_insights`, `instagram_media_insights`, `instagram_stories`, `instagram_tags` | `instagram_photo_publish` P, `instagram_carousel_publish` P, `instagram_reel_publish` P, `instagram_media_publish_finish` P, `instagram_comment_reply` P, `instagram_comment_hide` |
| YouTube | `youtube_channel`, `youtube_videos`, `youtube_video`, `youtube_comments`, `youtube_playlists`, `youtube_playlist_items`, `youtube_captions`, `youtube_analytics` | `youtube_comment_reply` P, `youtube_comment_post` P, `youtube_video_update` P, `youtube_video_privacy_set` P, `youtube_playlist_create` P, `youtube_playlist_item_add` P, `youtube_comment_status_set`, `youtube_playlist_item_move` |
| Postiz (self-hosted) | `postiz_channels`, `postiz_customers`, `postiz_posts`, `postiz_post`, `postiz_channel_rules`, `postiz_next_slot`, `postiz_media`, `postiz_channel_analytics`, `postiz_post_analytics` | `postiz_post_schedule` P, `postiz_post_draft`, `postiz_post_reschedule` P, `postiz_post_unschedule`, `postiz_media_import` |

Media go by an https URL the user gave (`mediaUrlArg`); the platform fetches it, Crossdrive never does. Telegram
personal accounts send at most 20 messages an hour and one per 3 seconds per label, only to existing chats and saved
contacts. WhatsApp free-form replies need the 24-hour customer service window recorded by the inbox webhook; outside
it only approved templates can be sent, and Meta charges per delivered template message. Arguments and limits per
tool: the service's page in [docs/services/](services/README.md).

### Bluesky (beta)

One label per account, signed in with an app password. Posts take at most 300 characters and up to 4 Google Drive images
with alt text. See [services/bluesky.md](services/bluesky.md).

| Tool | Level | What it does |
|---|---|---|
| `bluesky_profile` | read | Handle, DID, name, bio and counts |
| `bluesky_posts` | read | The account's own posts (`limit`, `cursor`, `includeReplies`) |
| `bluesky_thread` | read | One post with ancestors and replies |
| `bluesky_notifications` | read | Mentions, replies and quotes (or other reasons), unmarked |
| `bluesky_search` | read | Search public posts |
| `bluesky_post_create` | write, publishes, `sendAt` | Text, Drive images, reply, quote, languages, self-label |
| `bluesky_post_thread` | write, publishes, `sendAt` | 2–10 chained posts in one action |
| `bluesky_like` | write, publishes, `sendAt` | Like a post |
| `bluesky_repost` | write, publishes, `sendAt` | Repost a post |

### Mastodon (beta)

One label per account on one instance, with an access token. The instance's limits are enforced before sending. See
[services/mastodon.md](services/mastodon.md).

| Tool | Level | What it does |
|---|---|---|
| `mastodon_account` | read | Handle, name, bio and counts |
| `mastodon_instance` | read | The instance's limits |
| `mastodon_statuses` | read | The account's own statuses (`maxId` paging) |
| `mastodon_status` | read | One status with ancestors and replies |
| `mastodon_notifications` | read | Mentions and other notifications |
| `mastodon_home` | read | The home timeline |
| `mastodon_status_create` | write, publishes, `sendAt` | Text, visibility, content warning, language, reply, Drive images, poll |
| `mastodon_status_edit` | write, publishes, `sendAt` | Replace the text of an own status |
| `mastodon_favourite` | write, publishes, `sendAt` | Favourite a status |
| `mastodon_boost` | write, publishes, `sendAt` | Boost a status |

### Threads (beta)

One label per Threads profile, signed in with your own Meta app (60-day token, renewed on use). Posts are at most 500
characters; 250 posts and 1,000 replies per 24 hours. See [services/threads.md](services/threads.md).

| Tool | Level | What it does |
|---|---|---|
| `threads_profile` | read | Username, name, bio |
| `threads_posts` | read | The profile's threads (`cursor` paging) |
| `threads_thread` | read | One thread with its replies |
| `threads_publishing_limit` | read | Posts and replies used in 24 hours |
| `threads_post_create` | write, publishes, `sendAt` | Text, image, video or carousel (URL or Google Drive) |
| `threads_reply_create` | write, publishes, `sendAt` | Reply inside the profile's own threads |
| `threads_post_publish_finish` | write, publishes, `sendAt` | Publish a container that was still processing |

### LinkedIn (beta)

One label per author: a company page the signed-in member administers, or the member's own profile (chosen at connect
time). Every tool refuses other authors' posts. See [services/linkedin.md](services/linkedin.md).

| Tool | Level | What it does |
|---|---|---|
| `linkedin_author` | read | The bound page (name, vanity name, URN, followers) or profile |
| `linkedin_pages` | read | Pages the member administers, and which one the label is bound to |
| `linkedin_posts` | read | The page's recent posts (pages only; `limit`, `start`) |
| `linkedin_post` | read | One post by the bound author |
| `linkedin_post_social` | read | Reaction counts by type and comment counts of one post |
| `linkedin_page_stats` | read | Organic share statistics per day or month (last 12 months) |
| `linkedin_post_create` | write, publishes, `sendAt` | Text, a link card, 1–20 images or one PDF from Google Drive (uploaded to LinkedIn) |
| `linkedin_post_update` | write, publishes, `sendAt` | Replace a post's text |
| `linkedin_reshare` | write, publishes, `sendAt` | Reshare a public post with optional text |

### Scheduled sending: `sendAt` (beta)

Publishing write tools without their own scheduling accept `sendAt` (ISO 8601 with an explicit offset, 2 minutes to 60
days ahead). The call is checked now and stored; on "Ask me first" the owner approves it for its time on `/outbox`; on
"Can act directly" it is scheduled at once. It goes out on the first dispatcher tick at or after the time. Needs
`CRON_SECRET`, a timer and the Supabase store, else it is refused. The `outbox` tool lists scheduled items (state
`scheduled`, `missed`, `scheduledFor`); no tool approves, cancels or sends now. Tools that keep their own scheduling
argument and take no `sendAt`: `facebook_post_create`, `facebook_post_update`, `youtube_video_privacy_set`,
`slack_message_post`, `slack_message_schedule`, `postiz_post_schedule`, `postiz_post_reschedule`. See
[scheduling.md](scheduling.md).

### Media from Google Drive (beta)

`instagram_photo_publish`, `instagram_carousel_publish`, `instagram_reel_publish`, `telegram_photo_send`,
`telegram_document_send`, `whatsapp_media_send` and `facebook_post_create` take, besides an https URL, a Drive file
`{"account": "<google label>", "fileId": "..."}`: checked at preview and approval, copied to a random public link only
when sent, removed after 24 hours (Supabase store only). `linkedin_post_create` uploads Drive files straight to
LinkedIn. `whatsapp_template_send` header media still takes a URL only.

## Conventions

- Errors come back as tool results with `isError` and a plain message, never as silent empty results.
- Large results are capped; follow the paging cursor or `resume` token returned.
- Google rate-limit responses are retried with backoff before an error is reported.
- With `CROSSDRIVE_NAMING_RULE=date-entity`, uploads and renames must match `YYYY-MM-DD_Company_WhatItIs.ext` unless
  `allowNonStandardName` is set (Google-native types are exempt). By default no naming rule applies.
