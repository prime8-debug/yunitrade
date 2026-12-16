-- =====================================================================
-- Michael's sheet, row by row.
--
-- 1. Each row of WITHDRAWAL MICHAEL is its own withdrawal. Ones already
--    posted as a total are split on the job's next run, keeping the same
--    stock, Withdrawal No., customer and Verify mark.
-- 2. A withdrawal whose row is gone from the sheet for 15 minutes is
--    voided, so its stock comes back.
--
-- Run in the Supabase SQL editor FIRST, then redeploy the
-- auto-withdrawals function. Safe to run more than once.
-- =====================================================================

-- When the job first saw that this withdrawal's row is gone from the sheet.
alter table public.withdrawals add column if not exists sheet_missing_since timestamptz;

create or replace function public.void_michael_withdrawal(p_id uuid, p_reason text)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_old withdrawals%rowtype;
  v_txn inventory_transactions%rowtype;
begin
  if auth.uid() is not null and not public.is_admin() then raise exception 'Only ADMIN can void records'; end if;

  select * into v_old from withdrawals where id = p_id for update;
  if not found then raise exception 'Withdrawal not found'; end if;
  if v_old.voided_at is not null then return; end if;
  if coalesce(v_old.remarks, '') not like 'Auto from Withdrawal Michael%' then raise exception 'Not from Michael''s sheet'; end if;
  if v_old.check_status = 'verified' then raise exception 'Already Verified'; end if;

  perform 1 from items where id = v_old.item_id for update;
  select * into v_txn from inventory_transactions
  where reference_type = 'withdrawals' and reference_id = p_id and reversal_of is null;
  if not found then raise exception 'Ledger entry not found'; end if;

  insert into inventory_transactions (transaction_type, item_id, quantity, reference_type, reference_id, reversal_of, remarks, created_by)
  values ('REVERSAL', v_txn.item_id, -v_txn.quantity, 'withdrawals', p_id, v_txn.id, p_reason, auth.uid());

  update withdrawals set voided_at = now(), voided_by = auth.uid() where id = p_id;

  insert into audit_logs (user_id, action, entity_type, entity_id, new_data)
  values (auth.uid(), 'VOID', 'withdrawals', p_id, jsonb_build_object('reason', p_reason));
end;
$$;

revoke execute on function public.void_michael_withdrawal from anon, public;
grant execute on function public.void_michael_withdrawal to authenticated, service_role;

-- p_parts: [{quantity, entry_date, remarks}, …], adding up to the withdrawal's quantity.
create or replace function public.split_michael_withdrawal(p_id uuid, p_parts jsonb)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_old withdrawals%rowtype;
  v_txn inventory_transactions%rowtype;
  v_part record;
  v_id uuid;
begin
  if auth.uid() is not null and not public.is_admin() then raise exception 'Only ADMIN can split withdrawals'; end if;

  select * into v_old from withdrawals where id = p_id for update;
  if not found then raise exception 'Withdrawal not found'; end if;
  if v_old.voided_at is not null then raise exception 'This withdrawal is voided'; end if;
  if coalesce(v_old.remarks, '') not like 'Auto from Withdrawal Michael%' then raise exception 'Not from Michael''s sheet'; end if;
  if jsonb_array_length(p_parts) < 2
     or exists (select 1 from jsonb_array_elements(p_parts) p where (p ->> 'quantity')::numeric <= 0)
     or (select sum((p ->> 'quantity')::numeric) from jsonb_array_elements(p_parts) p) <> v_old.quantity then
    raise exception 'The rows don''t add up to %', v_old.quantity;
  end if;

  perform 1 from items where id = v_old.item_id for update;
  select * into v_txn from inventory_transactions
  where reference_type = 'withdrawals' and reference_id = p_id and reversal_of is null;
  if not found then raise exception 'Ledger entry not found'; end if;

  for v_part in
    select n, (p ->> 'quantity')::numeric as quantity, (p ->> 'entry_date')::date as entry_date, p ->> 'remarks' as remarks
    from jsonb_array_elements(p_parts) with ordinality as t(p, n) order by n
  loop
    if v_part.n = 1 then
      v_id := p_id;
      update withdrawals set quantity = v_part.quantity, entry_date = v_part.entry_date, remarks = v_part.remarks where id = p_id;
      update inventory_transactions set quantity = -v_part.quantity, transaction_date = v_part.entry_date, remarks = v_part.remarks where id = v_txn.id;
    else
      -- A moment apart, so the running balance keeps the sheet's order.
      insert into withdrawals (entry_date, item_id, quantity, withdrawal_no, customer, description, remarks, width, width_unit, length, length_unit,
                               check_status, checked_by, checked_at, check_note, created_by, created_at)
      values (v_part.entry_date, v_old.item_id, v_part.quantity, v_old.withdrawal_no, v_old.customer, v_old.description, v_part.remarks,
              v_old.width, v_old.width_unit, v_old.length, v_old.length_unit,
              v_old.check_status, v_old.checked_by, v_old.checked_at, v_old.check_note, v_old.created_by, v_old.created_at + (v_part.n - 1) * interval '1 millisecond')
      returning id into v_id;
      insert into inventory_transactions (transaction_date, transaction_type, item_id, quantity, reference_type, reference_id, remarks, created_by, created_at)
      values (v_part.entry_date, 'WITHDRAWAL', v_old.item_id, -v_part.quantity, 'withdrawals', v_id, v_part.remarks, v_txn.created_by, v_txn.created_at + (v_part.n - 1) * interval '1 millisecond');
    end if;
    insert into audit_logs (user_id, action, entity_type, entity_id, old_data, new_data)
    select auth.uid(), 'SPLIT', 'withdrawals', v_id, to_jsonb(v_old), to_jsonb(w) from withdrawals w where w.id = v_id;
  end loop;
end;
$$;

revoke execute on function public.split_michael_withdrawal from anon, public;
grant execute on function public.split_michael_withdrawal to authenticated, service_role;
