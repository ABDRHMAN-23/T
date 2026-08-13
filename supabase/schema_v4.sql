create table if not exists public.notifications (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.users(id) on delete cascade,
 type text not null,
 title text not null,
 body text,
 entity_type text,
 entity_id uuid,
 read_at timestamptz,
 created_at timestamptz not null default now()
);
create index if not exists notifications_user_read_idx on public.notifications(user_id,read_at,created_at desc);
alter table public.notifications enable row level security;
drop policy if exists "notifications_owner" on public.notifications;
create policy "notifications_owner" on public.notifications for all using (user_id=auth.uid()) with check (user_id=auth.uid());
alter table public.users add column if not exists timezone text not null default 'UTC';
alter table public.users add column if not exists currency text not null default 'USD';
alter table public.users add column if not exists notification_preferences jsonb not null default '{"appointments":true,"invoices":true,"maintenance":true,"team":true}'::jsonb;
