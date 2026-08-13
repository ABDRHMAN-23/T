-- مساعد المكتب الجيبي v8 migration
create table if not exists public.webhook_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  event_id text not null,
  event_type text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique(provider,event_id)
);
alter table public.webhook_events enable row level security;
create index if not exists webhook_events_provider_received_idx on public.webhook_events(provider,received_at desc);

alter table public.users add column if not exists timezone text not null default 'UTC';
alter table public.users add column if not exists currency text not null default 'USD';
alter table public.users add column if not exists notification_preferences jsonb not null default '{}'::jsonb;
alter table public.users add column if not exists twilio_phone text;

create index if not exists customers_user_name_idx on public.customers(user_id, name);
create index if not exists invoices_user_created_idx on public.invoices(user_id, created_at desc);
create index if not exists appointments_user_status_idx on public.appointments(user_id,status);
create index if not exists reminders_due_idx on public.reminders(sent,scheduled_at);

-- Tighten review access to owner only.
alter table public.reviews enable row level security;
drop policy if exists "reviews_owner" on public.reviews;
create policy "reviews_owner" on public.reviews for all using (user_id=auth.uid()) with check (user_id=auth.uid());
