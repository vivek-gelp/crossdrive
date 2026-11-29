# Timers for Crossdrive's scheduled sending

Crossdrive on Vercel cannot wake itself up more than once a day, so something outside calls
`POST https://<your host>/api/cron/dispatch` with `Authorization: Bearer <CRON_SECRET>` every 5 minutes. Pick one:

| File | Where it runs |
|---|---|
| `n8n-crossdrive-dispatch.json` | Your n8n: Workflows, Import from file; then pick a Header Auth credential |
| `supabase-pg-cron.sql` | Your Supabase project's SQL editor (pg_cron + pg_net; secret in Vault) |
| `crontab.txt` | Any always-on server with `curl` |

The full guide, with what each answer of the dispatcher means, is [docs/scheduling.md](../../docs/scheduling.md).
These files are never run by CI.
