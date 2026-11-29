# Telegram personal accounts (beta, opt-in)

Connect your **own** Telegram account, or several of your accounts, each under its own label (`tg-personal`,
`tg-work`). The AI client can then read your chat list, the messages of your private chats and groups, search them and
find contacts; and, on labels you allow, answer people you **already** talk to and mark chats read. Bots cannot do
this (a bot only sees chats it is in), which is why this is a separate service from [Telegram bots](telegram.md).

Crossdrive signs in as you through Telegram's MTProto API with **your own** `api_id` and `api_hash`, the way any
third-party Telegram app does. It is **off by default**.

> **Warning.** This acts as your personal account: everything it sends comes from you. Telegram may limit or ban
> accounts that send automated or unsolicited messages, and watches accounts that sign in through unofficial clients.
> Keep the account at **Ask me first**. The stored session gives full access to the account (like being signed in on
> another phone); you can end it at any time in Telegram under **Settings → Devices**.

Not yet tested against a live account; the tests run against a test double of the MTProto connection.

## Turn it on

The card on `/connect` shows **Needs setup** until the server has `CROSSDRIVE_TELEGRAM_USER=1` (legacy
`VAULT_TELEGRAM_USER=1`). Set it in your hosting settings (Vercel: Project → Settings → Environment Variables) and
redeploy. Remove it to stop offering new sign-ins; connected labels keep working until you disconnect them.

## Get your api_id and api_hash (once per phone number)

1. Open [my.telegram.org](https://my.telegram.org) and sign in with the phone number of the account. Telegram sends
   the code to your Telegram app.
2. Choose **API development tools**.
3. Fill in the form: **App title** without the word "Telegram" (Telegram's terms allow it only as "Unofficial
   Telegram …"), e.g. `Crossdrive personal`; any **Short name**; **Platform** Other; URL and description can stay
   empty. Create the application.
4. Copy **App api_id** (a number) and **App api_hash** (32 characters). Treat the hash like a password. Each phone
   number can have one api_id; Telegram sends developer notices to that number.

## Connect the account

1. On `/connect`, open **Telegram (personal account)**, choose a label and press **Connect**.
2. Enter **api_id**, **api_hash** and the account's **phone number** in international format (`+44 7700 900123`).
   Telegram sends a login code, normally to your Telegram app (not SMS).
3. Enter the code. If the account has **two-step verification**, enter that password too (on the same page or the
   next). It is passed to Telegram once and never stored or logged.
4. The card shows the account's `@username`. The label starts **read only**. Choose **Ask me first** to let the AI
   prepare replies that you approve on `/outbox`.

The half-finished sign-in (api_id, api_hash, phone number, Telegram's code hash and a partial session) waits encrypted
with the accounts key for at most 10 minutes per step and 15 minutes in all, bound to your admin session. After sign-in Crossdrive keeps the session
string and the api_hash as encrypted secrets, and the api_id and your user id as configuration; the phone number is
not kept. Errors say what to do: wrong code (enter it again), expired code (start again), two-step password needed or
wrong, and Telegram flood waits ("wait N seconds").

**Disconnect** on the card logs the session out on Telegram's side (`auth.logOut`) and deletes it. You can also end it
in Telegram (**Settings → Devices**, the "Crossdrive" session); the label then reports that the sign-in ended.

## Levels

| Level | What it allows |
|---|---|
| Read only (new labels) | Reads the chat list, messages of private chats and groups, search, contacts. Never downloads media, never marks anything read. |
| Ask me first (recommended) | The AI prepares messages and replies to people you already have a chat with; nothing is sent until you approve it on `/outbox`. |
| Can act directly | Sends as you without asking (still with the limits below). Not recommended. |

## Tools

| Tool | Level | What it does |
|---|---|---|
| `telegramuser_me` | read | The account: user id, name, username (no phone number) |
| `telegramuser_dialogs` | read | Recent chats (users, bots, groups, channels) with unread and mention counts and the last message; archived left out by default; paged by offset (up to 500) |
| `telegramuser_chat` | read | One chat: type, title, member count, whether it is a saved contact and an existing chat |
| `telegramuser_messages` | read | Messages of one private chat or group, newest first; text or caption and the media kind only; paged by `offsetId` or `before` |
| `telegramuser_search` | read | Search in one chat or across your chats |
| `telegramuser_contacts_search` | read | Find saved contacts and public usernames by name or username (no phone numbers) |
| `telegramuser_message_send` | write, publishes | Send a text message to one existing chat or saved contact |
| `telegramuser_message_reply` | write, publishes | Reply to one message in such a chat |
| `telegramuser_chat_mark_read` | write | Mark a chat read (reversible in the app: Mark as unread) |

## Built so it cannot be used for bulk or unsolicited messages

- **Only existing chats and saved contacts.** Before anything is queued or sent, Crossdrive checks that the chat is
  among the account's chats (archived included) or is a saved contact, and checks it again on the connection that
  sends. There is no tool to message a phone number, to resolve a username and write to a stranger, to add contacts or
  to join groups. Finding a public username with `telegramuser_contacts_search` does not make it messageable.
- **One chat per call.** The recipient is a single numeric chat id; lists are impossible by construction.
- **A hard send limit per label**, whatever the level: at most **20 messages per hour** and **one per 3 seconds**,
  counted on the server (in the store) before the check, at queueing and again right before sending.
- **No automatic retries of sends.** When Telegram answers `FLOOD_WAIT_N`, the tool reports "wait N seconds"; nothing
  is retried. `PEER_FLOOD` (Telegram has limited the account) stops with advice.
- **Ask me first** is the suggested level; every send then waits for your approval on `/outbox`.

## Not included

Deleting or editing messages; forwarding; joining, leaving or creating groups and channels; adding or importing
contacts; calls; secret chats; account settings, privacy, sessions or two-step settings; bulk or broadcast sends;
member lists; media upload or download; anything with other people's phone numbers; reading or posting to
**broadcast channels** (they appear in the chat list with their unread count only, because Telegram's terms require
clients that display channel content to show sponsored messages).

## Telegram's terms, and how this service follows them

From the [Telegram API Terms of Service](https://core.telegram.org/api/terms) and
[Obtaining api_id](https://core.telegram.org/api/obtaining_api_id) (checked 2026-11-29):

- **Your own api_id (2.1).** Crossdrive ships none; you register your own. The sample api_id from open-source apps is
  rejected by Telegram (`API_ID_PUBLISHED_FLOOD`).
- **No actions without the user's knowledge and consent (1.4).** You connect your own account yourself, every write is
  audited, and Ask me first makes you approve each message. Do not connect an account that is not yours.
- **No "ghost mode" (1.4).** Reading through Crossdrive does not mark messages read and does not change read receipts,
  online status or typing indicators; marking read is an explicit tool that behaves like the app.
- **Flood and spam (obtaining api_id).** Flooding or spamming gets the account banned "forever"; accounts signing in
  through unofficial clients are watched. Hence the existing-chat gate, the send limit and no retries. If an account is
  banned after legitimate use, Telegram reviews appeals sent to recover@telegram.org.
- **No AI training (1.5).** Telegram forbids using, accessing or aggregating data from Telegram to train or fine-tune AI
  or machine-learning models. Crossdrive trains nothing and keeps no message text (the audit log has chat ids, titles
  and message ids only). Check that the AI client you connect does not train on your conversations (business or API
  terms usually exclude it); if it does, do not connect this service.
- **Transparency and naming (2.2–2.4).** The card says it uses the Telegram API; the app title you register must not
  contain "Telegram" unless preceded by "Unofficial"; no Telegram logo is used.
- **Sponsored messages (3.3).** Clients that access channel content must show sponsored messages; this service does
  not read broadcast channel posts.
- **Privacy (1.1).** Other people's messages pass through your AI client. Treat them as you would in the app.

## How it runs (serverless)

Each tool call opens one MTProto connection (TCP, port 443) with the stored session, runs the request and closes the
connection; there is no background process, so nothing arrives in real time and no updates are processed. The library
is [mtcute](https://github.com/mtcute/mtcute) (MIT). A call usually takes about a second or two longer than an HTTP
service (unmeasured on Vercel). Telegram may notify you of a new sign-in from a data-centre location; that is the
server.
