# Telegram bots (beta)

Connect one or more Telegram bots, each under its own label (`news`, `support-bot`), with the token
[@BotFather](https://t.me/BotFather) gives you. The AI client can then see the bot's identity, the channels and groups
it is in with its rights there, their administrators, and the messages Telegram delivered to the bot recently; and, on
labels you allow, send messages, photos and documents, edit the text of the bot's messages and pin messages.

This is the **bot** API: the bot is its own account, separate from your personal Telegram account. Reading or sending
as yourself (MTProto user access) is not part of this service.

**Deliberately not possible:** deleting messages, banning, kicking or restricting members, changing chat titles,
photos, permissions or invite links, payments and Stars, inline mode, setting or removing webhooks, changing the bot's
settings or commands, uploading files from Crossdrive (media goes by URL only, see below).

Not yet tested against a live bot; the tests run against a fake of the Bot API.

## Recommended level: Ask me first

Every write tool of this service publishes something other people see, so the card on `/connect` suggests
**Ask me first** (level `approve`): the AI prepares the message, Crossdrive checks it (the chat exists, the bot is
allowed to post there) and puts it in the **Outbox**. Nothing reaches Telegram until you press **Approve and send** on
`/outbox`. **Can act directly** (level `write`) sends without asking you.

## Create the bot and connect it

1. In Telegram, open **@BotFather** and send `/newbot` (or `/mybots` to pick an existing bot). Choose a display name
   and a username that ends in `bot`.
2. BotFather replies with the token (`123456789:AA…`). Paste it into the **Telegram bots** card on `/connect` with a
   label. Crossdrive checks it with `getMe` and stores it encrypted; the card shows the bot's `@username`. The label
   starts **read only**.
3. **For a channel:** open the channel, **Administrators**, **Add administrator**, pick the bot and leave **Post
   messages** on. To let it edit or pin posts, also allow **Edit messages of others**. Turn everything else off.
4. **For a group:** add the bot as a member. To pin messages, make it an administrator with **Pin messages** only.
5. Optional, in @BotFather: `/setjoingroups` → Disable, so strangers cannot add your bot to their groups;
   `/setprivacy` decides whether the bot receives every group message (Disable) or only commands, replies and
   mentions (Enable, the default).

To rotate the token use `/revoke` in @BotFather, then **Replace token…** on the card. Disconnecting deletes the stored
token; Telegram has no API to revoke it, so revoke it in @BotFather too if the bot should stop working.

## What a bot can and cannot see

- **No history.** A bot cannot read earlier messages of a chat. It receives only updates: new messages and channel
  posts from after it joined.
- **Privacy mode.** With privacy mode on (the default) a bot in a group receives only commands (`/status`), replies to
  its own messages and mentions of it. In channels where it is an administrator it receives every post.
- **24 hours.** Telegram keeps undelivered updates for at most 24 hours, and at most the oldest 100 are returned.
- **Read without confirming.** `telegram_updates` calls `getUpdates` without an `offset`, so it never confirms
  (removes) an update: another program that runs the same bot still receives everything. The flip side is that while
  more than 100 updates are pending, newer ones are not visible until that program confirms older ones.
- **Webhooks.** If the bot delivers its updates to a webhook (another program set one), Telegram does not allow
  `getUpdates`; `telegram_updates` then refuses with a clear message. Crossdrive never sets or removes webhooks.
- **People.** A bot can message a person only after that person has started a chat with it.

## Media by URL

`telegram_photo_send` and `telegram_document_send` take an `https` URL. Telegram downloads the file itself (photos up
to 5 MB; documents up to 20 MB, and by URL Telegram currently accepts only PDF and ZIP files). Crossdrive never fetches
the URL, and `/outbox` shows it as text, never as an embedded image. Use only URLs the user gave.

## Formatting

`format: "plain"` (default) sends the text exactly as written. `format: "basic"` allows `**bold**`, `_italic_`,
`` `code` `` and `[text](https://link)`; Crossdrive escapes everything else and sends it in Telegram's HTML mode, so
text cannot carry tags of its own.

## Tools

All tools take `account` (the label). Chats are addressed by numeric id (channels and supergroups start with `-100`;
a person's chat id is their user id) or `@channelusername`. Write tools take `dryRun=true` to preview.

| Tool | Level | What it does |
|---|---|---|
| `telegram_me` | read | The bot's id, username, privacy mode, and whether updates go to a webhook or wait for `getUpdates` |
| `telegram_chat` | read | A channel, group or private chat: title, type, description, member count, linked group, the bot's status and rights |
| `telegram_updates` | read | Messages and channel posts delivered to the bot and not yet confirmed (oldest first; filter by `chat`, `afterUpdateId`) |
| `telegram_chat_admins` | read | Administrators of a channel or group, with titles and rights |
| `telegram_message_send` | approve / write | Send a text message (`replyTo`, `silent`, `linkPreview`, `format`) |
| `telegram_photo_send` | approve / write | Send a photo by https URL with an optional caption |
| `telegram_document_send` | approve / write | Send a document (PDF or ZIP) by https URL with an optional caption |
| `telegram_message_edit` | approve / write | Replace the text of a message the bot sent (in channels with Edit messages of others: any post) |
| `telegram_message_pin` | approve / write | Pin a message (silent by default) |

Every write checks first that the chat exists and that the bot may act there (channels: an administrator with Post
messages, or Edit messages of others to edit and pin; groups: a member that may send, an administrator with Pin
messages to pin). The Bot API cannot read a message by id, so an edit can only be checked for the chat and the bot's
rights; Telegram refuses messages the bot may not edit.

The audit log records the chat (title, type, id) and the message id, never the text, caption or URL.

## Errors

| Telegram says | Crossdrive says |
|---|---|
| 401 Unauthorized | The token was rejected (revoked or regenerated in @BotFather); replace it on `/connect` |
| 403 Forbidden | The bot is not a member of the chat, was blocked by the person, or lacks the administrator right |
| 400 chat not found | The chat id or @username is wrong, or the bot cannot see that chat |
| 429 with `retry_after` | Waits and retries once when the wait is 20 seconds or less; otherwise says how long to wait |
| 409 Conflict | A webhook is set, or another program is polling the bot's updates |

## Security notes

- The Bot API takes the token in the URL path (`https://api.telegram.org/bot<token>/getMe`). The service declares it
  as the kit's `pathSecret`: the kit inserts it, and every error message shows the path as `/bot[redacted]/getMe`. The
  token never appears in results, audit entries or the outbox.
- Requests go only to `api.telegram.org` over https.
