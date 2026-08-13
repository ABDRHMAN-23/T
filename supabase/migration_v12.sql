alter table public.invoices add column if not exists currency text not null default 'USD';
alter table public.customers add column if not exists preferred_currency text;
create index if not exists customers_user_email_idx on public.customers(user_id,email);
