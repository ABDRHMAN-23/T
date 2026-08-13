-- v13 UI/data compatibility
alter table public.customers add column if not exists preferred_currency text;
alter table public.invoices add column if not exists currency text not null default 'USD';
create index if not exists customers_email_idx on public.customers(user_id,email);
