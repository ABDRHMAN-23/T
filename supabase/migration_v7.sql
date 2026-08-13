-- v7 operational finance
create table if not exists public.expenses (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.users(id) on delete cascade,
 amount numeric(12,2) not null check(amount > 0), description text not null, category text not null default 'general',
 expense_date date not null default current_date, notes text, created_at timestamptz not null default now()
);
create index if not exists expenses_user_date_idx on public.expenses(user_id,expense_date desc);
create index if not exists expenses_user_category_idx on public.expenses(user_id,category);
alter table public.expenses enable row level security;
drop policy if exists "expenses_owner" on public.expenses;
create policy "expenses_owner" on public.expenses for all using (user_id=auth.uid()) with check (user_id=auth.uid());
