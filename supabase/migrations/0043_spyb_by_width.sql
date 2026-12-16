-- =====================================================================
-- SPYB by roll width.
--
-- Michael types plain SPYB for all three widths. The automation now picks
-- the item from the width (0.915 → SPYB_36, 1.07 → SPYB, 1.22 → SPYB_48).
-- This moves the withdrawals it already posted under SPYB to the right item:
-- the withdrawal and its stock ledger row, so on hand follows.
--
-- Only automatic withdrawals from Michael's sheet, from Dec 1, 2026 on,
-- that aren't voided. Dates, quantities and Verify marks stay as they are.
--
-- Redeploy the auto-withdrawals function FIRST, then run this in the
-- Supabase SQL editor. Safe to run more than once.
-- =====================================================================

do $$
declare
  v_spyb uuid;
  v_target uuid;
  v_left numeric;
  v_moved int := 0;
  r record;
  m record;
begin
  select id into v_spyb from items where upper(btrim(item_code)) = 'SPYB';
  if v_spyb is null then raise exception 'Item SPYB not found'; end if;

  for m in select * from (values ('SPYB_36', 0.915), ('SPYB_48', 1.22)) as t(code, width) loop
    select id into v_target from items where upper(btrim(item_code)) = m.code;
    if v_target is null then raise exception 'Item % not found', m.code; end if;

    -- Same lock as posting a withdrawal, so the job can't post in between.
    perform 1 from items where id in (v_spyb, v_target) order by id for update;

    for r in
      select * from withdrawals
      where item_id = v_spyb and voided_at is null and width = m.width
        and entry_date >= date '2026-12-01' and remarks like 'Auto from Withdrawal Michael%'
    loop
      update inventory_transactions set item_id = v_target
      where reference_type = 'withdrawals' and reference_id = r.id and item_id = v_spyb;
      if not found then raise exception 'No ledger row for withdrawal %', r.withdrawal_no; end if;

      update withdrawals set item_id = v_target where id = r.id;

      insert into audit_logs (user_id, action, entity_type, entity_id, old_data, new_data)
      select auth.uid(), 'UPDATE', 'withdrawals', r.id, to_jsonb(r), to_jsonb(w) from withdrawals w where w.id = r.id;
      v_moved := v_moved + 1;
    end loop;

    select coalesce(sum(quantity), 0) into v_left from inventory_transactions where item_id = v_target;
    if v_left < 0 then
      raise exception '% would go to % on hand, so nothing was moved. Correct its beginning count first.', m.code, v_left;
    end if;
  end loop;

  raise notice 'Moved % withdrawals', v_moved;
end $$;

-- What you should see afterwards.
select item_code, beginning, received, withdrawn, on_hand
from public.current_stock where item_code in ('SPYB', 'SPYB_36', 'SPYB_48') order by item_code;
