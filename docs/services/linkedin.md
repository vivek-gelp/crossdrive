# LinkedIn (beta)

Post as a company page or as your own profile, with images or a PDF from Google Drive, now or at a set time, with your
approval. Read the page's posts, reaction and comment counts and share statistics. **Not yet tested against a live
LinkedIn app**: the tests run against a fake built from LinkedIn's current documentation (API version 202611).

One label = one author: one page you administer, or your own profile, chosen when you connect. Every tool refuses
posts by anyone else.

## What you need: one LinkedIn app with only the Community Management API

LinkedIn offers the Community Management API only on an app that has **no other products** (not "Sign In with
LinkedIn", not "Share on LinkedIn"), and only to registered companies.

1. Go to [linkedin.com/developers/apps/new](https://www.linkedin.com/developers/apps/new). Name it (it may not contain
   "LinkedIn" or "In"), pick your company's LinkedIn page, upload a logo, accept the terms. Do not add any product.
2. **Verify the app with the page**: Settings tab, "Verify"; send the link to a **super admin** of the page, who
   approves it.
3. **Request access**: Products tab, Community Management API, "Request access". The form asks for your registered
   legal company name and address, a **business** e-mail (verified; personal addresses fail), the website and its
   privacy policy, and your use case (page management: posting to your own pages). Approval gives the
   **Development tier**.
4. **Auth tab**: under "Authorized redirect URLs for your app" add
   `https://<your Crossdrive address>/connect/service/linkedin/callback`. Copy the **Client ID** and the **Primary
   Client Secret**.
5. In Vercel set `CROSSDRIVE_LINKEDIN_CLIENT_ID` and `CROSSDRIVE_LINKEDIN_CLIENT_SECRET` (all environments), redeploy.
6. On `/connect`, LinkedIn: choose a label (one per page), and under **Post as** type `page:<vanity name>` (the part
   after `linkedin.com/company/`), `page:<page id>`, or `me` for your own profile. Empty: the only page you administer.
   Sign in with a LinkedIn member who is an **administrator** of that page. Repeat per page (each sign-in is quick).

New labels start at **Read only**; choose **Ask me first** (recommended) or **Can act directly** on the card.

## Permissions (scopes)

A Community-Management-only app can request (LinkedIn's "Increasing access" table): `r_basicprofile`,
`r_1st_connections_size`, `r_organization_followers`, `r_organization_social`, `r_organization_social_feed`,
`rw_organization_admin`, `w_member_social`, `w_member_social_feed`, `w_organization_social`,
`w_organization_social_feed`, `r_member_profileAnalytics`, `r_member_postAnalytics`. It cannot request `openid`/
`profile` (those belong to "Sign In with LinkedIn", which may not sit on the same app) or `r_member_social` (closed).

Crossdrive asks for:

| Scope | Used for |
|---|---|
| `r_basicprofile` | Who signed in: `GET /v2/me` gives the member id (the person URN `urn:li:person:<id>`) and name, without OpenID |
| `rw_organization_admin` | Pages you administer (`organizationAcls`), page details, share statistics |
| `r_organization_social` | The page's posts |
| `r_organization_social_feed` | Reaction and comment counts (`socialMetadata`) |
| `w_organization_social` | Posting, image and document uploads as the page |
| `w_member_social` | Posting as your own profile |

The grant is the same at every level; Crossdrive's level decides what the AI may do.

## Tools

| Tool | Level | Notes |
|---|---|---|
| `linkedin_author` | read | The page (name, vanity name, followers) or profile the label posts as |
| `linkedin_pages` | read | Pages you administer and which one the label is bound to (for setup) |
| `linkedin_posts` | read | Pages only: recent posts, newest first. A member's own posts cannot be listed (`r_member_social` is closed) |
| `linkedin_post` | read | One post by the bound author |
| `linkedin_post_social` | read | Reactions by type, comment counts, whether comments are open |
| `linkedin_page_stats` | read | Pages only: impressions, clicks, likes, comments, shares, engagement per day or month, last 12 months |
| `linkedin_post_create` | write (publishes) | Text; or a link card (url, title, description, optional Drive thumbnail); or 1–20 images; or one PDF document. Visibility PUBLIC (CONNECTIONS for a profile) |
| `linkedin_post_update` | write (publishes) | Replace a post's text |
| `linkedin_reshare` | write (publishes) | Reshare a public post with optional text |

LinkedIn's API has no scheduling for organic posts, so every write takes the kit's **`sendAt`**
([../scheduling.md](../scheduling.md)): approve now, post at a set time.

**Text.** LinkedIn's "little" text format reserves `| { } @ [ ] ( ) < > # \ * _ ~`; Crossdrive escapes every one, so
text appears exactly as written. `#word` becomes a real hashtag. **Mentions are not supported** in this release.

**Images and documents** come from a connected Google Drive (`{"account": "<google label>", "fileId": "..."}`): JPEG,
PNG or GIF images, PDF documents, up to `CROSSDRIVE_MEDIA_MAX_MB` (default 50; LinkedIn allows documents up to 100 MB
and 300 pages). They are uploaded **straight to LinkedIn** when the post is sent: `POST /rest/images` (or
`/rest/documents`) `?action=initializeUpload`, then a PUT of the bytes, streamed from Drive, to the upload URL on
`www.linkedin.com`, then the post with the returned URN. Nothing is made public elsewhere. Video is not included.

## Sign-in lifetime

LinkedIn access tokens last about **60 days**. Apps that LinkedIn enabled for programmatic refresh tokens also get a
refresh token valid for 365 days (not extended by use); Crossdrive then renews access tokens itself and you reconnect
once a year. Without a refresh token Crossdrive keeps the access token (encrypted) and you reconnect every ~60 days.
Either way the card shows "Reconnect by <date>", turns to **Needs attention** under 10 days and **Needs reconnecting**
when it has run out. A scheduled post whose sign-in has run out fails as **Failed, not sent** with "reconnect
LinkedIn"; reconnect, then use "Try again: send now" on `/outbox`.

## Limits

- **Development tier**: 500 calls per app and 100 per member per 24 hours, no batch calls. A post is 1 call, plus 2
  per image or document; `linkedin_pages` is 1 plus 1 per page. When a limit is hit Crossdrive says so and does not
  retry; it resets at midnight UTC. LinkedIn's answer does not say whether the app's or the member's limit ran out.
- You must finish building on the Development tier **within 12 months**; the **Standard tier** (no call limits) needs
  a second application with a screen recording of the app. Expect to stay on Development for this personal use.
- **API versions**: Crossdrive pins `LinkedIn-Version: 202611` in one place
  (`src/lib/services/linkedin/api.ts`). LinkedIn supports each monthly version for at least a year; a test fails once
  the pin is 10 months old, so the maintainer bumps it. A retired version gives a clear "update Crossdrive" error.

## Not included

Deleting posts, comments and reactions (reading other members' comments is not included in this release, by
LinkedIn's data rules), messaging, ads, page admin changes, follower lists, video upload, mentions, follower and page
view statistics, a member's own post list.

## Disconnect

Disconnect removes the stored sign-in from Crossdrive. To revoke the app's access on LinkedIn too, open
[linkedin.com/psettings/permitted-services](https://www.linkedin.com/psettings/permitted-services).
