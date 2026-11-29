-- Crossdrive scheduled sending: a 5-minute timer inside your Supabase project (pg_cron + pg_net).
--
-- Free plan: pg_cron and pg_net are listed as available on all plans at the time of writing, but confirm it on YOUR
-- project by running this file in the SQL editor and checking cron.job_run_details after ten minutes (query at the end).
--
-- The secret is NOT in this file. Store it once in Supabase Vault (SQL editor, run separately, replace the values):
--   select vault.create_secret('https://YOUR-CROSSDRIVE-HOST/api/cron/dispatch', 'crossdrive_dispatch_url');
--   select vault.create_secret('Bearer YOUR-CRON-SECRET', 'crossdrive_dispatch_auth');
-- To change it later: select vault.update_secret((select id from vault.secrets where name = 'crossdrive_dispatch_auth'), 'Bearer NEW');

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Replaces an earlier job of the same name.
select cron.schedule(
  'crossdrive-dispatch',
  '*/5 * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'crossdrive_dispatch_url'),
    headers := jsonb_build_object(
      'Authorization', (select decrypted_secret from vault.decrypted_secrets where name = 'crossdrive_dispatch_auth'),
      'Content-Type', 'application/json'
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);

-- Check it ran (status 'succeeded' means the request was sent; the answer is in net._http_response):
--   select jobid, status, return_message, start_time from cron.job_run_details order by start_time desc limit 5;
--   select status_code, created from net._http_response order by created desc limit 5;
-- Stop it:
--   select cron.unschedule('crossdrive-dispatch');
