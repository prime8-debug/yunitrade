-- =====================================================================
-- Cleared sales orders (Sales Orders → Apply Withdrawals → Clear).
--
-- An ADMIN can clear a sales order line that was settled another way (e.g.
-- the warehouse joined rolls from Yards Stock): it moves to the "Cleared"
-- list and neither Apply Withdrawals nor the automatic job posts it.
-- Undo deletes the row. Keyed by the sheet's Job Order and Item ID.
--
-- Run in the Supabase SQL editor, then redeploy the auto-withdrawals
-- function. Safe to run more than once.
-- =====================================================================

create table if not exists public.sales_order_clears (
  job_order   text not null,
  item_id     text not null,   -- the Sales Order sheet's Item ID, e.g. TM_BLK
  note        text,
  cleared_by  uuid references public.profiles (id) default auth.uid(),
  cleared_at  timestamptz not null default now(),
  primary key (job_order, item_id)
);

alter table public.sales_order_clears enable row level security;

drop policy if exists "sales_order_clears: admin read" on public.sales_order_clears;
create policy "sales_order_clears: admin read" on public.sales_order_clears
  for select to authenticated using (public.is_admin());

drop policy if exists "sales_order_clears: admin insert" on public.sales_order_clears;
create policy "sales_order_clears: admin insert" on public.sales_order_clears
  for insert to authenticated with check (public.is_admin());

drop policy if exists "sales_order_clears: admin delete" on public.sales_order_clears;
create policy "sales_order_clears: admin delete" on public.sales_order_clears
  for delete to authenticated using (public.is_admin());
