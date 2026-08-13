create extension if not exists pgcrypto;
create extension if not exists citext;

create table if not exists public.users (
 id uuid primary key references auth.users(id) on delete cascade,
 name text not null default '', phone text, email citext, business_name text not null default 'مساعد المكتب',
 service_area text, working_hours_json jsonb not null default '{"start":"08:00","end":"18:00"}'::jsonb,
 subscription_plan text not null default 'starter' check(subscription_plan in ('starter','pro','team')),
 booking_slug text unique, public_booking_enabled boolean not null default false,
 twilio_phone text,
 created_at timestamptz not null default now()
);
create table if not exists public.customers (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 name text not null, phone text, email citext, address text, notes text, tags text, created_at timestamptz not null default now(), last_service_date date
);
create table if not exists public.appointments (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 customer_id uuid references public.customers(id) on delete set null, start_time timestamptz not null, end_time timestamptz,
 status text not null default 'pending' check(status in ('pending','confirmed','completed','cancelled')),
 service_type text, location_lat double precision, location_lng double precision, location text, created_at timestamptz not null default now()
);
create table if not exists public.invoices (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 customer_id uuid references public.customers(id) on delete set null, appointment_id uuid references public.appointments(id) on delete set null,
 amount numeric(12,2) not null default 0 check(amount >= 0), status text not null default 'draft' check(status in ('draft','sent','paid','overdue')),
 description text, created_at timestamptz not null default now(), paid_at timestamptz, payment_method text, stripe_payment_intent_id text
);
create table if not exists public.messages_log (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 customer_id uuid references public.customers(id) on delete set null, type text not null, direction text not null,
 content text, transcribed_text text, provider_id text, created_at timestamptz not null default now()
);
create table if not exists public.reminders (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 appointment_id uuid references public.appointments(id) on delete cascade, customer_id uuid references public.customers(id) on delete cascade,
 type text not null, scheduled_at timestamptz not null, sent boolean not null default false, sent_at timestamptz
);
create table if not exists public.job_photos (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 appointment_id uuid references public.appointments(id) on delete cascade, photo_url text not null, type text not null check(type in ('before','after')), uploaded_at timestamptz not null default now()
);
create table if not exists public.reviews (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 customer_id uuid references public.customers(id) on delete set null, appointment_id uuid references public.appointments(id) on delete set null,
 requested_at timestamptz, review_link_clicked boolean not null default false, rating int check(rating between 1 and 5)
);
create table if not exists public.team_members (
 id uuid primary key default gen_random_uuid(), owner_id uuid not null references public.users(id) on delete cascade,
 name text not null, phone text, role text not null default 'Technician', status text not null default 'active', created_at timestamptz not null default now()
);

create index if not exists customers_user_idx on public.customers(user_id);
create index if not exists customers_phone_idx on public.customers(user_id,phone);
create index if not exists appointments_user_start_idx on public.appointments(user_id,start_time);
create index if not exists invoices_user_status_idx on public.invoices(user_id,status);
create index if not exists messages_user_created_idx on public.messages_log(user_id,created_at desc);

alter table public.users enable row level security;
alter table public.customers enable row level security;
alter table public.appointments enable row level security;
alter table public.invoices enable row level security;
alter table public.messages_log enable row level security;
alter table public.reminders enable row level security;
alter table public.job_photos enable row level security;
alter table public.reviews enable row level security;
alter table public.team_members enable row level security;

create policy if not exists "users_self" on public.users for all using (id=auth.uid()) with check (id=auth.uid());
create policy if not exists "customers_owner" on public.customers for all using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy if not exists "appointments_owner" on public.appointments for all using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy if not exists "invoices_owner" on public.invoices for all using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy if not exists "messages_owner" on public.messages_log for all using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy if not exists "reminders_owner" on public.reminders for all using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy if not exists "photos_owner" on public.job_photos for all using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy if not exists "reviews_owner" on public.reviews for all using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy if not exists "team_owner" on public.team_members for all using (owner_id=auth.uid()) with check (owner_id=auth.uid());

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.users(id,name,email,booking_slug) values (new.id, coalesce(new.raw_user_meta_data->>'name',''), new.email, 'business-' || substr(replace(new.id::text,'-',''),1,10))
  on conflict (id) do nothing;
  return new;
end; $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute procedure public.handle_new_user();

insert into storage.buckets(id,name,public) values ('job-photos','job-photos',false) on conflict (id) do nothing;


create table if not exists public.estimates (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 customer_id uuid references public.customers(id) on delete set null, appointment_id uuid references public.appointments(id) on delete set null,
 amount numeric(12,2) not null default 0 check(amount >= 0), status text not null default 'draft' check(status in ('draft','sent','approved','rejected','expired')),
 description text, valid_until date, created_at timestamptz not null default now(), approved_at timestamptz
);
create table if not exists public.audit_logs (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 action text not null, entity_type text, entity_id uuid, metadata jsonb not null default '{}'::jsonb, created_at timestamptz not null default now()
);
create index if not exists estimates_user_status_idx on public.estimates(user_id,status);
create index if not exists audit_user_created_idx on public.audit_logs(user_id,created_at desc);
alter table public.estimates enable row level security;
alter table public.audit_logs enable row level security;
create policy if not exists "estimates_owner" on public.estimates for all using (user_id=auth.uid()) with check (user_id=auth.uid());
create policy if not exists "audit_owner" on public.audit_logs for all using (user_id=auth.uid()) with check (user_id=auth.uid());
