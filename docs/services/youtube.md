# YouTube (beta)

Connect each YouTube channel under its own label (`acme-solar`, `northwind-tv`). The AI client can then show how the
videos perform, read and answer comments, hold spam for review, tidy titles, descriptions, tags and playlists, and
publish or schedule videos. Every write except moderation and moving a playlist item is seen by other people, so
**Ask me first** is the suggested level: the AI prepares the change and nothing reaches YouTube until you approve it on
`/outbox`.

Not yet tested against a live channel; the tests run against a fake of the YouTube Data and Analytics APIs.

## Set up Google (once)

YouTube is connected through Google's sign-in screen. Use the **same Google Cloud project and OAuth client** that
Crossdrive already uses for Drive and Gmail (`GOOGLE_CLIENT_ID`); you only add an API, a redirect URI, scopes and two
variables.

1. Open <https://console.cloud.google.com/>, pick the project that holds Crossdrive's OAuth client.
2. **APIs & Services → Library**: enable **YouTube Data API v3** and **YouTube Analytics API**.
3. **APIs & Services → Credentials**: open the existing OAuth client (type Web application). Under **Authorized redirect
   URIs** add `https://<your Crossdrive address>/connect/service/youtube/callback` (exactly; for example
   `https://crossdrive.example.com/connect/service/youtube/callback`) and press **Save**.
4. **Google Auth Platform → Data access** (older consoles: OAuth consent screen, Scopes): add
   `.../auth/youtube.readonly`, `.../auth/youtube.force-ssl` and `.../auth/yt-analytics.readonly`.
5. **Google Auth Platform → Audience**: if the publishing status is **Testing**, press **Publish app** (Production).
   In Testing, Google gives refresh tokens that **expire after 7 days**, so every channel would stop working a week
   after you connect it.
6. In Vercel (Project → Settings → Environment Variables) set `CROSSDRIVE_YOUTUBE_CLIENT_ID` and
   `CROSSDRIVE_YOUTUBE_CLIENT_SECRET` to the **same values** as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and
   redeploy. (The service kit reads its own `CROSSDRIVE_<NAME>` variables and cannot read the unprefixed Google ones,
   hence the copy. You may also create a separate OAuth client for YouTube and use its values instead.) Until both are
   set, the YouTube card on `/connect` shows **Needs setup**.

**The warning screen.** The YouTube scopes are *sensitive* scopes. Your own app is not verified by Google, so Google
shows "Google hasn't verified this app" before the consent screen: choose **Advanced**, then **Go to … (unsafe)**. This
is expected for a self-hosted app used by its owner. An unverified app is limited to 100 users, which a founder's own
Google accounts never reach. You do not need Google's verification, and asking for it is not required for this use.

**Quota.** Every Google Cloud project gets 10,000 YouTube Data API units a day (reset at midnight Pacific time), shared
by all channels you connect. Reads cost 1 unit per page (`youtube_captions` 51), writes 50 units plus 1 to 4 for
the ownership checks, so a day allows a few thousand reads or about 150 writes. Crossdrive never uses `search.list`.
Analytics calls do not use Data API units. More quota needs Google's YouTube API compliance audit.

## Connect a channel

1. On `/connect`, YouTube card, **Connect…**, pick a label (one per channel).
2. Sign in with the Google account that owns or manages the channel. When Google asks **which account or channel** to
   use, pick the channel itself: for a company channel that is usually a **brand account**, not your personal name.
3. Leave every box ticked on the consent screen and press **Continue**.
4. Crossdrive asks YouTube for the channel of this grant (`channels.list mine=true`) and binds the label to it. If the
   account has no channel, or the grant reaches more than one, nothing is connected, the grant is revoked, and the
   error says what to pick next time. Every tool then refuses videos, comments and playlists of any other channel, and
   status fails if the grant later acts for a different channel.
5. The label starts **Read only**. Raise it to **Ask me first** (suggested) or **Can act directly** on its card.
   Repeat for each channel.

Disconnecting revokes the Google grant (`oauth2.googleapis.com/revoke`). If several channels share one Google
account, check the other labels' status afterwards; Google may revoke the account's grant for all of them, and you
reconnect any that stop answering.

### Permissions per level

The grant is the same at every level (Google scopes are fixed at consent); Crossdrive's level decides what the AI may do.

| Level | Scopes used | What the AI can do |
|---|---|---|
| Read only | `youtube.readonly`, `yt-analytics.readonly`, plus `youtube.force-ssl` for reading comments and caption lists | Every read tool |
| Ask me first | the same | Prepare every write tool; each call waits on `/outbox` for your approval (up to 7 days) |
| Can act directly | the same; `youtube.force-ssl` for the writes | Every write tool, directly |

`youtube.force-ssl` is Google's scope for comments, captions and video edits; Google words it as "See, edit, and
permanently delete your YouTube videos, ratings, comments and captions". Crossdrive has no tool that deletes anything.

## Tools

All tools take `account` (the label). Comment text, titles and descriptions are untrusted content.

| Tool | Level | Publishes | Quota | What it does |
|---|---|---|---|---|
| `youtube_channel` | read | | 1 | Title, handle, subscribers (null when hidden), views, videos, uploads playlist |
| `youtube_videos` | read | | 2 per page | The channel's uploads, newest first, with privacy, scheduled `publishAt`, duration, counts; `cursor` paging |
| `youtube_video` | read | | 1 | One video: description, tags, category, languages, status, licence, made-for-kids flags, statistics |
| `youtube_comments` | read | | 1–4 per page | Threads with first replies on a video or the whole channel; `order` time/relevance; `moderationStatus` published/heldForReview/likelySpam; `search`; `threadId` for every reply of one thread |
| `youtube_playlists` | read | | 1 per page | The channel's playlists, private ones included |
| `youtube_playlist_items` | read | | 2 per page | A playlist's items in order (itemId, position, video, privacy) |
| `youtube_captions` | read | | 51 | Caption tracks of a video, metadata only |
| `youtube_analytics` | read | | 0 (Analytics API) | `summary`, `daily`, `top_videos` (with titles, ≤ 200), `traffic_sources` for a date range, optionally one video |
| `youtube_comment_reply` | write | yes | 53 | Reply as the channel to a top-level comment |
| `youtube_comment_post` | write | yes | 51 | Post a top-level comment on one of the channel's videos |
| `youtube_comment_status_set` | write | no | 50 + 3 per comment | Set up to 20 comments to `heldForReview` or `published` (reversible) |
| `youtube_video_update` | write | yes | 52 | Title, description, tags, category, language; omitted fields keep their values |
| `youtube_video_privacy_set` | write | yes | 52 | Private, unlisted, public, or schedule with `publishAt` |
| `youtube_playlist_create` | write | yes | 50 | Create a playlist (private by default) |
| `youtube_playlist_item_add` | write | yes | 52 | Add one of the channel's videos to one of its playlists |
| `youtube_playlist_item_move` | write | no | 54 | Move a playlist item to another position |

Every write tool accepts `dryRun=true`, checks in its plan that the video, comment or playlist belongs to the label's
channel, and is audited with ids and titles only (never comment text or descriptions).

Details:

- **Metadata edits publish.** On a public video a new title or description shows at once, so `youtube_video_update` is
  always marked as publishing; the plan says the video's privacy. YouTube replaces the whole snippet on update, so
  Crossdrive reads the video first and sends the current values of every field you did not give.
- **Publishing and scheduling.** `privacy=public` publishes now. `privacy=private` with `publishAt` (ISO 8601 with a
  zone) schedules: YouTube accepts that only for a private video that was never published. Changing a scheduled
  video's privacy without `publishAt` cancels the schedule (the plan says so). The made-for-kids and altered-content
  flags are never changed.
- **Moderation** only holds or releases. Crossdrive never sets `rejected` and never bans an author: a rejected comment
  cannot be published again.
- **Replies** go to top-level comments only (YouTube's rule); for a reply id the plan names the thread to use.
- **Playlist positions** work only on playlists sorted manually in YouTube Studio.
- **Analytics** use `ids=channel==MINE`, which is the bound channel (status checks the grant still acts for it). Data
  for the last two or three days may be incomplete.

## Not included

- **Uploads.** Crossdrive never proxies large bodies; Drive's `upload_begin` hands the client a pre-authorised session
  URL instead. YouTube's resumable upload guide lists the `Authorization: Bearer` header as **required** on the PUT of
  the bytes and on status checks, and does not say the session URL works without it. Handing the client an access
  token is not acceptable, so `youtube_upload_begin` is left out until a live test shows the session URL alone is
  accepted. Upload in YouTube Studio, then use the tools here to set details, playlists and the schedule.
- Deleting videos, comments, playlists or playlist items; rejecting comments; banning users.
- Live streaming, channel settings and branding, memberships, monetisation, Content ID, ads, caption text and caption
  uploads, thumbnails, `search.list`.

## Troubleshooting

- **"YouTube token rejected (401)"** or a refresh **`invalid_grant`**: the grant was revoked, the Google password
  changed, or the app is still in Testing (7-day refresh tokens). Publish the app (step 5) and reconnect the label.
- **"daily YouTube quota is used up"**: wait until midnight Pacific time, or ask Google for more quota.
- **"the API is not enabled"**: step 2.
- **"missing the permission …"**: reconnect and leave every box ticked on Google's consent screen.
- **`redirect_uri_mismatch`** on Google's page: step 3 (the URI must match exactly, including https).
