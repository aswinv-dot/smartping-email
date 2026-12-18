-- Run this in the MAIN Supabase project (oagsgovnxgiszofgytre) SQL editor.
-- Safe to run twice. It only adds a new table and copies the current drip
-- templates into it as version N.0. It does not change or delete anything.

create table if not exists public.email_step_versions (
  id                  bigint generated always as identity primary key,
  step_number         integer     not null,
  draft_id            text        not null,
  version_label       text        not null,            -- '2.0', '2.1' ...
  version_number      integer     not null default 0,  -- 0, 1, 2 ...
  activated_at        timestamptz not null default now(),
  applies_to_existing boolean     not null default false,
  created_at          timestamptz not null default now()
);

create index if not exists email_step_versions_step_idx
  on public.email_step_versions (step_number, version_number);

-- Same lockdown as the other email_* tables: only the server key can use it.
alter table public.email_step_versions enable row level security;
revoke all on public.email_step_versions from anon, authenticated;

-- Backfill: every current step becomes version N.0 (live for everyone, from the start).
insert into public.email_step_versions
  (step_number, draft_id, version_label, version_number, activated_at, applies_to_existing)
select s.step_number, s.draft_id::text, s.step_number::text || '.0', 0, timestamptz '2000-01-01', true
from public.email_automation_sequence s
where s.draft_id is not null
  and not exists (
    select 1 from public.email_step_versions v
    where v.step_number = s.step_number and v.version_number = 0
  );

-- Check: should list every step once, as N.0
select step_number, version_label, draft_id, activated_at
from public.email_step_versions
order by step_number, version_number;
