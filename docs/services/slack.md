# Slack (beta)

Connect one or more Slack workspaces, each under its own label (`acme`, `client-b`), with a token from a small app
you create in that workspace. The AI client can then read channels, direct messages, threads, people, pinned items and
file details, search messages, and, on labels you allow to write, post messages and thread replies, schedule messages
and add reactions.

**Deliberately not possible:** editing or deleting messages, uploading or downloading files, inviting or removing
people, creating, renaming or archiving channels, reminders, admin and workspace settings, user groups, Slack Connect
management, bookmarks. `@channel`, `@here`, `@everyone` and user-group mentions are refused unless the call passes
`allowBroadcast=true`.

Not yet tested against a live Slack workspace; the tests run against a fake of the Web API.

## Which token

| Token | Acts as | Sees | Search | Schedule |
|---|---|---|---|---|
| **User OAuth Token** (`xoxp-…`) | you; messages appear under your name | every conversation you are in, and public channels | yes | yes |
| **Bot User OAuth Token** (`xoxb-…`) | the app (its own name) | only conversations the app was invited to | no (Slack does not allow it) | no (nobody could cancel a bot's scheduled message in Slack) |

Pick the user token if you want the assistant to read and search like you; pick the bot token if you want it limited
to a few channels and clearly labelled as an app. One label holds one token; connect the same workspace twice under two
labels if you want both.

## Create the token

1. Open <https://api.slack.com/apps>, **Create New App**, **From scratch**. Name it (e.g. `Crossdrive`) and pick the
   workspace. Repeat per workspace; each one gets its own app and label.
2. In the app, open **OAuth & Permissions**. Scroll to **Scopes** and add, under **User Token Scopes** (for a user
   token) or **Bot Token Scopes** (for a bot token), the scopes for the level you want:

| Level | User token scopes | Bot token scopes |
|---|---|---|
| Read only | `channels:read`, `groups:read`, `im:read`, `mpim:read`, `channels:history`, `groups:history`, `im:history`, `mpim:history`, `users:read`, `files:read`, `pins:read`, `search:read` | the same without `search:read` |
| Read and write | the above, plus `chat:write`, `reactions:write` | the above, plus `chat:write`, `reactions:write` |
| Optional | `users:read.email` (e-mail addresses, look up by e-mail) | `users:read.email` |

   Leave out the `im:`/`mpim:` scopes if the assistant should not read direct messages (then pass `types` to
   `slack_conversations`).
3. Press **Install to Workspace** at the top of the page and allow. Some workspaces need an admin to approve the app.
4. Copy the **User OAuth Token** (`xoxp-…`) or the **Bot User OAuth Token** (`xoxb-…`) from the same page and paste it
   into the Slack card on `/connect` with a label.
5. Bot token only: in Slack, invite the app to each channel it should read or post in (`/invite @Crossdrive`).

Crossdrive checks the token with `auth.test` and records the workspace name and id, the user or bot name and the token
kind (shown on the card as `alice (user token)`). The label starts **read only**; press **Read and write** on its card
to allow the write tools. If you add scopes later, Slack asks you to reinstall the app; paste the token again with
**Replace token…**. Disconnecting deletes the stored token; also remove the app in Slack (api.slack.com/apps, the app,
**Settings**, **Basic Information**, **Delete App**, or the workspace's app management) to revoke it.

The token's scopes are a second gate: a token without `chat:write` cannot post even on a label set to write.

## Tools

All tools take `account` (the label). Conversations are addressed by id (`C…` channels, `G…` private channels, `D…`
direct messages), messages by `ts`. Write tools take `dryRun=true` to preview.

| Tool | Level | What it does |
|---|---|---|
| `slack_conversations` | read | Channels, private channels, DMs and group DMs the token can see; filter by `types`, archived left out by default; paged with `cursor` |
| `slack_conversation` | read | One conversation: name, type, membership, archived, topic, purpose, member count, creator |
| `slack_history` | read | Top-level messages, newest first, with names resolved; `oldest`/`latest` (ISO 8601 or ts); paged with `cursor` |
| `slack_thread` | read | A thread: parent and replies, oldest first |
| `slack_search` | read | Message search with Slack's syntax (`in:#channel from:@name after:2026-10-01`); user token only |
| `slack_users` | read | Members (bots and deactivated left out by default), or look up by `email` or `ids` |
| `slack_permalink` | read | The permanent link to one message |
| `slack_files` | read | File metadata (name, type, size, who, when, where, permalink); contents are not downloaded |
| `slack_pins` | read | Pinned messages and files of a conversation |
| `slack_message_post` | write | Post to a channel or DM, or reply in a thread (`threadTs`); mrkdwn or plain; broadcasts need `allowBroadcast=true` |
| `slack_message_schedule` | write | Schedule a message 1 minute to 120 days ahead (user token); the person can change or cancel it in Slack before it is sent |
| `slack_reaction_add` | write | Add an emoji reaction to a message; adding one that is already there changes nothing |

Messages carry `user` (id) and `userName`; each result also has a `users` map from every id seen (authors and
`<@U…>` mentions) to a display name, so mentions in the text can be read. Long message texts are cut at 8,000
characters (`textTruncated=true`).

## Details

- Only `https://slack.com/api/` is reached. Reads are `GET` with query arguments and the token in the
  `Authorization: Bearer` header (never in a URL); writes are `POST` with a JSON body.
- Slack answers errors with HTTP 200 and `{ok:false, error}`; Crossdrive turns them into plain messages: a rejected
  token (`invalid_auth`, `token_revoked`, …) asks you to replace it on `/connect`; `missing_scope` names the scope to add
  (from Slack's `needed`); `not_in_channel` asks you to invite the app; `channel_not_found` explains that a bot sees only
  conversations it was added to.
- Rate limits are per method, per workspace, per minute (most reads are Tier 2–3, 20–50+ a minute; posting about one
  message per second per channel). HTTP 429 is retried honouring `Retry-After`; if it persists, the error says how long
  Slack asked to wait. The stricter `conversations.history` limits Slack introduced in 2025 apply to commercially
  distributed non-Marketplace apps, not to the internal app you create here.
- Names are resolved with `users.info`, cached per call, at most 50 distinct users per call; others stay as ids.
- Audit entries carry the conversation and message ts, never the text, e.g.
  `{"tool":"slack_message_post","service":"slack","target":"C0123ABCD (#general)@1730000000.000100","summary":"posted a message"}`.
- Enterprise Grid org-wide tokens (which need a `team_id` on every call) are not supported; use a workspace token.
