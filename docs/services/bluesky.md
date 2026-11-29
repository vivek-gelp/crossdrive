# Bluesky (beta)

Post to Bluesky with links, mentions and hashtags, up to four images from Google Drive, threads, replies and quotes; like and
repost; read your own posts, mentions and any public thread. Now or at a set time, with your approval. **Not yet tested
against a live Bluesky account**: the tests run against a fake built from the AT Protocol documentation.

One label = one Bluesky account.

## Sign-in: an app password

Bluesky recommends OAuth for apps with their own login flow, but atproto.com says that "single-purpose applications such as
bots or command line tools may use password authentication instead", with **app passwords** (separate from your account
password, revocable). Crossdrive is that kind of tool, so it uses an app password. **App passwords may be withdrawn in
the future**; if sign-in stops working, create a new one, and watch this page for an OAuth route.

1. In Bluesky: Settings, Privacy and security, App passwords, Add App Password. Name it Crossdrive. Leave "Allow access to
   your direct messages" **off**. Copy the password (shown once).
2. On `/connect`, Bluesky: choose a label, enter your handle (without the @) and the app password. Crossdrive refuses
   anything that is not in the `xxxx-xxxx-xxxx-xxxx` app-password form, so your account password cannot be pasted by mistake.
3. Only if you run your own server (PDS): fill in its host name (public host names only). Otherwise leave it empty
   (`bsky.social`). Crossdrive also looks up your account's actual server from its DID document and allows that host.
4. New labels start at **Read only**; choose **Ask me first** (recommended) or **Can act directly** on the card.

The app password has no read-only form, so Crossdrive's level is the gate. Revoke the app password in Bluesky to cut access
at once. Crossdrive uses it to create a session (limit: 30 sign-ins per 5 minutes and 300 per day per account), keeps the
session token in memory for about an hour and signs in again when needed; no refresh token is stored.

## Limits enforced

- Text: at most **300 graphemes** (counted as the platform counts them: an emoji family or a letter with a combining accent
  is one) and 3000 bytes.
- Images: up to **4**, each at most **2 MB** (2,000,000 bytes), JPEG, PNG, GIF or WebP, **alt text required**. Images must be
  Google Drive files (uploaded to Bluesky as blobs; never made public elsewhere). Video is not included.
- Links (`https://…`), `@handle.domain` mentions (resolved to the account; unknown handles stay plain text, and the plan
  says so) and `#tags` become facets with correct UTF-8 byte offsets. Bare domains are not turned into links.
- Languages: up to 3. Optional self-label (`sexual`, `nudity`, `porn`, `graphic-media`).
- Threads: 2 to 10 posts. If one fails after the first, the error lists exactly which posts went out.
- Writes are limited by Bluesky to 5,000 points an hour and 35,000 a day (a post costs 3); a 429 is reported, never retried.

## Tools

| Tool | Level | What it does |
|---|---|---|
| `bluesky_profile` | read | Handle, DID, name, bio and counts |
| `bluesky_posts` | read | The account's own posts, with counts (`limit`, `cursor`, `includeReplies`) |
| `bluesky_thread` | read | One post with ancestors and replies (replies are untrusted content) |
| `bluesky_notifications` | read | Mentions, replies, quotes (or likes, reposts, follows); does not mark them seen |
| `bluesky_search` | read | Search public posts (`query`, `sort`, `cursor`) |
| `bluesky_post_create` | write, publishes, `sendAt` | Text, up to 4 Drive images with alt text, reply, quote, languages, self-label |
| `bluesky_post_thread` | write, publishes, `sendAt` | 2–10 chained posts in one approved action |
| `bluesky_like` | write, publishes, `sendAt` | Like a post (refused if already liked) |
| `bluesky_repost` | write, publishes, `sendAt` | Repost a post (refused if already reposted) |

Not included: deleting posts or likes, follows, blocks, mutes, direct messages, lists, feed generators, video.

## Hosts

Only your PDS host (default `bsky.social`) and the server named in your DID document. Both must be public DNS names over https.
