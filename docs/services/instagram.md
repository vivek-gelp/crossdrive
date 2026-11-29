# Instagram (beta)

Connect one or more Instagram **professional accounts** (Business or Creator), each under its own label
(`cafe-ig`). The AI client can then read the account's details, its posts and reels, comments with replies, account
and media insights, current stories and media the account is tagged in; and, on labels you allow, publish photos,
carousels and reels from media URLs, reply to comments and hide or unhide comments.

**Professional accounts only.** Meta's API does not give access to personal Instagram accounts; switch the account to
Business or Creator (Instagram app → Settings → Account type and tools) and link it to a Facebook Page. Crossdrive
never logs in to Instagram with a password or a cookie: it only uses the access token you create in Meta's own
settings, and it only talks to `graph.facebook.com` (the Instagram API with Facebook Login, Graph API **v27.0**).

**What Instagram's API cannot do:** there are **no text-only posts** (every post needs a photo or video), **no
scheduling** and **no drafts** through the API. On a label set to **Ask me first** the Outbox is the draft: the AI
prepares the post, you approve it on `/outbox`, and it is published at that moment.

**Deliberately not possible:** deleting media or comments, direct messages, publishing stories, shopping tags, ads,
account settings.

Not yet tested against a live account; the tests run against a fake of the Graph API.

## Recommended level: Ask me first

Everything this service writes is public (except hiding a comment), so `/connect` suggests **Ask me first** (level
`approve`). Crossdrive checks the call (the account, the comment, the caption, Meta's publishing limit) when it is
queued and again when you approve it. **Can act directly** (level `write`) publishes without asking you.

## Create the token and connect

You need a Meta **business portfolio** with the Instagram account and its linked Facebook Page in it (Business
settings → **Accounts** → **Instagram accounts** and **Pages**). No App Review is needed for accounts your business
owns or manages: Meta's [Instagram App Review page](https://developers.facebook.com/docs/instagram-platform/app-review)
lists "My app is only for a business I own or manage" as **Standard Access, review not required**.

1. **Create an app.** On [developers.facebook.com](https://developers.facebook.com/apps) → **My Apps** → **Create
   app**, type **Business**, connected to your business portfolio. Leave it in **Development** mode.
2. **Add a system user.** [Business settings](https://business.facebook.com/latest/settings/system_users) → **Users**
   → **System users** → **Add** (role Employee or Admin).
3. **Give it the account, the Page and the app.** On the system user → **Assign assets** → **Instagram accounts** →
   the account (content, community activity, insights) and **Pages** → its linked Page; then **Apps** → your app.
4. **Generate the token.** **Generate token** → your app → **Token expiration: Never** → tick the permissions below →
   **Generate token**. Copy it now: Meta shows it once.
5. **Paste it** into the **Instagram** card on `/connect`. Enter the **Instagram account id** (Business settings →
   Accounts → Instagram accounts) if the system user reaches several accounts; with exactly one you can leave it
   empty. The label starts **read only**.

The same System User token can serve the Facebook Pages service too; Crossdrive still keeps one label per Page and
one per Instagram account. A token set to **Never** does not expire; it stops working when revoked or when the
system user loses the assets, and Crossdrive then says "token expired or revoked; replace it on /connect".

### Permissions per level

| Level | Permissions to tick |
|---|---|
| Read only | `instagram_basic`, `instagram_manage_comments`, `instagram_manage_insights`, `pages_show_list`, `pages_read_engagement`; Meta's docs also ask for `ads_read` when the Page is managed in a business portfolio (Crossdrive never calls ads endpoints) |
| Ask me first / Can act directly | add `instagram_content_publish` |

These are the Facebook Login names. The newer `instagram_business_*` names (`instagram_business_basic`,
`instagram_business_content_publish`, `instagram_business_manage_comments`, `instagram_business_manage_insights`)
belong to "Instagram API with Instagram Login" on `graph.instagram.com`, whose tokens expire after 60 days; this
service does not use that route. The token travels in the `Authorization: Bearer` header, never in a URL.

## Publishing

Publishing is Meta's three-step flow, done inside one call: create a **container** from the media URL, wait until
Meta has processed it (`status_code` FINISHED), then publish it. Crossdrive waits at most 90 seconds. Photos are
usually ready at once; reels and videos often take longer: the result then says **still processing** and gives the
container id. Call `instagram_media_publish_finish` with it a minute or two later (Meta keeps containers 24 hours).

- **Media URLs** must be public `https` URLs the user gave. Meta downloads them; Crossdrive never fetches them.
  Photos must be **JPEG** (Crossdrive warns otherwise). Reels: MP4 or MOV.
- **Carousels**: 2 to 20 images and/or videos, one caption; they count as one post.
- **Captions**: at most 2,200 characters and 30 hashtags.
- **Limit**: Meta allows about 50 API-published posts per account per 24 hours (`content_publishing_limit`, which
  Crossdrive checks before every publish).

## Tools

| Tool | Level | What it does |
|---|---|---|
| `instagram_account` | read | Username, name, biography, website, followers, following, media count |
| `instagram_media_list` | read | Posts and reels with caption, permalink, likes, comments (paged) |
| `instagram_media` | read | One item, with the items of a carousel |
| `instagram_comments` | read | Comments with replies, hidden state |
| `instagram_account_insights` | read | Up to 30 days: `reach`, `views`, `accounts_engaged`, `total_interactions`, likes, comments, shares, saves, replies, reposts, `follows_and_unfollows`, `profile_links_taps`; optional breakdown |
| `instagram_media_insights` | read | Per item, by type: reach, views, likes, comments, shares, saved, interactions; reels add watch time |
| `instagram_stories` | read | Stories of the last 24 hours |
| `instagram_tags` | read | Other accounts' media the account is tagged in |
| `instagram_photo_publish` | write, publishes | Publish one photo |
| `instagram_carousel_publish` | write, publishes | Publish a carousel |
| `instagram_reel_publish` | write, publishes | Publish a reel |
| `instagram_media_publish_finish` | write, publishes | Publish a container that was still processing |
| `instagram_comment_reply` | write, publishes | Reply to a comment as the account |
| `instagram_comment_hide` | write | Hide or unhide a comment (reversible) |

Every tool works on the label's account only: media and comments of other accounts are refused.

## Limits

- Insights: `impressions`, `plays` and the old video metrics are gone; `views` replaces them. Account insights can
  lag up to 48 hours; items inside a carousel have no insights of their own. Comments by the account itself are
  always shown and cannot be hidden; nor can comments on live videos.
- Rate limits: Meta answers with codes 4, 17, 32, 613 or 80002; Crossdrive stops at once and shows Meta's usage
  headers. Errors carry Meta's `code`, `error_subcode` and `fbtrace_id`; permission errors name the missing permission.

## Audit

Audit entries carry the account, container, media and comment ids and permalinks. Never captions, reply text, media
URLs or a token.
