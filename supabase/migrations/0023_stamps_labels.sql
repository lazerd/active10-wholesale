-- Stamps.com (SERA) labels for sample shipments, 12/18/26.
create table if not exists stamps_tokens (
  id text primary key default 'default',
  access_token text,
  refresh_token text,
  expires_at timestamptz,
  env text,
  updated_at timestamptz default now()
);
alter table stamps_tokens enable row level security;

alter table sample_requests add column if not exists label_id text;
alter table sample_requests add column if not exists label_tracking text;
alter table sample_requests add column if not exists label_cost numeric;
alter table sample_requests add column if not exists label_bought_at timestamptz;
alter table sample_requests add column if not exists ship_to jsonb;
