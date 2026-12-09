-- =====================================================================
-- Edit a withdrawal (Withdraw → Roll / PC, Yards, Partial → Edit). ADMIN only.
--
-- Changes the withdrawal's own details in place: date, quantity, Withdrawal
-- No., customer, remarks (and width / length on Roll / PC). The item or roll
-- can't change — void it and enter it again for that. The ledger row moves
-- with it, so on-hand / remaining follow the new quantity. A reason is
-- required; the old and new values go to the audit log.
--
-- Run in the Supabase SQL editor. Safe to run more than once.
-- =====================================================================

create or replace function public.edit_withdrawal(
  p_id uuid, p_entry_date date, p_quantity numeric, p_reason text,
  p_withdrawal_no text default null, p_customer text default null, p_remarks text default null,
  p_width numeric default null, p_width_unit text default null, p_length numeric default null, p_length_unit text default null
) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_old withdrawals%rowtype;
  v_on_hand numeric;
begin
  if not public.is_admin() then raise exception 'Only ADMIN can edit withdrawals'; end if;
  if p_reason is null or btrim(p_reason) = '' then raise exception 'A reason is required'; end if;
  if p_quantity is null or p_quantity <= 0 then raise exception 'Quantity must be greater than 0'; end if;
  if p_entry_date is null then raise exception 'Date is required'; end if;

  select * into v_old from withdrawals where id = p_id for update;
  if not found then raise exception 'Withdrawal not found'; end if;
  if v_old.voided_at is not null then raise exception 'This withdrawal is voided'; end if;

  perform 1 from items where id = v_old.item_id for update;
  if p_quantity > v_old.quantity then
    select coalesce(sum(quantity), 0) into v_on_hand from inventory_transactions where item_id = v_old.item_id;
    if p_quantity - v_old.quantity > v_on_hand then
      raise exception 'Insufficient stock: % on hand, % more requested', v_on_hand, p_quantity - v_old.quantity;
    end if;
  end if;

  update withdrawals set
    entry_date = p_entry_date, quantity = p_quantity,
    withdrawal_no = nullif(btrim(p_withdrawal_no), ''), customer = nullif(btrim(p_customer), ''), remarks = p_remarks,
    width = p_width, width_unit = nullif(btrim(p_width_unit), ''), length = p_length, length_unit = nullif(btrim(p_length_unit), '')
  where id = p_id;

  update inventory_transactions set transaction_date = p_entry_date, quantity = -p_quantity, remarks = p_remarks
  where reference_type = 'withdrawals' and reference_id = p_id and transaction_type = 'WITHDRAWAL';

  insert into audit_logs (user_id, action, entity_type, entity_id, old_data, new_data)
  select auth.uid(), 'UPDATE', 'withdrawals', p_id, to_jsonb(v_old), to_jsonb(w) || jsonb_build_object('reason', p_reason)
  from withdrawals w where w.id = p_id;
end;
$$;

-- Yards ('yards') or Partial ('partial') roll withdrawal.
create or replace function public.edit_roll_withdrawal(
  p_kind text, p_id uuid, p_entry_date date, p_quantity numeric, p_reason text,
  p_withdrawal_no text default null, p_customer text default null, p_remarks text default null
) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_old jsonb;
  v_roll uuid;
  v_old_qty numeric;
  v_remaining numeric;
begin
  if not public.is_admin() then raise exception 'Only ADMIN can edit withdrawals'; end if;
  if p_reason is null or btrim(p_reason) = '' then raise exception 'A reason is required'; end if;
  if p_quantity is null or p_quantity <= 0 then raise exception 'Quantity must be greater than 0'; end if;
  if p_entry_date is null then raise exception 'Date is required'; end if;

  if p_kind = 'yards' then
    select to_jsonb(t), t.roll_id, -t.quantity into v_old, v_roll, v_old_qty
    from yards_transactions t where t.id = p_id and t.transaction_type = 'WITHDRAWAL' for update;
    if not found then raise exception 'Withdrawal not found'; end if;
    if exists (select 1 from yards_transactions where reversal_of = p_id) then raise exception 'This withdrawal is voided'; end if;
    perform 1 from yards_rolls where id = v_roll for update;
    select coalesce(sum(quantity), 0) into v_remaining from yards_transactions where roll_id = v_roll;
    if p_quantity - v_old_qty > v_remaining then
      raise exception 'Insufficient yards on this roll: % remaining, % more requested', v_remaining, p_quantity - v_old_qty;
    end if;
    update yards_transactions set
      transaction_date = p_entry_date, quantity = -p_quantity,
      withdrawal_no = nullif(btrim(p_withdrawal_no), ''), customer = nullif(btrim(p_customer), ''), remarks = p_remarks
    where id = p_id;
    insert into audit_logs (user_id, action, entity_type, entity_id, old_data, new_data)
    select auth.uid(), 'UPDATE', 'yards_transactions', p_id, v_old, to_jsonb(t) || jsonb_build_object('reason', p_reason)
    from yards_transactions t where t.id = p_id;

  elsif p_kind = 'partial' then
    select to_jsonb(t), t.partial_roll_id, -t.quantity into v_old, v_roll, v_old_qty
    from partial_roll_transactions t where t.id = p_id and t.transaction_type = 'WITHDRAWAL' for update;
    if not found then raise exception 'Withdrawal not found'; end if;
    if exists (select 1 from partial_roll_transactions where reversal_of = p_id) then raise exception 'This withdrawal is voided'; end if;
    perform 1 from partial_rolls where id = v_roll for update;
    select coalesce(sum(quantity), 0) into v_remaining from partial_roll_transactions where partial_roll_id = v_roll;
    if p_quantity - v_old_qty > v_remaining then
      raise exception 'Insufficient quantity on this partial roll: % remaining, % more requested', v_remaining, p_quantity - v_old_qty;
    end if;
    update partial_roll_transactions set
      transaction_date = p_entry_date, quantity = -p_quantity,
      withdrawal_no = nullif(btrim(p_withdrawal_no), ''), customer = nullif(btrim(p_customer), ''), remarks = p_remarks
    where id = p_id;
    insert into audit_logs (user_id, action, entity_type, entity_id, old_data, new_data)
    select auth.uid(), 'UPDATE', 'partial_roll_transactions', p_id, v_old, to_jsonb(t) || jsonb_build_object('reason', p_reason)
    from partial_roll_transactions t where t.id = p_id;

  else
    raise exception 'Unknown kind %', p_kind;
  end if;
end;
$$;

revoke execute on function public.edit_withdrawal, public.edit_roll_withdrawal from anon, public;
grant execute on function public.edit_withdrawal, public.edit_roll_withdrawal to authenticated;
