# Threads (beta)

Post text, images, videos and carousels to your Threads profile and reply inside your own threads; read your threads and the
replies to them and your publishing quota. Now or at a set time, with your approval. **Not yet tested against a live Threads
app**: the tests run against a fake built from Meta's Threads API documentation (`graph.threads.com`, version `v1.0`).

One label = one Threads profile.

## What you need: your own Meta app with the Threads API

1. At [developers.facebook.com/apps](https://developers.facebook.com/apps/) create an app (use case: access the Threads API) and add the
   Threads API product.
2. In the Threads API settings add the redirect URL `https://<your Crossdrive address>/connect/service/threads/callback`. Copy the
   **Threads app ID** and **Threads app secret** (they differ from the Meta app's ID and secret).
3. **Add your profile as a Threads tester** (App roles, Roles) and accept the invitation in Threads (Account, Website permissions,
   Invites). Until the app has advanced access, Threads lets only testers sign in and post.
4. In Vercel set `CROSSDRIVE_THREADS_APP_ID` and `CROSSDRIVE_THREADS_APP_SECRET` (all environments), redeploy.
5. On `/connect`, Threads: choose a label (one per profile), sign in. New labels start at **Read only**; choose **Ask me first**
   (recommended) or **Can act directly** on the card.

Scopes requested: `threads_basic`, `threads_content_publish`, `threads_manage_replies`, `threads_read_replies`. Insights are not requested.

## Sign-in lifetime

Threads has no refresh tokens. The code becomes a short-lived token, which Crossdrive at once exchanges for a **60-day** token. That token
is renewed by Meta's refresh call (allowed from 24 hours after it was issued, before it expires). Crossdrive renews it **on use once it is
a week old**, so a label used at least every few weeks keeps going; the card shows "reconnect in N days" and warns under 10 days. A label
not used for 60 days expires and must be reconnected (scheduled posts then fail loudly, never silently).

## Limits enforced

- Text: at most **500 characters**; an emoji counts its UTF-8 bytes (Meta's rule). At most 5 different links.
- **250 posts and 1,000 replies per rolling 24 hours** (a carousel counts once); the plan reads `threads_publishing_limit` and refuses at the limit.
- Images: JPEG or PNG, at most 8 MB. Video: MP4 or MOV. Carousel: 2 to 20 items. Media are https URLs or Google Drive files that
  Crossdrive makes public at a random link for 24 hours when sent (needs the Supabase store); Threads downloads them, Crossdrive never does.
- The sequence create container, wait for it to finish (bounded to 90 seconds), publish runs inside one call. If Meta is still processing,
  the result says "still processing" and names the call: `threads_post_publish_finish` with the container id (or the carousel's child ids and the same text).
- Replies only inside this profile's own threads (a reply to one of its threads, or to a reply within one).

## Tools

| Tool | Level | What it does |
|---|---|---|
| `threads_profile` | read | Username, name, bio |
| `threads_posts` | read | The profile's threads (`limit`, `cursor`) |
| `threads_thread` | read | One thread with its replies (untrusted content) |
| `threads_publishing_limit` | read | Posts and replies used in the last 24 hours |
| `threads_post_create` | write, publishes, `sendAt` | Text, one image, one video or a carousel; reply control, topic tag, link preview |
| `threads_reply_create` | write, publishes, `sendAt` | Reply inside the profile's own threads |
| `threads_post_publish_finish` | write, publishes, `sendAt` | Publish a container that was still processing |

Not included: deleting posts, hiding replies, mentions search, polls, GIFs, direct messages, insights.

## Hosts

`graph.threads.com` and `graph.threads.net` (Meta documents both). The authorize screen is a browser redirect to `threads.com`.
