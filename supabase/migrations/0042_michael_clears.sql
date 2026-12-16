-- =====================================================================
-- Cleared rows of Michael's sheet (Sales Orders → Michael's Sheet → Clear).
--
-- An ADMIN can clear an order from WITHDRAWAL MICHAEL that shouldn't be
-- withdrawn in the app: it moves to the "Cleared" list and neither the page
-- nor the automatic job posts it. Undo deletes the row.
--
-- sheet_quantity is the sheet's total when it was cleared. If that total
-- changes later, the order comes back for review and still isn't posted.
--
-- Run in the Supabase SQL editor, then redeploy the auto-withdrawals
-- function. Safe to run more than once.
-- =====================================================================

create table if not exists public.michael_clears (
  clear_key       text primary key,   -- order | item code | width | length
  withdrawal_no   text,
  item_code       text not null,
  sheet_quantity  numeric not null default 0,
  note            text,
  cleared_by      uuid references public.profiles (id) default auth.uid(),
  cleared_at      timestamptz not null default now()
);

alter table public.michael_clears enable row level security;

drop policy if exists "michael_clears: admin read" on public.michael_clears;
create policy "michael_clears: admin read" on public.michael_clears
  for select to authenticated using (public.is_admin());

drop policy if exists "michael_clears: admin insert" on public.michael_clears;
create policy "michael_clears: admin insert" on public.michael_clears
  for insert to authenticated with check (public.is_admin());

drop policy if exists "michael_clears: admin update" on public.michael_clears;
create policy "michael_clears: admin update" on public.michael_clears
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "michael_clears: admin delete" on public.michael_clears;
create policy "michael_clears: admin delete" on public.michael_clears
  for delete to authenticated using (public.is_admin());
