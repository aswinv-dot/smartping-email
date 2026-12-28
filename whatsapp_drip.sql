-- WhatsApp drip engine (SmartPing). Separate from the email tables; nothing in email is touched.
-- Run once, in the Supabase SQL editor of the MAIN project. Safe to run again.
-- Every engine is saved as 'stopped'. Nothing is sent until you press Start on the page.

-- One on/off switch per product (same ids as the email engines: default / nurses / canada / australia).
create table if not exists wa_drip_state (
  id                text primary key,
  status            text not null default 'stopped',   -- running | paused | stopped
  started_at        timestamptz,
  last_run_at       timestamptz,
  last_sync_at      timestamptz,
  last_sync_matched int,
  last_sync_added   int,
  updated_at        timestamptz not null default now()
);
insert into wa_drip_state (id, status) values
  ('default',   'stopped'),
  ('nurses',    'stopped'),
  ('canada',    'stopped'),
  ('australia', 'stopped')
on conflict (id) do nothing;

-- The 3 steps of each product. A row = the template is registered and live for that step.
-- campaign_name is the SmartPing API campaign name. param_fields = the values the template
-- needs, in order (first_name, full_name, bde_name, mobile).
create table if not exists wa_drip_steps (
  id             uuid primary key default gen_random_uuid(),
  product        text not null,
  step_number    int  not null check (step_number between 1 and 3),
  campaign_name  text not null,
  param_fields   text[] not null default '{}',
  media_url      text,
  delay_days     int  not null default 1,   -- days to wait after this step before the next one
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (product, step_number)
);

-- Leads on the WhatsApp drip (one row per mobile number).
create table if not exists wa_drip_pool (
  id            uuid primary key default gen_random_uuid(),
  phone         text not null unique,          -- 91XXXXXXXXXX
  product       text not null,
  fullname      text default '',
  email         text default '',
  lead_id       text,
  bde_name      text,
  status        text not null default 'active', -- active | completed | removed
  current_step  int  not null default 0,        -- 0 = step 1 not sent yet
  last_sent_at  timestamptz,
  removed_reason text,
  removed_at    timestamptz,
  added_at      timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists idx_wa_drip_pool_product_status on wa_drip_pool(product, status);

-- Every send attempt.
create table if not exists wa_drip_sends (
  id            uuid primary key default gen_random_uuid(),
  phone         text not null,
  product       text not null,
  lead_id       text,
  step_number   int  not null,
  campaign_name text,
  status        text not null,                  -- sent | failed
  error         text,
  sent_at       timestamptz not null default now()
);
create index if not exists idx_wa_drip_sends_product_time on wa_drip_sends(product, sent_at);

-- Numbers that must never be messaged.
create table if not exists wa_drip_optouts (
  phone      text primary key,
  source     text,
  created_at timestamptz not null default now()
);
