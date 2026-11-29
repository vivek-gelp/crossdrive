-- Crossdrive store for Supabase. Run once in the project's SQL editor (safe to run again).
-- Only the service-role key can use it: row level security is on with no policies, and the anon and
-- authenticated roles have no privileges on the table or the function.

create table if not exists public.crossdrive_store (
  path text collate "C" primary key,
  body text not null,
  updated_at timestamptz not null default now()
);

alter table public.crossdrive_store enable row level security;

revoke all on table public.crossdrive_store from public, anon, authenticated;
grant select, insert, update, delete on table public.crossdrive_store to service_role;

-- One level below p_prefix (which ends in "/"): sub-folders (each ending in "/") and the files directly in it,
-- as one JSON value {"folders": [...], "files": [...]} so PostgREST's row cap does not cut it.
create or replace function public.crossdrive_list_top(p_prefix text)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  with rest as (
    select s.path, substr(s.path, length(p_prefix) + 1) as tail
    from public.crossdrive_store s
    where s.path >= p_prefix collate "C"
      and starts_with(s.path, p_prefix)
  ),
  entries as (
    select distinct
      case when strpos(tail, '/') > 0 then p_prefix || split_part(tail, '/', 1) || '/' else path end as name,
      strpos(tail, '/') > 0 as is_folder
    from rest
  )
  select jsonb_build_object(
    'folders', coalesce((select jsonb_agg(name order by name collate "C") from entries where is_folder), '[]'::jsonb),
    'files', coalesce((select jsonb_agg(name order by name collate "C") from entries where not is_folder), '[]'::jsonb)
  );
$$;

revoke all on function public.crossdrive_list_top(text) from public, anon, authenticated;
grant execute on function public.crossdrive_list_top(text) to service_role;
