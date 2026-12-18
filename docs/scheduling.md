# Scheduled sending: approve now, post at a set time

Crossdrive can hold a post, message or comment until a time you choose. The AI client prepares it with `sendAt`, you
approve it on `/outbox` (on an "Ask me first" account), and it goes out at that time. No separate scheduler and no
monthly fee: Crossdrive keeps the queue, and a small timer you already run (n8n, Supabase or any server) pokes it every
5 minutes.

## How it works

1. A publishing tool (one that posts or sends something other people see) takes an optional `sendAt`: an ISO 8601
   date-time **with its offset**, for example `2026-12-01T09:30:00+05:30` or `2026-12-01T04:00:00Z`. A time without an
   offset is refused, because it is ambiguous. It must be at least 2 minutes and at most 60 days ahead.
2. Crossdrive checks the call at once (the tool's `plan()`), exactly as for a direct send: wrong channel, missing
   permission or a post that is too long are refused now, not at 9:30.
3. What happens next depends on the account's level, read fresh as always:

   | Level | With `sendAt` |
   |---|---|
   | Read only | Refused, as every write is. |
   | Ask me first | Stored as **waiting for you** on `/outbox`, with the planned time. **Approve for <time>** checks it again and moves it to **Scheduled**. Approving does not send it. |
   | Can act directly | Stored as **Scheduled** at once (you chose that the AI may act without asking). |

4. Scheduled items are listed on `/outbox` under **Scheduled**, earliest first, with the time in UTC and the offset it
   was given with. **Cancel** stops one; nothing is sent.
5. Every few minutes the timer calls the dispatcher. Each tick sends the scheduled items whose time has come, oldest
   first. Before each send it re-reads the account (a label that is gone, belongs to another service or is back at
   Read only fails the item, nothing is sent), runs `plan()` again and then sends. The audit entry names who approved
   it (the owner, or the requester on a "Can act directly" account), who asked for it, the approval id and the
   planned time. An item that was scheduled on a "Can act directly" account without your approval is only sent while
   the account is still at that level: if you lowered it to "Ask me first" since, the tick sends nothing and moves the
   item back to **waiting for you** (without its time, with a note saying why; `held` in the tick's answer, audited as
   `outbox_held`). Approve sends it then; reject drops it. Items you approved yourself for their time are sent as before.
6. Without `sendAt` everything behaves exactly as before. `dryRun=true` with `sendAt` only previews.

**Precision:** a post goes out on the first tick at or after its time. With a 5-minute timer that is up to about 5
minutes late (plus the few seconds the platform takes). If you need 9:30 sharp, schedule 9:25.

Tools that already schedule with the platform's own feature keep it and do not take `sendAt`: Facebook
`facebook_post_create` / `facebook_post_update` (`schedule`), YouTube `youtube_video_privacy_set` (`publishAt`), Slack
(`slack_message_schedule`; `slack_message_post` sends now) and Postiz (`postiz_post_schedule`, `postiz_post_reschedule`).

## Scheduled mail

Mail tools use the same timer. `mail_send` (a new message or an existing `draftId`), `mail_reply` and `mail_forward`
take `sendAt`, and `mail_merge` takes `deliver: "schedule"` with `sendAt` and an optional `spacingSeconds`. Mail is
not queued for approval: the account's mail mode is the gate.

1. At call time Crossdrive checks that the account's mail mode is `send` and that every recipient is allowed
   (`CROSSDRIVE_MAIL_ALLOWED_RECIPIENTS`), then creates a **real draft** in Gmail or Outlook. You can open, edit, send
   or discard it in your mail app like any draft.
2. It stores one small encrypted row: the draft id, the time and the recipients. Never the subject or the body.
3. At its time the dispatcher (the same `/api/cron/dispatch` tick, after the service kit's items) re-reads the account
   (mail mode still `send`; otherwise the schedule is **failed** with the reason, nothing sent), re-reads the draft
   (sent, deleted or discarded meanwhile: **gone**, nothing sent), re-checks the allow-list on the draft's current
   recipients, and sends the draft by id. The audit entry is a `mail_send` with `scheduleId` and the planned time.
4. More than the grace period late (`CROSSDRIVE_SCHEDULE_GRACE_HOURS`): **missed**; the draft stays in Drafts.

`mail_scheduled` lists scheduled mail (no subject or body), `mail_unschedule` removes a schedule (the draft stays), and
`/outbox` shows them under **Scheduled mail** with a Cancel schedule button. Finished entries (missed, failed, gone, or
**unknown** when the send request left without a clear answer: check Sent) stay for 7 days after their time. On
Outlook, replacing a draft through `mail_draft_update` gives it a new id, so its schedule becomes gone; edit scheduled
Outlook drafts in Outlook.

## States on /outbox

| State | Meaning | What you can do |
|---|---|---|
| Waiting for you | Prepared on an "Ask me first" account; for an item with a time, approval moves it to Scheduled | Approve (for its time) or Cancel |
| Scheduled | Approved, waiting for its time. Does not expire | Cancel |
| Missed its time, not sent | Its time passed while it still waited for approval, or the timer did not run within the grace period (default 6 hours, `CROSSDRIVE_SCHEDULE_GRACE_HOURS`). Nothing was sent | Send now, or Cancel |
| Failed, not sent | The send failed before anything left Crossdrive (expired sign-in, a refusal in the check). For LinkedIn an expired sign-in says "reconnect LinkedIn" | Try again: send now, or Cancel |
| May have been sent | The request reached the platform but Crossdrive got no clear answer | Check the platform first; then "Send again anyway" or Cancel |

Missed and failed items wait 7 days for your decision, then expire (audited, nothing sent). Scheduled items stay until
they are sent or cancelled. The AI client's `outbox` tool lists these items (id, account, tool, a one-line summary,
state, `scheduledFor`) without their text. **No tool can approve, cancel, send now or change a level**: only you, signed
in on `/outbox`.

## Setting it up

You need three things: the Supabase store, `CRON_SECRET`, and a timer.

1. **Store on Supabase.** Each tick reads the outbox once. On Vercel Blob that would use up the free monthly operations
   (about 8,600 ticks a month at 5 minutes), so, like visit stats, scheduled sending is only offered when the store is
   Supabase ([setup-supabase.md](setup-supabase.md)). On Blob `sendAt` is refused with that reason.
2. **`CRON_SECRET`.** In Vercel, Settings, Environment Variables, add `CRON_SECRET` with a long random value (for
   example the output of `openssl rand -base64 32`) for Production, then redeploy. Vercel also sends this value on its
   own cron calls. Without it the dispatcher answers 404 and `sendAt` is refused: Crossdrive never accepts a schedule
   that nothing will fire.
3. **A timer.** Pick one of the recipes in [`deploy/scheduler/`](../deploy/scheduler/):

### n8n (recommended if you already run it)

1. In n8n: **Credentials**, **Add credential**, **Header Auth**. Name `Authorization`, Value `Bearer <your CRON_SECRET>`.
   Save it as "Crossdrive dispatcher".
2. **Workflows**, **Import from file**: `deploy/scheduler/n8n-crossdrive-dispatch.json`.
3. Open **Call Crossdrive dispatcher**: replace `YOUR-CROSSDRIVE-HOST` with your Crossdrive address and pick the
   credential from step 1. Retry is off on purpose (the next tick is the retry).
4. Optional: replace the **Alert** stub with an e-mail or chat node; it runs when the dispatcher answers anything but
   200.
5. Activate the workflow. Within 5 minutes `/setup` shows Scheduled sending: On, with the last tick.

If you prefer an n8n environment variable to a credential, set the header in the HTTP node to
`={{ 'Bearer ' + $env.CROSSDRIVE_CRON_SECRET }}` (needs `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`). Never type the secret
into the workflow itself: exported workflows are often shared.

### Supabase pg_cron

Run the two `vault.create_secret` lines from the top of `deploy/scheduler/supabase-pg-cron.sql` once in the SQL editor
(with your address and secret), then run the file. It schedules `net.http_post` every 5 minutes with the header read
from Vault. pg_cron and pg_net are listed for all plans, but **confirm it on your project**: after ten minutes,
`select * from cron.job_run_details order by start_time desc limit 5;` should show runs, and `/setup` the last tick.

### Any server with cron

`deploy/scheduler/crontab.txt` has one line for `crontab -e`; the secret is read from a root-only file.

### The daily Vercel cron (safety net only)

`vercel.json` calls the dispatcher once a day (06:13 UTC). On the free Hobby plan Vercel runs crons at most daily, so
this alone would send posts up to a day late; anything more than the grace period late is marked missed instead. It is
there so a forgotten item is noticed, not as the timer.

## What the dispatcher answers

| Status | Meaning |
|---|---|
| 200 | Tick done: `sent`, `failed`, `missed` (ids and tools only), `skipped`, `remaining`, and `mail` (the same for scheduled mail, plus `unknown` and `gone`; schedule ids only) |
| 401 | Wrong or missing `Authorization: Bearer <CRON_SECRET>` |
| 404 | `CRON_SECRET` is not set on this deployment |
| 503 | Scheduled sending is off (the store is not Supabase) |
| 500 | The store could not be read; nothing was sent |

A tick stops taking new items after 40 seconds; the rest wait for the next tick. Two ticks that overlap (n8n and the
daily cron at the same moment) cannot send an item twice: each send first creates a single-use marker in the store, and
only the tick that created it sends.

## Timer health

Each successful tick writes one small row (the time of the tick). `/setup` shows **Scheduled sending**: Off (no
`CRON_SECRET`, or not Supabase), On (with the last tick), or **Stalled**: items are scheduled but no tick for 20 minutes
or more. `/outbox` then shows a red banner, and `/health` reports `"scheduler": "stalled"` (also `off` or `ok`).

## Store cost

| What | Reads | Writes |
|---|---|---|
| Scheduling a post | 1 | 2 (+1 audit entry on Can act directly) |
| Approving it for its time | 2 + what the check reads | 4 |
| A tick with nothing due | 0 | 2 (one listing, the heartbeat) |
| A tick, per item sent | 3 + what the tool reads | 2 + a free removal |
| Scheduling a mail | 1 listing | 2 (+ the draft and audit entries) |
| A tick, per scheduled mail sent | 2 | 2 + a free removal |
| A tick with no mail due | 0 | 0 (two listings) |

On Supabase these are ordinary database requests within the free plan.

## Media from Google Drive

Platforms that fetch media by URL (Instagram, WhatsApp, Telegram, Facebook photos) can also take a file from a
connected Google Drive: `{ "account": "<google label>", "fileId": "..." }`. Crossdrive copies it into a public bucket
of your Supabase project only when the item is actually sent (never at preview, queue or approval time), under a
random name, and removes it after 24 hours. See [security.md](security.md#media-staging). LinkedIn uploads Drive files
straight to LinkedIn instead.
