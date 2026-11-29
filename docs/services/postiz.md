# Postiz (beta)

[Postiz](https://github.com/gitroomhq/postiz-app) is an open-source social media scheduler (AGPL-3.0) that you run
yourself. With this service Crossdrive goes **in front of** your Postiz: the AI client prepares posts through
Crossdrive, you approve them on `/outbox`, and only then does Crossdrive hand them to Postiz, which does the timing,
the media and the publishing to LinkedIn, Facebook, Instagram, Threads, YouTube, TikTok, Pinterest, Bluesky,
Mastodon, Telegram, Discord, X and more, through **your own** developer apps.

Crossdrive only calls Postiz's public HTTP API ([API overview](https://docs.postiz.com/public-api/introduction),
[OpenAPI](https://docs.postiz.com/public-api/openapi.json)) on the one host you enter; it contains no Postiz code.

**Deliberately not possible:** publishing immediately (posts are always created as drafts or scheduled at least 5
minutes ahead); deleting posts, channels or media; connecting or disconnecting channels; Postiz's AI generation,
video and clipping endpoints; provider tools (`integration-trigger`); changing post settings or attachments after
creation; organisation, team and API-key management.

Not yet tested against a live Postiz; the tests run against a fake of its API. The deploy kit has never been run.

## Run Postiz

Use the deploy kit in this repository: [`deploy/postiz/`](../../deploy/postiz/README.md). It runs Postiz with one
PostgreSQL, Redis and Temporal (no Elasticsearch by default), works behind an existing Caddy, refuses to install on a
server that is too small, and has backup and upgrade scripts. Read its "Will it fit?" section first: Postiz's
documented floor is 2 vCPU and 2 GB RAM.

## Recommended level: Ask me first

Scheduling publishes to other people, so the card on `/connect` suggests **Ask me first** (level `approve`): the AI
prepares the post, Crossdrive checks it (channels in this organisation, platform settings, length, media, time) and
puts it in the Outbox. Nothing reaches Postiz until you press **Approve and send**. **Can act directly** (level
`write`) creates the post in Postiz at once; Postiz still publishes only at the scheduled time.

An approval can come up to 7 days later. At approval Crossdrive runs every check again; a post whose time has passed
(or is under 5 minutes away) is **refused**: reject it and ask the assistant to plan it again. `when="next_slot"` is
worked out again at approval, from Postiz's free slots at that moment.

## Connect

1. In Postiz, open the organisation and go to **Settings, Developers**; copy the API key
   ([developer settings](https://docs.postiz.com/general/settings/developers)).
2. On `/connect`, **Postiz**, **Connect…**: a label, the Postiz address (`social.example.com` or
   `https://social.example.com`) and the key.
3. Crossdrive checks the key with `GET /me` (or `GET /is-connected` on older Postiz versions) and names the label after
   the organisation. The label starts **Read only**.

Rules for the address: https only, a dotted public host name; IP addresses, `localhost` and internal names
(`.local`, `.internal`, `.lan`, `.home.arpa`, ...) are refused. That host is the label's only allowed API host:
Crossdrive never sends the key anywhere else. The key goes in the `Authorization` header as Postiz expects (no
"Bearer").

**One label per Postiz organisation**: a key belongs to one organisation. Use one organisation per company where your
Postiz allows it; otherwise one organisation with a Postiz **customer** per company, and filter by `customer`. Give each
label its company on `/connect` so the assistant sees which labels belong to which company.

Permissions: Postiz keys have no scopes. Crossdrive's level decides what the AI may do. Rotate the key in Postiz if it
leaks, then use **Replace token…** on the card.

## Tools

| Tool | Level | Publishes | What it does |
|---|---|---|---|
| `postiz_channels` | read | | Channels (integrations): id, platform, name, handle, customer, disabled or must-reconnect |
| `postiz_customers` | read | | Customers (companies) of the organisation |
| `postiz_posts` | read | | Posts in a date range (default 7 days back to 30 ahead, at most 120 days), by state (QUEUE, PUBLISHED, ERROR, DRAFT), customer or channel; error text of failed posts, public URL of published ones |
| `postiz_post` | read | | One post in full, with its settings (searched 90 days back to 400 ahead unless from/to are given) |
| `postiz_channel_rules` | read | | A channel's posting rules, maximum length and settings schema |
| `postiz_next_slot` | read | | The channel's next free posting time |
| `postiz_media` | read | | The media library, 18 per page |
| `postiz_channel_analytics` | read | | Channel metrics over 7, 30 or 90 days (Postiz limits API calls per hour; call sparingly) |
| `postiz_post_analytics` | read | | Metrics of one published post |
| `postiz_post_schedule` | write | yes | One post to one or more channels (per-channel text and thread, shared media ids, per-platform settings), at a time at least 5 minutes ahead or `next_slot`; always `type: "schedule"` |
| `postiz_post_draft` | write | | The same as a Postiz draft (`type: "draft"`), never published by itself |
| `postiz_post_reschedule` | write | yes | Schedule a draft at the date it has in Postiz (refused when that date has passed or is under 5 minutes away) |
| `postiz_post_unschedule` | write | | Move a scheduled post back to a draft (reversible) |
| `postiz_media_import` | write | | Postiz downloads a file from an https URL the user gave into the library (Crossdrive never fetches it); waits up to about 15 seconds when `adjust=true` |

Every write tool takes `dryRun=true`. Every channel id is checked against the organisation's channel list in the
check step (a channel of another organisation, a disabled one or one that must be reconnected is refused).

## Text and formatting

Postiz stores post text as HTML with a few tags (`<p>`, `<h1>`–`<h3>`, `<strong>`, `<u>`, `<ul>`/`<li>`). Write plain
text: each line becomes a paragraph, `**bold**` and `__underline__` become bold and underlined, lines starting with
`#`, `##` or `###` become headings and lines starting with `- ` become a list. **Everything else is escaped**: any
markup in the text is sent as literal characters, never as HTML.

## How "publish now" is made impossible

- No tool has a `type` argument, and the kit refuses unknown arguments.
- The only function that creates a post (`createPosts` in `src/lib/services/postiz/api.ts`) refuses any type but
  `schedule` and `draft`, and a scheduled time in the past.
- The publish time must be at least 5 minutes ahead in the check step, at queueing, at approval and right before the
  request.
- Postiz keeps a draft's stored date when it is scheduled, so `postiz_post_reschedule` refuses a draft whose date has
  passed (it would publish at once).

## Limits and errors

- **Create-post limit:** Postiz allows `API_LIMIT` create-post requests an hour for the whole instance (90 by default;
  the official docker-compose sets 30). One cross-post is one request. A 429 says how long to wait; nothing was
  created.
- **401:** the key was rotated or is wrong: replace it on `/connect`.
- **403 / 404:** the item belongs to another organisation or does not exist.
- **400:** Postiz's validation message is passed on verbatim (it names what the platform needs).
- Audit entries carry post ids, channel names and platforms and the time: never the text.

## Endpoints used

`GET /me`, `GET /is-connected`, `GET /integrations?group=`, `GET /groups`, `GET /integration-settings/{id}`,
`GET /find-slot/{id}`, `GET /posts?startDate=&endDate=&customer=`, `POST /posts` (type `schedule` or `draft` only),
`PUT /posts/{id}/status`, `GET /media?page=&search=`, `GET /media/{id}/status`, `POST /upload-from-url`,
`GET /analytics/{integration}?date=`, `GET /analytics/post/{postId}?date=`, all under `https://<host>/api/public/v1`.

## What this costs to run

Zero licence cost and, on a server you already pay for, zero extra money (X's API is the exception: it is paid). But
it is one more system to patch and back up, and a single point of failure: while your server is down, scheduled posts
do not go out. See the kit's [README](../../deploy/postiz/README.md#what-this-costs-to-run).
