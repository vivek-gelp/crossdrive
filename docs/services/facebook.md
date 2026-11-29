# Facebook Pages (beta)

Connect one or more Facebook **Pages**, each under its own label (`cafe`, `bakery`). The AI client can then read the
Page's details, its published and scheduled posts, comments with their replies, and Page and post insights; and, on
labels you allow, prepare posts (now or scheduled), change scheduled posts, reply to comments, like comments and hide
or unhide comments, always as the Page.

**Pages only.** Meta's API does not give access to personal Facebook profiles, so they cannot be connected. Crossdrive
never logs in to Facebook with a password or a cookie: it only uses the access token you create in Meta's own
settings, and it only talks to `graph.facebook.com` (Graph API version **v27.0**).

**Deliberately not possible:** deleting posts or comments, ads and boosting, Page settings, roles and tasks, Messenger
(reading or sending), events, shops, reading other people's Pages.

Not yet tested against a live Page; the tests run against a fake of the Graph API.

## Recommended level: Ask me first

Everything this service writes is seen by other people (except hiding a comment), so `/connect` suggests **Ask me
first** (level `approve`): the AI prepares the post or reply, Crossdrive checks it (the Page, the post, the comment,
the schedule time) and puts it in the **Outbox**. Nothing reaches Facebook until you press **Approve and send** on
`/outbox`; the checks run again at that moment. **Can act directly** (level `write`) posts without asking you.

## Create the token and connect

You need a Meta **business portfolio** (business.facebook.com) that owns or manages the Page. No App Review and no
Business Verification are needed: for Pages your own business manages, the **Standard Access** every app gets is
enough ([access levels](https://developers.facebook.com/documentation/development/graph-api/overview/access-levels):
"Permissions with Standard Access can only be requested from app users who have a role on the requesting app").

1. **Create an app.** On [developers.facebook.com](https://developers.facebook.com/apps) → **My Apps** → **Create
   app**, choose the type **Business** and connect it to your business portfolio. Leave it in **Development** mode.
2. **Add a system user.** In [Business settings](https://business.facebook.com/latest/settings/system_users) →
   **Users** → **System users** → **Add**. Give it a name (`crossdrive`) and the role **Employee** (or Admin).
3. **Give it the Page and the app.** On the system user → **Assign assets** → **Pages** → pick the Page → allow
   **Content**, **Community activity** and **Insights** (or full control). Then **Assign assets** → **Apps** → your app.
4. **Generate the token.** On the system user → **Generate token** → choose your app → **Token expiration: Never** →
   tick the permissions for the level you want (below) → **Generate token**. Copy it: Meta shows it only once.
5. **Paste it** into the **Facebook Pages** card on `/connect` with a label. Enter the **Page id** if the system user
   has several Pages (Page → **About** → **Page transparency**, or Business settings → **Accounts** → **Pages**); with
   exactly one Page you can leave it empty and the label binds to that Page. Crossdrive checks the token and stores it
   encrypted. The label starts **read only**.

A System User token set to **Never** does not expire
([system user tokens](https://developers.facebook.com/docs/business-management-apis/system-users/install-apps-and-generate-tokens):
non-expiring, or expiring after 60 days if you choose that). It stops working when you revoke it, remove the system
user or its Page access, or delete the app; Crossdrive then says "token expired or revoked; replace it on /connect".
To rotate, generate a new token and use **Replace token…** on the card. Disconnecting deletes the stored token; revoke
it in Business settings too if it should stop working.

A long-lived **Page access token** (from a long-lived user token of an app on which you have a role) or a user token
with the same permissions also works, but user tokens expire after about 60 days; the System User token is the
simplest.

### Permissions per level

| Level | Permissions to tick |
|---|---|
| Read only | `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, `read_insights` |
| Ask me first / Can act directly | add `pages_manage_posts` (posts, scheduled posts) and `pages_manage_engagement` (replies, likes, hiding) |

The system user also needs the Page **tasks** that match (content for posting, community activity for comments,
insights for insights). The token goes in the `Authorization: Bearer` header, never in a URL. Crossdrive does not
use `appsecret_proof`: leave **Require app secret** off in the app's advanced settings.

### Page Publishing Authorization

Some Pages must complete **Page Publishing Authorization** (an identity check of a Page admin) before anything can be
posted through the API. Meta then refuses posts, and Crossdrive says so; a Page admin completes it in Meta Business
Suite or the Page's settings.

## How one label stays on one Page

Every tool works on the label's Page only. Post ids carry the Page id (`<pageId>_<postId>`), and posts of other Pages
are refused; comment tools take the post id and the comment id, and a comment that is not on that post is refused.
Without a Page id on the form, every call checks that the token still sees exactly one Page and refuses otherwise.
Page-scoped calls use a **Page access token** that Crossdrive asks Meta for at call time with your token; it is never
stored, shown or logged.

## Tools

| Tool | Level | What it does |
|---|---|---|
| `facebook_page` | read | Name, username, category, about, website, link, followers, likes |
| `facebook_posts` | read | Published posts with reaction, comment and share counts (paged) |
| `facebook_scheduled_posts` | read | Scheduled, not yet published posts |
| `facebook_post` | read | One post with counts, published or scheduled |
| `facebook_comments` | read | Top-level comments with replies, hidden state |
| `facebook_page_insights` | read | Page metrics for up to 90 days: `page_media_view`, `page_total_media_view_unique`, `page_post_engagements`, follows/unfollows, `page_views_total`, `page_total_actions`, `page_video_views` |
| `facebook_post_insights` | read | Post lifetime metrics: `post_media_view`, `post_total_media_view_unique`, `post_clicks`, reactions by type, video views |
| `facebook_post_create` | write, publishes | Text, link or one photo by URL; now or scheduled 10 minutes to 30 days ahead |
| `facebook_post_update` | write, publishes | Change the text or time of a scheduled post |
| `facebook_comment_reply` | write, publishes | Reply to a comment as the Page |
| `facebook_comment_like` | write, publishes | Like a comment as the Page |
| `facebook_comment_hide` | write | Hide or unhide a comment (reversible) |

**Scheduled posts** are created unpublished with a publish time; they show in Meta Business Suite → **Planner**,
where you can see, change or cancel them, and in `facebook_scheduled_posts`. Meta lets an app change only posts that
the same app created.

**Photos by URL.** `photoUrl` is an https URL the user gave; Facebook downloads it, Crossdrive never fetches it.

## Limits

- Insights: Meta removed the `page_impressions` / `post_impressions` family on 2025-11-15 (`page_media_view` and
  `post_media_view` replace them) and `page_fans` (use `page_follows`). Page insights need at least 100 followers,
  cover at most 90 days per call and two years back, and can lag about two days.
- `published_posts` returns about 600 ranked posts per year at most.
- Rate limits: Meta answers with codes 4, 17, 32, 613 or 80001; Crossdrive stops at once and shows Meta's usage
  headers (`X-App-Usage`, `X-Business-Use-Case-Usage`). HTTP 429 with a short `Retry-After` is retried.
- Errors carry Meta's `code`, `error_subcode` and `fbtrace_id` (quote it to Meta support); permission errors name the
  missing permission.
- Graph API v27.0 (released 2026-11-04); Meta supports a version for at least two years.

## Audit

Audit entries carry the Page, post and comment ids and the permalink. Never the text of a post, reply or comment,
the photo URL or a token.
