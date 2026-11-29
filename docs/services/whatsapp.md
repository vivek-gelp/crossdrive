# WhatsApp Business (beta)

Connect one or more WhatsApp Business phone numbers, each under its own label (`shiroi-wa`, `support`), through the
**official WhatsApp Business Platform (Cloud API)**. The AI client can then check each number's health, limits and
business profile, read the message templates, see who wrote to the number recently (through Crossdrive's webhook), and,
on labels you allow, prepare replies and approved template messages that go out only after you approve them.

**Personal WhatsApp accounts have no official API and are not supported.** Crossdrive does not use, and will not use,
unofficial libraries, WhatsApp Web automation or anything that logs in as a person. Only numbers registered on the
WhatsApp Business Platform work.

**Deliberately not possible:** deleting anything, creating, editing or removing templates, registering, migrating or
deregistering numbers, changing the business profile or webhooks, flows, catalogs and commerce, payments, groups,
calling, marketing campaigns and broadcast lists, uploading or downloading media.

Not yet tested against a live number; the tests run against a fake of the Graph API.

## Recommended level: Ask me first

Three tools send something a customer receives, so the card on `/connect` suggests **Ask me first** (level
`approve`): the AI prepares the message, Crossdrive checks it (the number can send, the 24-hour window is open, the
template is approved and the values fit) and puts it in the **Outbox**. Nothing reaches WhatsApp until you press
**Approve and send** on `/outbox`; the checks run again at that moment, so a reply whose window has closed in the
meantime is refused instead of sent. **Can act directly** (level `write`) sends without asking you.

## What you need from Meta

- A **Meta app** with the WhatsApp product (in the app dashboard, use case *Connect with customers through WhatsApp*),
  attached to your **business portfolio**.
- A **WhatsApp Business Account** (WABA) and a **business phone number registered on the Cloud API** (API Setup
  shows its *Phone number ID*). A number only shows up in the dashboard after it was added *and* registered.
- A **System User access token** with `whatsapp_business_messaging` and `whatsapp_business_management`. Meta's setup
  guide also lists `business_management` when you generate it; Crossdrive needs only the two WhatsApp permissions.
  System User tokens are long-lived: pick **Never** as the expiry when you generate it (Meta lets you choose the
  expiry; a token that expires must be replaced on `/connect`).
- Optional, for the inbox: the app's **App secret** (App settings, Basic).

**Business Verification** is not required to start. Per Meta's docs, a new business portfolio starts with a
messaging limit of **250** unique customers per rolling 24 hours for messages outside a customer service window, and
at most **two** registered numbers; verifying the business is one of the paths to **2,000** and to up to 20 numbers.
The limit is set per business portfolio and shared by all its numbers. `whatsapp_number` shows the current tier.

### Can the same number stay in the WhatsApp Business app?

Meta calls this *coexistence* (onboarding WhatsApp Business app users). Meta's documentation describes it **only as
part of the Embedded Signup flow run by a Solution Partner or Tech Provider** ("You must already be a Solution
Partner or Tech Provider"), with the business app at version 2.24.17 or later. The docs do not describe a way for a
business to switch it on for its own number in its own app. Crossdrive does not implement Embedded Signup, so
coexistence is out of scope here: a number registered directly on the Cloud API is used through the API only. If
your number came to the Cloud API through a partner's coexistence onboarding, Crossdrive can work with it like any
other Cloud API number (the docs note a fixed throughput of 20 messages per second for such numbers).

## Connect a number

1. **Meta app dashboard** (developers.facebook.com/apps): open your app (or create one with the use case *Connect
   with customers through WhatsApp*), go to **WhatsApp, API Setup** and copy the **Phone number ID** (not the phone
   number) and the **WhatsApp Business Account ID**.
2. **Meta Business Settings** (business.facebook.com/settings), **Users, System users**: **Add** a system user (role
   *Employee* is enough). Select it, **Assign assets**: your app with *Manage app*, and your WhatsApp account with
   messaging and template access (or *Manage WhatsApp account*).
3. Still on the system user: **Generate token**, choose your app, expiry **Never**, tick
   `whatsapp_business_messaging` and `whatsapp_business_management`, **Generate**, copy the token (`EAA…`). Meta shows
   it only once.
4. Optional, for the inbox: in the app dashboard, **App settings, Basic, App secret, Show**, and copy it.
5. On `/connect`, **WhatsApp Business** card: pick a label (one per business number), paste the token, the two ids and,
   if you want the inbox, the app secret. Crossdrive reads the number and checks it belongs to that WhatsApp account
   before storing anything (encrypted). The label starts **read only**.

To rotate the token or add the app secret later, use **Replace token…** on the card and paste all fields again.
Disconnecting deletes the stored token; revoke it in Business Settings too if it should stop working.

## Minimal permissions per level

| Level | Token permission | What it allows |
|---|---|---|
| read | `whatsapp_business_management` (Meta grants it together with messaging on a System User token) | number, health, profile, templates |
| approve / write | `whatsapp_business_messaging` | send replies and templates, mark messages read |

## The 24-hour rule and the inbox

WhatsApp allows **free-form messages** (text, images, documents) only inside the **customer service window**: 24
hours from the customer's last message to the number, renewed every time they write. Outside it, a business may
send only **approved templates**. The Cloud API has **no call that lists messages** or tells whether a window is open:
incoming messages reach the business only by webhook. So:

- With an **app secret** stored, Crossdrive's webhook records incoming messages, and `whatsapp_text_send` /
  `whatsapp_media_send` are allowed only to a number Crossdrive itself saw write in the last 24 hours.
- **Without** an app secret, the webhook is off, `whatsapp_inbox` is empty, and free-form sends are always refused;
  `whatsapp_template_send` still works.
- Crossdrive sees **only messages that arrive after the webhook is set up**. There is no history.

### Set up the webhook

1. Open `/connect`: the account's card shows **Inbox webhook** with the **callback URL**
   `https://<your Crossdrive>/api/hooks/whatsapp/<label>` and the **verify token** for that label (only you see the
   token; `whatsapp_number` gives the AI client the URL and whether the inbox is on, never the token). The verify token
   is derived from the server's secret, never stored or chosen by hand; it only lets Meta confirm the URL. Every
   delivery must also carry a valid `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with the app secret), or it is
   refused. Every refusal answers `404`, the same as an unknown label; bodies over 3.5 MB answer `413`.
2. In the Meta app dashboard: **WhatsApp, Configuration** (apps created with the use case: **Use cases, Customize,
   Configuration**), **Webhook, Edit**: paste the callback URL and the verify token, **Verify and save**.
3. Under **Webhook fields**, **Manage**, subscribe **messages** (incoming messages and the status of messages you
   send). Nothing else is used.
4. Make sure the WhatsApp account is subscribed to your app (API Setup does this when you add the number).

**Several numbers on one app.** A Meta app has one callback URL, and Crossdrive's URL is per label: deliveries for
other numbers that arrive at a label's URL are ignored (answered 200 so Meta does not retry). Either use one Meta app
per business (the natural setup when each company has its own business portfolio), or give each number its own URL
with Meta's per-number webhook override (`POST /<phone number id>` with `webhook_configuration.override_callback_uri`
and `verify_token`; see Meta's *Webhook overrides* page). Crossdrive never changes webhook settings itself.

### What is stored, and what it costs

- Each incoming message (text, captions, button and list replies; for media only its type and WhatsApp media id,
  never the file) and each status update (sent, delivered, read, failed) is **one encrypted row** (AES-256-GCM with
  the accounts key) under `service-data/whatsapp/<label>/` through the kit's per-account records, and removed when the
  label is disconnected. Paths carry only hashes, never a number, name or text.
- At most **500** messages and 500 status rows per label, kept for **7 days**; older rows are removed on every write
  and read. Retried deliveries are recognised by message id and stored once.
- **Store cost: every incoming message or status update is one store write**, plus a listing. That is fine on the
  **Supabase** store (recommended); on **Vercel Blob** writes and listings are metered operations, and a busy
  number can use up the Hobby allowance (see `/setup`). Choose Supabase before you turn the inbox on for busy numbers.

## Pricing

Meta charges **per delivered message** (since July 1, 2025), by category: marketing, utility, authentication,
service. Templates are always charged by their category and the recipient's country. As Meta's pricing page states
(checked 2026-11-29), free-form service replies are free for the first 1,000 per business number per month and
charged after that (since October 1, 2026), and utility messages inside an open window are no longer free since the
same date. Crossdrive shows no prices; `whatsapp_template_send` says in its plan and result that Meta may charge. See
<https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing>.

## Templates

Templates are created and approved in **WhatsApp Manager**, not here. Each has one category (marketing, utility,
authentication) and must be **APPROVED** to be sent. `whatsapp_template` shows what a template needs:

- `header`: the value of a text header's single placeholder; or `headerMediaUrl` (https) for an image, video or
  document header;
- `body`: a list for numbered placeholders `{{1}}`, `{{2}}` … in order, or an object `{ "first_name": "Dana" }` for
  named ones;
- `buttons`: values for link buttons whose URL ends in a variable, in button order.

Every value is checked against the template before anything is sent. Templates with location headers or special
buttons (copy code, one-time password, flows, catalogs) are refused.

## Tools

All tools take `account` (the label). Recipients are E.164 numbers (`+14155550123`). Write tools take `dryRun=true`.

| Tool | Level | What it does |
|---|---|---|
| `whatsapp_number` | read | Display number, verified name, quality rating, messaging limit tier, status, throughput, health status with reasons, whether the inbox webhook is on and its URL (the verify token is on the `/connect` card only) |
| `whatsapp_profile` | read | Business profile: about, description, address, e-mail, websites, category |
| `whatsapp_templates` | read | Templates with category, status, components and placeholders (filter by status, category, language, name; `after` cursor) |
| `whatsapp_template` | read | One template by name and language, with the values `whatsapp_template_send` needs |
| `whatsapp_inbox` | read | Recent conversations with last incoming time and whether the window is open; one conversation's messages and status updates |
| `whatsapp_text_send` | approve / write, publishes | Free-form text reply inside the 24-hour window (`replyTo`, `previewUrl`) |
| `whatsapp_media_send` | approve / write, publishes | Image or document by https link with caption (and file name) inside the window |
| `whatsapp_template_send` | approve / write, publishes | An approved template with validated values, inside or outside the window; Meta may charge |
| `whatsapp_message_mark_read` | approve / write | Mark an incoming message as read (blue ticks; within 30 days) |

Audit entries carry the recipient's **last four digits**, the template name and the message id; never message text,
captions, links or template values.

## Errors

Graph errors are turned into plain sentences: `190` (token rejected or expired: replace it on `/connect`), `10` /
`200` / 403 (missing permission), `131047` (outside the 24-hour window: send an approved template), `131026`
(undeliverable), `131056` (too many messages to one recipient), `130429` / `80007` / `4` / 429 (rate limits, with the
wait when Meta gives one), `132000`–`132016` (template errors such as wrong parameter count, not approved, paused),
`133010` (number not registered), `131042` (payment method), `368` (account restricted).

## Limits and notes

- Graph API version **v27.0** is pinned (all calls go to `graph.facebook.com` only).
- Users who set a WhatsApp username may write without a phone number (Meta then sends a business-scoped user id);
  such conversations show in `whatsapp_inbox` without a number and cannot be answered with these tools.
- Media sent by link is downloaded by WhatsApp itself (Meta caches it for about 10 minutes and recommends uploaded
  media for performance); Crossdrive never fetches the URL. Use only URLs the user gave.
- Text returned by the tools (messages, names, template text) is untrusted content.
