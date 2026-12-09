# Scope justifications (draft)

Drafts for the "how will you use the data" fields. Edit to match the product as shipped. Google may push back on the
breadth of `drive`; be prepared to explain why narrower scopes fail, and to reconsider the design (see the closing
section). Whether each scope is sensitive or restricted must be confirmed against Google's current scope list.

## https://www.googleapis.com/auth/drive

Crossdrive lets a user's own AI assistant organise files across the user's Google Drive accounts: search, move, rename,
trash, copy, share and upload. The assistant works on files the user did not create with Crossdrive (the user's existing
folders, files shared with them, and Shared Drives).

Why narrower scopes are insufficient: `drive.file` only covers files created or opened by the app itself, so it cannot
list, search, move or rename the user's existing files, which is the core purpose. `drive.readonly` and
`drive.metadata.readonly` do not permit moving, renaming, trashing, copying or uploading. `drive.appdata` is unrelated.
`drive.install` is unrelated. Only `drive` allows the app to act on the user's existing files, including those in
Shared Drives and files shared by others, which the user explicitly asks the assistant to organise.

Data handling: file contents are streamed to the user's chosen AI client on request and are not stored by Crossdrive.
Only metadata needed to execute an operation and an audit entry (tool, account, item id, outcome) are recorded. There is
no permanent delete; deletion is to Drive trash only.

## https://www.googleapis.com/auth/gmail.modify

Used to apply and remove labels, archive, mark read or unread and move messages to trash on the user's request, and to
read messages and threads for the user's assistant (search, read, attachment download).

Why narrower is insufficient: `gmail.readonly` allows reading but not labelling, archiving or trashing. `gmail.labels`
manages label definitions but cannot apply labels to messages. `gmail.metadata` excludes message bodies and attachments.
Only `gmail.modify` covers reading plus label, archive and trash changes in one scope. We do not request
`https://mail.google.com/` because we never permanently delete.

Data handling: message content is passed to the user's AI client only when requested and is not stored; the audit log
records recipients, subject and ids for writes but never bodies.

## https://www.googleapis.com/auth/gmail.compose

Used to create and update drafts (including reply drafts with Drive attachments) on the user's request. In the default
configuration this is the only way mail is composed: the user reviews and sends the draft from Gmail.

Why narrower is insufficient: `gmail.modify` does not include creating drafts (unsure; check Google's scope table), and
no narrower scope than `gmail.compose` creates drafts. Without it the assistant cannot prepare a reply for the user to
review.

Data handling: draft content is created from text the user's assistant supplies and is stored only in the user's own
Gmail.

## https://www.googleapis.com/auth/gmail.send

Used only when the user explicitly sets an account's mail mode to "send" on the connect page. It allows the assistant to
send a draft or a reply the user has asked for, optionally limited to an allowlist of recipients. For accounts in the
default "draft" mode the scope is granted but the server refuses to send.

Why narrower is insufficient: sending requires `gmail.send` or `gmail.compose` plus `gmail.send`; there is no narrower
send scope. If the review rejects send, the product can drop this scope and remain draft-only (see below).

Data handling: nothing is stored beyond an audit entry with recipients, subject, attachment names and Gmail ids.

## https://www.googleapis.com/auth/calendar.events (optional)

Requested only when the owner grants Calendar for an account on the connect page ("Also grant Calendar" or "Reconnect
(grant Calendar)"); accounts without it never ask. It lets the assistant list events, read free/busy across the user's
own accounts to find a slot, create and update events (optionally with a Google Meet link) and accept or decline
invitations. Google lists it as a sensitive scope (confirm against the current scope table): verification without a
security assessment.

Why narrower is insufficient: `calendar.events.readonly` and `calendar.freebusy` cannot create events or respond to
invitations. Why not broader: `calendar` would also allow creating, sharing and deleting whole calendars, which the
product does not need. The scope technically permits `events.delete`; the server has no tool that calls it, and
invitations are sent only when the request asks for it (`sendUpdates` defaults to none), subject to the recipient
allow-list.

Data handling: event data passes through to the user's assistant; the audit log keeps event id, calendar id, summary,
start time and attendee count, never descriptions.

## https://www.googleapis.com/auth/contacts.readonly and https://www.googleapis.com/auth/contacts.other.readonly (optional)

Requested only when the owner grants Contacts for an account on the connect page ("Also grant Contacts" or "Reconnect
(grant Contacts)"); accounts without it never ask. They let the assistant search the user's saved contacts and "Other
contacts" (people the account has e-mailed) by name, e-mail or company, so it can suggest the right address when the
user asks it to write to someone; the assistant must show the resolved addresses to the user before anything is sent.
Google lists both as sensitive scopes (confirm against the current scope table): verification without a security
assessment.

Why narrower is insufficient: there is no narrower read scope for contacts; "Other contacts" is only reachable with
`contacts.other.readonly`, and it holds most of the people a user writes to. Why not broader: `contacts` would allow
creating, changing and deleting contacts, which the product does not do; no tool writes contacts.

Data handling: results pass through to the user's assistant (merged across the user's own accounts and capped in
size); nothing is stored and, as nothing is changed, nothing is written to the audit log.

## https://www.googleapis.com/auth/gmail.settings.basic (optional)

Requested only when the owner grants Mail settings for an account on the connect page ("Also grant Mail settings" or
"Reconnect (grant Mail settings)"); accounts without it never ask. It lets the assistant list, create and remove Gmail
filters that label, archive, mark read, star or move incoming mail to Trash, and read and set the vacation responder
(out-of-office reply), when the user asks for it. Google lists it as a restricted scope (confirm against the current
scope table), like `gmail.modify`.

Why narrower is insufficient: no other scope reaches filters or the vacation responder. Why not broader:
`gmail.settings.sharing` would allow forwarding addresses, forwarding filters, delegates and send-as changes; it is not
requested, so no filter can forward mail. Removing a filter changes no message.

Data handling: filter criteria and settings pass through to the user's assistant; the audit log keeps the filter id,
its criteria and label ids, and for the vacation responder whether it is on, its dates, audience and subject, never the
reply text.

## Scopes not requested

`https://mail.google.com/` (would allow permanent deletion), `gmail.settings.sharing` (forwarding), Drive
`drive.readonly` as a substitute for `drive`, the full `calendar` scope, the read-write `contacts` scope, and any other
product scope.

## Design fallback if review pushes back

- Offer the hosted app with `gmail.compose` and `gmail.modify` only (draft-only; no `gmail.send`), keeping send for
  self-hosters.
- Offer separate "read-only" consent that requests `drive.readonly` and `gmail.readonly` only, with writes available
  only on self-hosted deployments (unsure whether the product is still compelling in that mode).
