# Mastodon (beta)

Post to Mastodon (and API-compatible servers) with content warnings, polls and images from Google Drive; edit your own
statuses, favourite and boost; read your statuses, mentions, threads and home timeline. Now or at a set time, with your
approval. **Not yet tested against a live server**: the tests run against a fake built from docs.joinmastodon.org.

One label = one account on one instance. The instance's host name is the **only** host the label may reach.

## Setup

1. On your own server: Preferences, Development, New application. Name it Crossdrive; untick all scopes and tick `read`,
   `write:statuses`, `write:media` and `write:favourites`. (`write:favourites` is needed by `mastodon_favourite`; leave it
   off if you never want favourites.)
2. Submit, open the application and copy **Your access token**. Mastodon tokens **do not expire**; they stop only when you
   delete the application or revoke them.
3. On `/connect`, Mastodon: choose a label, enter the server's host name (`mastodon.social`, no https://, no port; public
   host names only) and the token. Crossdrive checks the token (`verify_credentials`) and reads the instance's limits.
4. New labels start at **Read only**; choose **Ask me first** (recommended) or **Can act directly** on the card.

## Limits enforced (from the instance itself, `GET /api/v2/instance`)

- Characters per status (usually 500): links count a fixed number (usually 23), `@user@domain` counts as `@user`, the content
  warning counts too, characters are code points. Images per status (usually 4), image size and description length. Poll
  options, option length and duration. Limits are read at connect time and, if missing, live.
- Images must be Google Drive files with a description (alt text); they are uploaded through `POST /api/v2/media`. When the
  server answers 202 (still processing) Crossdrive polls `GET /api/v1/media/:id` for at most 30 seconds and, if it is not
  ready, posts nothing and says so.
- Visibility `direct` (a private mention) is refused unless `allowDirect: true`.
- Posting sends an `Idempotency-Key` (a hash of the label and the content), which Mastodon keeps for one hour, so a retried
  approval cannot post twice.

## Scheduling: the kit's `sendAt`, not Mastodon's `scheduled_at`

Mastodon can hold a scheduled status itself (at least 5 minutes ahead), but only its time can be changed afterwards and
cancelling needs an HTTP DELETE, which Crossdrive never uses. The kit's own `sendAt` queue shows the post on `/outbox`,
lets you approve and cancel it, and gives the same behaviour on every platform, so it is used.

## Tools

| Tool | Level | What it does |
|---|---|---|
| `mastodon_account` | read | The account's handle, name, bio and counts |
| `mastodon_instance` | read | The instance's limits and version |
| `mastodon_statuses` | read | The account's own statuses (`limit`, `maxId`, replies and boosts optional) |
| `mastodon_status` | read | One status with its ancestors and replies (untrusted content) |
| `mastodon_notifications` | read | Mentions (or other types), `maxId` paging; does not clear them |
| `mastodon_home` | read | The home timeline, at most 40 per call |
| `mastodon_status_create` | write, publishes, `sendAt` | Text, visibility, content warning, language, reply, Drive images, poll |
| `mastodon_status_edit` | write, publishes, `sendAt` | Replace the text of an own status (images kept; polls refused) |
| `mastodon_favourite` | write, publishes, `sendAt` | Favourite a status |
| `mastodon_boost` | write, publishes, `sendAt` | Boost a status (public, unlisted or followers-only) |

Not included: deleting statuses or scheduled statuses, un-favouriting, un-boosting, follows, blocks, mutes, direct messages
beyond the guarded `direct` visibility, admin APIs.
