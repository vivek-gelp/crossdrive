# Deploy to Vercel

You need a Vercel account (the free Hobby plan is enough for personal use; check Vercel's current limits for function
duration) and a Google OAuth client from [setup-google.md](setup-google.md).

## 1. Generate the two secrets

`CROSSDRIVE_JWT_SECRET` signs OAuth artefacts. `CROSSDRIVE_ENC_KEY` encrypts stored refresh tokens and must be 32 random
bytes, base64 encoded. Generate each separately; never reuse one value for both.

```bash
openssl rand -base64 32
```

or, with Node:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Keep a copy of `CROSSDRIVE_ENC_KEY` in a password manager. If you lose it, stored tokens cannot be decrypted and you have
to reconnect every account. Rotating `CROSSDRIVE_JWT_SECRET` instead signs out every MCP client (a useful emergency
brake).

## 2. Deploy

1. Click the **Deploy with Vercel** button in the [README](../README.md), or import the repository in the Vercel
   dashboard (Add New, Project). If you are deploying from the account that owns the repository, use the Import flow;
   the button creates a copy of the repo and needs a new name.
2. When asked for environment variables, fill in:

   | Name | Value |
   |---|---|
   | `GOOGLE_CLIENT_ID` | from Google Cloud |
   | `GOOGLE_CLIENT_SECRET` | from Google Cloud |
   | `CROSSDRIVE_JWT_SECRET` | generated above |
   | `CROSSDRIVE_ENC_KEY` | generated above |
   | `CROSSDRIVE_ALLOWED_EMAILS` | comma-separated Google emails allowed to sign in and administer, for example `you@example.com` |

   Paste the Google values exactly as Google shows them: the client ID ends in `.apps.googleusercontent.com` and the
   client secret (current clients) starts with `GOCSPX-`. Do not leave placeholder text such as `PASTE_CLIENT_ID`.

   `CROSSDRIVE_BASE_URL` is not needed on Vercel: Crossdrive reads the project's production domain from Vercel's
   `VERCEL_PROJECT_PRODUCTION_URL`. See step 4 for custom domains.

3. If the clone flow offers a **Blob** store, keep it: it is the easy way to start (step 3).

## 3. Create the store

Crossdrive keeps encrypted tokens and the audit log in a store you own. Two are supported:

- **Vercel Blob: the easy start.** No extra account. In the Vercel dashboard open your project, go to **Storage**,
  **Create**, **Blob**, and create a store with **private** access. Connect it to the project for all environments;
  this adds `BLOB_READ_WRITE_TOKEN` automatically. The store lives in your Vercel account; nobody else has access.
  **Know the limit:** on the free Hobby plan Vercel allows 1 GB of storage, 10,000 simple operations, 2,000 advanced
  operations and 10 GB of data transfer a month (Vercel's numbers as of 2026-09-23,
  [usage and pricing](https://vercel.com/docs/vercel-blob/usage-and-pricing)). Each write tool call costs one advanced
  operation, so a busy month runs out; Vercel then pauses the store until 30 days have passed and every call fails with
  `Vercel Blob: Failed to fetch blob: 403 Forbidden`. `/setup`, `/connect` and `/health` remind you of this.
- **Supabase: recommended for regular use, also free.** Create a free project in a free organisation, run
  [`supabase/schema.sql`](../supabase/schema.sql) in its SQL editor and set `CROSSDRIVE_SUPABASE_URL` and
  `CROSSDRIVE_SUPABASE_SERVICE_KEY` (the secret key, `sb_secret_...`, never the publishable key). A daily cron in
  `vercel.json` keeps the free project from pausing. See [setup-supabase.md](setup-supabase.md), which also has the
  per-call operation counts and the short "Move to Supabase" path for when you outgrow Blob.

When both are configured, Supabase is used. Without either store (for example on your laptop) the app uses an
in-memory store and forgets everything on restart.

## 4. Check the base URL and add the redirect URIs

1. Open `/setup` on your production URL, for example `https://my-crossdrive.vercel.app/setup`. The base URL row says
   "taken from Vercel" and shows the address Crossdrive uses; call it `<BASE_URL>` below.
2. In Google Cloud add the two redirect URIs `<BASE_URL>/api/google/callback` and `<BASE_URL>/oauth/google-callback`
   to the OAuth client. `/setup` lists both, ready to copy. No redeploy is needed for this.
3. Custom domain only: add the domain to the Vercel project, set `CROSSDRIVE_BASE_URL` to it (for example
   `https://drive.example.com`, no trailing slash) under Settings, Environment Variables, use it for the redirect URIs,
   and redeploy (Deployments, the latest one, Redeploy). Environment variable changes never apply to existing
   deployments. The value must be this deployment's own address, not the GitHub repository URL; `/setup` flags a value
   whose host differs from the one you opened it on.

Optional variables are described in the [README configuration table](../README.md#configuration) and in
`.env.example`.

## 5. First visit

1. Open `<BASE_URL>/setup`. It is a checklist showing which required variables are present (under their `CROSSDRIVE_`
   names; the legacy `VAULT_` names also count), whether a persistent store (Supabase or Blob) is configured, whether the secrets have the right
   length, whether the Google client ID and secret look real (not placeholders) and whether the base URL matches the
   address you opened. Fix anything marked fail and redeploy.
2. Open `<BASE_URL>/connect`. Sign in with an email from `CROSSDRIVE_ALLOWED_EMAILS`. This only opens the admin
   page; no account is connected yet, even the one you signed in with.
3. Connect your first account in the **Google Drive & Gmail** card under **Connect your first account**: type a label (lowercase letters, digits and hyphens, starting with a letter, up to 24
   characters, such as `work`), optionally the account's email to pre-select it, and click **Connect Google**. Tick
   every permission. A new account starts as read + write with mail mode `draft`; switch it to read-only or change the
   mail mode (`off`, `draft` or `send`) on its card afterwards.
4. Repeat for each Google account. Use **Reconnect** if a token expires, **Disconnect** to remove an account and
   revoke its token at Google, and **Disconnect everything** to revoke all of them at once. With two or more Google
   accounts, **Reconnect all Google accounts** (above the cards) goes through every one in a row: tick Calendar,
   Contacts or Mail settings once to add them everywhere, then approve one Google consent screen per account. If a
   screen comes back as a different Google account than the label holds, that label is left unchanged.
5. Add `<BASE_URL>/api/mcp` to your AI client ([README](../README.md#connecting-clients)).

## Local development

```bash
pnpm install
cp .env.example .env.local   # fill in values; CROSSDRIVE_BASE_URL=http://localhost:3000
pnpm dev
```

Add `http://localhost:3000/api/google/callback` and `http://localhost:3000/oauth/google-callback` to the Google client.

## Optional: OneDrive and Dropbox (BETA)

OneDrive and Dropbox support is beta and has not yet been tested against live accounts. To try it, register an app with
Microsoft and/or Dropbox as described in [providers.md](providers.md), set `MS_CLIENT_ID` and `MS_CLIENT_SECRET`
(optionally `MS_TENANT`) and/or `DROPBOX_CLIENT_ID` and `DROPBOX_CLIENT_SECRET`, and register the redirect URIs
`<BASE_URL>/connect/microsoft/callback` and `<BASE_URL>/connect/dropbox/callback` with those apps. After a redeploy,
`/connect` shows **Connect Microsoft** and **Connect Dropbox** forms (until then their cards say **Needs setup** and
name the missing variables) and `/setup` lists the two redirect URIs.

## Updating

Pull the latest changes into your repository copy and let Vercel redeploy. Read `docs/CHANGELOG.md` first; any change
to environment variables or redirect URIs is listed there.

## Troubleshooting

- `/setup` fails the persistent store: neither both Supabase variables nor a Blob token reach this environment; set
  them (or connect the Blob store) and redeploy.
- Every call fails with `Vercel Blob: Failed to fetch blob: 403 Forbidden`: the Blob store hit its monthly Hobby
  allowance and Vercel paused it. Move to Supabase ([setup-supabase.md](setup-supabase.md#move-to-supabase-free)).
- Every call fails with `HTTP 401 42501: permission denied for table crossdrive_store`, or `/setup` says the key
  "looks like the publishable key": `CROSSDRIVE_SUPABASE_SERVICE_KEY` holds the publishable (or anon) key. Replace it
  with the secret key that starts with `sb_secret_` and redeploy.
- Every call fails with a `Supabase store: ... failed with HTTP ...` error: check the two variables, that
  `supabase/schema.sql` was run, and that the project is not paused.
- `/setup` fails `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` with "does not look like" or "placeholder": the variable
  still holds example text or a wrong value. Copy both from Google Cloud Console, Google Auth Platform, Clients, update
  the variables and redeploy. Left as is, Google answers "Error 401: invalid_client".
- `/setup` says the `CROSSDRIVE_BASE_URL` host differs: the variable holds another address (often the GitHub repository
  link). Delete it to use the Vercel production domain, or set it to your custom domain, then redeploy.
- Everyone gets signed out after a deploy: `CROSSDRIVE_JWT_SECRET` changed. Keep it stable.
- "Gmail not granted" or "token invalid" for an account: reconnect it on `/connect`. See the Google troubleshooting
  section for `invalid_grant`.
