-- =====================================================================
-- Automatic withdrawals from the warehouse's own log, the WITHDRAWAL
-- MICHAEL sheet (Sales Orders → Michael's Sheet). Only item codes on the
-- ITEMCODE MICHAEL tab (column A) are handled; from his start date the
-- Sales Orders automation skips them.
--
-- Michael logs each roll as its own row, so rows for one order, item and
-- size are added up and only what isn't withdrawn yet is posted. The
-- p_expected check stops the same rows posting twice (the job and a
-- person at the same time, or two runs).
--
-- Run in the Supabase SQL editor, then redeploy the auto-withdrawals
-- function. Safe to run more than once.
-- =====================================================================

-- Which job a run belongs to: 'sales' or 'michael'.
alter table public.auto_withdrawal_runs add column if not exists source text not null default 'sales';
create index if not exists auto_withdrawal_runs_source_idx on public.auto_withdrawal_runs (source, ran_at desc);

create index if not exists withdrawals_no_item_idx on public.withdrawals (upper(btrim(withdrawal_no)), item_id);

create or replace function public.post_michael_withdrawal(
  p_item_id uuid, p_quantity numeric, p_expected numeric, p_entry_date date, p_withdrawal_no text,
  p_customer text default null, p_remarks text default null,
  p_width numeric default null, p_width_unit text default null, p_length numeric default null, p_length_unit text default null
) returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  v_id uuid;
  v_on_hand numeric;
  v_posted numeric;
begin
  if auth.uid() is not null and not public.is_active_user() then raise exception 'Not authorized'; end if;
  if p_withdrawal_no is null or btrim(p_withdrawal_no) = '' then raise exception 'Sales Order No. or Withdrawal No. is required'; end if;
  if p_quantity is null or p_quantity <= 0 then raise exception 'Quantity must be more than 0'; end if;

  -- One post at a time per item, so the check below and the insert can't interleave.
  perform 1 from items where id = p_item_id for update;
  if not found then raise exception 'Item not found'; end if;

  select coalesce(sum(quantity), 0) into v_posted from withdrawals
  where item_id = p_item_id and voided_at is null
    and upper(btrim(withdrawal_no)) = upper(btrim(p_withdrawal_no))
    and width is not distinct from p_width and length is not distinct from p_length;
  if v_posted <> coalesce(p_expected, 0) then
    raise exception 'Already withdrawn: % (% posted)', p_withdrawal_no, v_posted;
  end if;

  select coalesce(sum(quantity), 0) into v_on_hand from inventory_transactions where item_id = p_item_id;
  if p_quantity > v_on_hand then
    raise exception 'Insufficient stock: % on hand, % requested', v_on_hand, p_quantity;
  end if;

  insert into withdrawals (entry_date, item_id, quantity, withdrawal_no, customer, remarks, width, width_unit, length, length_unit, created_by)
  values (p_entry_date, p_item_id, p_quantity, btrim(p_withdrawal_no), p_customer, p_remarks, p_width, p_width_unit, p_length, p_length_unit, auth.uid())
  returning id into v_id;

  insert into inventory_transactions (transaction_date, transaction_type, item_id, quantity, reference_type, reference_id, remarks, created_by)
  values (p_entry_date, 'WITHDRAWAL', p_item_id, -p_quantity, 'withdrawals', v_id, p_remarks, auth.uid());

  insert into audit_logs (user_id, action, entity_type, entity_id, new_data)
  select auth.uid(), 'CREATE', 'withdrawals', v_id, to_jsonb(w) from withdrawals w where w.id = v_id;

  return v_id;
end;
$$;

revoke execute on function public.post_michael_withdrawal from anon, public;
grant execute on function public.post_michael_withdrawal to authenticated, service_role;
