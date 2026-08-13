-- v9 production hardening
alter table public.users add column if not exists stripe_customer_id text;
create unique index if not exists users_stripe_customer_uidx on public.users(stripe_customer_id) where stripe_customer_id is not null;
create index if not exists customers_user_name_idx on public.customers(user_id,name);
create index if not exists invoices_user_status_created_idx on public.invoices(user_id,status,created_at desc);
create index if not exists appointments_user_start_idx on public.appointments(user_id,start_time);
