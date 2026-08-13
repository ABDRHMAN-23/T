-- v10 operational hardening
alter table public.users add column if not exists stripe_customer_id text;
create unique index if not exists users_stripe_customer_uidx on public.users(stripe_customer_id) where stripe_customer_id is not null;
create index if not exists reminders_customer_scheduled_idx on public.reminders(user_id,customer_id,scheduled_at) where sent=false;
create index if not exists appointments_user_customer_status_idx on public.appointments(user_id,customer_id,status,start_time desc);
create index if not exists invoices_user_customer_status_idx on public.invoices(user_id,customer_id,status,created_at desc);
create index if not exists expenses_user_date_category_idx on public.expenses(user_id,expense_date desc,category);
