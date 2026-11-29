# Store data in Supabase (recommended, free)

Crossdrive keeps three kinds of records of its own: the encrypted account list (`accounts.enc`), one record per audit
entry, and short-lived bookkeeping (single-use OAuth markers, temporary share grants). It never stores your files or
mail. Two persistent stores are supported:

- **Vercel Blob**, the easy start: attach a private Blob store to the Vercel project and nothing else is needed.
- **Supabase**, recommended for regular use: a free project has no per-operation limit for this workload.

## Vercel Blob limits on the free Hobby plan

Vercel's [Blob usage and pricing page](https://vercel.com/docs/vercel-blob/usage-and-pricing) (last updated
2026-09-23) lists these monthly Hobby allowances. They are Vercel's numbers as of that date; check the page for the
current ones.

| Resource | Included per month (Hobby) |
|---|---|
| Storage | 1 GB |
| Simple operations (reading a blob on a cache miss, reading metadata) | 10,000 |
| Advanced operations (upload, copy, list) | 2,000 |
| Data transfer | 10 GB |

Deletes are free. Browsing the store, uploading or viewing blob details in the Vercel dashboard count as advanced
operations too. When a limit is exceeded on Hobby you do not pay, but the store is blocked and, in Vercel's words,
"you will have to wait until 30 days have passed" before using it again. Crossdrive then fails every call with
`Vercel Blob: Failed to fetch blob: 403 Forbidden`.

### What uses them in Crossdrive

Crossdrive reads blobs with the cache bypassed, so every read is a simple operation; every write (`put`) and every
listing page is an advanced one. Counted from the code:

| Call | Reads (simple) | Writes / listings (advanced) |
|---|---|---|
| Any MCP request | 0–1: the account list, cached for 5 s per server instance (`loadAccounts` in `app/api/mcp/route.ts`, `src/lib/store.ts`) | 0 |
| Read tool on files (`list`, `find`, `read`, `tree`, `cloud_*`) | 0 more (`ctxFor` uses the cache, `src/lib/ctx.ts`) | 0 |
| Mail read tool (`mail_search`, `mail_read`, ...) | +1: mode and mail mode are read fresh (`mailCtxFor`, `src/lib/mail.ts`) | 0 |
| Write tool (`mkdir`, `move`, `rename`, `trash`, `share`, `mail_draft`, ...) | +1: `assertAccountWritable` reads the record fresh (`src/lib/access.ts`); a dry run stops here | 1: the audit entry (`appendAudit`, `src/lib/audit.ts`) |
| Copy of one file between two Google accounts | +2 (destination and source mode) | 4: grant record and audit entries for the grant, the copy and its removal (`src/lib/tempgrant.ts`, `src/lib/ops.ts`) |
| `audit` tool | up to `limit` (default 50) entry reads | 1 folded listing of `audit/` plus 1 listing per day visited |
| `status` tool | 1 + one per leftover grant | 2 listings (`listLeftoverGrants`, `src/lib/tempgrant.ts`) |
| `supabase_*` tools | +1 (level read fresh, `src/lib/providers/supabase-ops.ts`); +1 and 1 write when the token is refreshed | 0, or 1 audit entry for a write |
| Signing in an AI client (OAuth) | 0–1 | 3: a single-use marker each for the Google callback, the consent and the code (`src/lib/once.ts`) |
| Opening `/connect` | 1 (the account list, fresh) | 1 listing of `outbox/` for the "Waiting for you" count (`pendingCount`, `src/lib/services/outbox.ts`) |
| Service write on an Ask me first label (queued) | +1 (level read fresh, `src/lib/services/registrar.ts`) | 2: a listing of the label's outbox folder (limit and expiry) and the encrypted item (`enqueue`) |
| Opening `/outbox` | 1 per waiting item | 1 listing of `outbox/`, plus 1 audit entry per expired item removed (`pendingForAdmin`) |
| Approving one outbox item | 2 (the item, the account fresh) plus what the tool's checks read | 3: a listing, the single-use marker `outbox-used/<id>`, the audit entry; the removal is free (`approveItem`) |
| Rejecting one outbox item | 0 | 3: a listing, the marker, the audit entry; the removal is free (`rejectItem`) |
| `outbox` tool | 1 per waiting item, up to 30 audit entry reads | 1 listing of `outbox/` and the audit listings |
| Connecting or changing an account on `/connect` | 1 | 1 (the account list) |
| `/health` (also the daily cron) | 0–1 | 0 |

In practice a read tool call costs about one simple operation and a write tool call about two simple and one advanced
operation. 2,000 advanced operations therefore last for roughly 2,000 writes a month, about 66 a day, fewer with
cross-account copies or regular use of the `audit` tool. `/setup` shows the same table.

## Move to Supabase (free)

1. Create a project at [supabase.com](https://supabase.com) in a **free organisation**. A project created in an
   organisation on a paid plan is billed, even if it is small.
2. Open the project's SQL editor and run [`supabase/schema.sql`](../supabase/schema.sql).
3. Set `CROSSDRIVE_SUPABASE_URL` and `CROSSDRIVE_SUPABASE_SERVICE_KEY` (the **secret** key, `sb_secret_...`) in the
   Vercel project for all environments.
4. Redeploy.
5. Reconnect your accounts on `/connect`, or copy the old data with `scripts/blob-to-supabase.mjs` (step 4 below).

The free plan includes a 500 MB database, far more than Crossdrive needs, and pauses a project after one week without
activity; the daily cron in `vercel.json` requests `/health`, which reads the store and keeps it awake (step 5 below).
The detailed steps follow.

## 1. Create the project

Create a project at [supabase.com](https://supabase.com) in a free organisation (a project in a paid organisation is billed). Note two values from the project's
settings:

- **Project URL**, `https://<project-ref>.supabase.co`.
- **Secret key** (`sb_secret_...`, under Project Settings, API Keys), or the legacy **service_role** key. It bypasses
  row level security, so treat it like `CROSSDRIVE_ENC_KEY`: server-side only, never in a browser, a repository or a
  chat.

Do not use the **publishable** key (`sb_publishable_...`) or the legacy **anon** key: they cannot reach the table, and
every call fails with `HTTP 401 42501: permission denied for table crossdrive_store`. Crossdrive recognises both by
their shape (the prefix, or the `role` claim of a legacy JWT key) without printing them: `/setup` fails the store
check, `/health` and the `status` tool warn, and the store refuses to start with "looks like the publishable key ...
use the secret key that starts with sb_secret_". A 401 or `42501` answer from Supabase names the same likely cause.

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
