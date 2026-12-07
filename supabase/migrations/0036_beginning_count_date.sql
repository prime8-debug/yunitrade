-- =====================================================================
-- Beginning Inventory is dated on the count date, not the day it's typed in.
--
-- The yearly count was 2026-12-01, but Beginning quantities typed into the
-- Beginning tab were dated the day they were entered (e.g. 2026-12-07). The
-- ledger runs in date order, so withdrawals dated 12/01–12/06 came before the
-- Beginning and the Withdraw tab showed negative Ending Bal.
--
-- 1. Saves the count date as app setting beginning_count_date; the Beginning
--    tab now posts new entries and adjustments on that date.
-- 2. Moves Beginning entries and Beginning adjustments already entered after
--    the count date back to it (with any voids of them, so they still cancel).
--    On-hand totals don't change, only the order of the history.
--
-- Run in the Supabase SQL editor. Safe to run more than once.
-- =====================================================================

insert into public.app_settings (key, value, updated_at)
values ('beginning_count_date', '2026-12-01', now())
on conflict (key) do nothing;

do $$
declare
  v_count date := (select value::date from public.app_settings where key = 'beginning_count_date');
begin
  -- Beginning entries and adjustments dated after the count date.
  create temp table moved on commit drop as
  select t.id
  from public.inventory_transactions t
  where t.transaction_date > v_count
    and t.transaction_type <> 'REVERSAL'
    and (t.transaction_type = 'BEGINNING' or t.reference_type = 'beginning_adjustments');

  -- Their voids move with them.
  insert into moved
  select r.id from public.inventory_transactions r
  where r.reversal_of in (select id from moved) and r.transaction_date > v_count;

  update public.inventory_transactions set transaction_date = v_count where id in (select id from moved);

  update public.beginning_inventory set entry_date = v_count where entry_date > v_count;
end $$;
