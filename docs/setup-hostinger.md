# Connect a Hostinger mailbox (BETA)

Crossdrive can connect a mailbox hosted on Hostinger email (for example `hello@your-domain.com`) next to your Gmail
and Outlook accounts, under its own label. The same mail tools then work on it: search, read, attachments, labels,
drafts, reply, forward and, when you allow it, send.

**BETA: not yet tested against a live Hostinger mailbox.** The adapter follows Hostinger's published Mail API
reference and is tested against an in-memory fake of that API. Start with mail as drafts only (the default), read a
few messages, create a draft and look at it in Hostinger webmail before you allow sending.

Nothing has to be set on the server: there are no environment variables and no app to register.

## What you need

A **Mail API token** for the mailbox. This is a token of Hostinger's Mail API (`api.mail.hostinger.com`), created
inside the e-mail domain. Two other things look similar and do not work:

- the mailbox **password** (used for webmail, IMAP and SMTP): Crossdrive never asks for it;
- an **hPanel / Hostinger API token** (used for hosting, domains and DNS): the Mail API does not accept it.

## 1. Create the token in Hostinger

1. Sign in to Hostinger and open **Emails**, then the e-mail domain the mailbox belongs to.
2. In that domain's sidebar open **Agentic Mail**, then **API access**.
3. Create a token. Name it `Crossdrive`.
4. Scope it to **the one mailbox** you want to connect, with the **SMTP/IMAP actions** permission (reading, drafts
   and sending). It needs no webhook permission.
5. Copy the token. Hostinger shows it only once.

A token that covers several mailboxes works too, but one Crossdrive label is always one mailbox: you then name the
mailbox in the form, and connect each further mailbox under its own label.

## 2. Connect it on `/connect`

1. Open `/connect` on your Crossdrive server and find **Hostinger Mail** under Files & mail.
2. Choose a label, for example `hello` (lower-case letters, digits and dashes).
3. Paste the token. Leave **Mailbox address** empty unless the token covers more than one mailbox.
4. Press **Connect**.

Crossdrive checks the token with Hostinger, binds the label to the mailbox and stores the token encrypted with the
account record (AES-256-GCM, the same record that holds the other accounts' tokens). The token is read from the form
only: it is never shown again, never put in a URL, a log or the audit log, and no tool returns it.

Only you paste the token, and only into this page. Do not send it to an AI client in a chat.

## 3. Decide what the AI client may do

The mailbox's card on `/connect` has two switches:

- **Mail**: `Off`, `Drafts only` (the default) or `Can send`. With drafts only, the AI client prepares messages that
  you send yourself from Hostinger webmail.
- **Mailbox**: `Read only` or `Read and organise` (the default). Read only refuses every change: no drafts, no
  labels, no moves.

`CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS`, when set on the server, limits recipients on this mailbox like on every other.

## Aliases and forwarders

Mail sent to an alias of the mailbox arrives in the mailbox, so the one connection reads it. Sending always goes out
from the mailbox's own address: the Mail API offers no alias as sender, and `mail_aliases` lists only that address.
A forwarder (mail passed on to another address) is not a mailbox and cannot be connected.

## How it differs from Gmail

The Mail API is shaped like IMAP (folders and message numbers), so a few things differ. The mail tools say so in
their results; the full list is in [tools.md](tools.md#hostinger-mailboxes-beta).

- **Ids** look like `INBOX:42` (folder and number). A message that moves to another folder (archive, trash, a folder
  label) gets a new id, which the tool returns.
- **Conversations** are rebuilt from the reply headers when you read one; search lists one result per message.
- **Labels are folders.** A message is in one folder at a time. Archive moves it to the Archive folder; trash moves
  it to Trash, where it can be restored. Crossdrive never deletes mail permanently.
- **Search** understands `from:`, `to:`, `cc:`, `subject:`, `in:`, `is:unread`, `is:starred`, `has:attachment`,
  `newer_than:7d`, `after:`/`before:` and plain words (as one phrase). It has no `OR` and no exclusions.
- **Sending** returns the id of the copy in Sent. Hostinger files that copy a moment after sending; when it is not
  there yet, the result says so and has no id.
- **Drafts** opened and sent from Hostinger webmail go out as new messages; a reply drafted through Crossdrive keeps
  its place in the conversation only when it is sent through Crossdrive (`mail_send` with the `draftId`).
- No filters, auto-replies, calendar, contacts or files on this kind of account.

## Replace or remove the token

- **Replace**: on the mailbox's card open **Replace token…** and paste a new one. The label stays on the same
  mailbox, with the same switches.
- **Disconnect**: removes the label and the stored token from Crossdrive. It does not revoke the token at Hostinger
  (the Mail API has no call for that): delete the token under Agentic Mail, API access as well.
- If the token is deleted or its scope changed in Hostinger, `status` and `/connect` report the mailbox as needing
  attention.
