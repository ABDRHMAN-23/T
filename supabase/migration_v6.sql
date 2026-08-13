alter table public.estimates add column if not exists public_token text;
create unique index if not exists estimates_public_token_uidx on public.estimates(public_token) where public_token is not null;
create index if not exists appointments_customer_start_idx on public.appointments(user_id,customer_id,start_time desc);
create index if not exists invoices_customer_created_idx on public.invoices(user_id,customer_id,created_at desc);
create index if not exists reminders_due_idx on public.reminders(user_id,scheduled_at) where sent=false;
