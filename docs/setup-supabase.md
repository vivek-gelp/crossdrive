# Store data in Supabase (recommended, free)

Crossdrive keeps three kinds of records of its own: the encrypted account list (`accounts.enc`, read on nearly every
tool call), one record per audit entry, and short-lived bookkeeping (single-use OAuth markers, temporary share
grants). Vercel Blob on the free Hobby plan allows only a few thousand operations a month, which an active deployment
uses up; Vercel then blocks the store and every call fails with `Vercel Blob: Failed to fetch blob: 403 Forbidden`.

A free Supabase project has no such operation limit for this workload, so it is the recommended store. Crossdrive
talks to it over Supabase's REST API (PostgREST) with plain `fetch`; no extra package is installed.

## 1. Create the project

Create a project at [supabase.com](https://supabase.com) (the free plan is enough). Note two values from the project's
settings:

- **Project URL**, `https://<project-ref>.supabase.co`.
- **Service-role key** (or a **secret key**, `sb_secret_...`, in the newer key system). It bypasses row level
  security, so treat it like `CROSSDRIVE_ENC_KEY`: server-side only, never in a browser, a repository or a chat. Do
  not use the anon or publishable key; it cannot reach the table.

## 2. Create the table

Open the project's **SQL editor**, paste the contents of [`supabase/schema.sql`](../supabase/schema.sql) and run it.
It is safe to run again. It creates:

- `public.crossdrive_store(path text collate "C" primary key, body text not null, updated_at timestamptz)`, with row
  level security enabled and no policies, and no privileges for the `anon` and `authenticated` roles, so only the
  service-role key can read or write it;
- `public.crossdrive_list_top(p_prefix text)`, the folded listing the audit reader uses (sub-folders and files
  directly under a prefix), executable by `service_role` only, with a fixed empty `search_path`.

## 3. Set the variables and redeploy

In the Vercel project (Settings, Environment Variables, all environments):

| Variable | Value |
|---|---|
| `CROSSDRIVE_SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `CROSSDRIVE_SUPABASE_SERVICE_KEY` | the service-role (secret) key |

The legacy `VAULT_` names are accepted too. Redeploy. When both are set Crossdrive uses Supabase, even if
`BLOB_READ_WRITE_TOKEN` is still set; with only one of them set it ignores both and `/setup` and `/health` say which
is missing. `/health` reports `"storage": "supabase"`. The key is never shown on `/health`, `/setup` or in errors.

## 4. Accounts after the switch

The new store starts empty, so `/connect` shows no accounts: either connect each account again on `/connect` (same
labels as before), or copy the old data across once the Blob store is readable again (Vercel resets the quota at the
start of the next billing month):

```bash
# Run where BLOB_READ_WRITE_TOKEN, CROSSDRIVE_SUPABASE_URL and CROSSDRIVE_SUPABASE_SERVICE_KEY are set,
# for example after `vercel env pull .env.local`:
node --env-file=.env.local scripts/blob-to-supabase.mjs --dry-run   # lists what would be copied
node --env-file=.env.local scripts/blob-to-supabase.mjs
```

The script copies every blob (the account list and the audit history) into the table, skips paths that already exist
in Supabase and never overwrites or deletes anything. It prints paths and counts only. Copied accounts work only with
the same `CROSSDRIVE_ENC_KEY` that encrypted them.

## 5. Keep the project awake

Supabase pauses free projects after about a week without activity. `vercel.json` declares a daily Vercel cron that
requests `/health`, which reads the account list from the store once; Hobby plans allow daily crons. You can check it
under the Vercel project's **Settings, Cron Jobs**. A paused project can be restored from the Supabase dashboard;
until then every tool call fails with a Supabase error naming the HTTP status.
