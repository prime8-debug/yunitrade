-- =====================================================================
-- Edit a Received entry (Received → Recent entries → Edit). ADMIN only.
--
-- Date, quantity, MRR No., supplier, description, size and remarks can
-- change; the item can't (void it and enter it again). The stock ledger
-- row follows, so on hand changes by the difference. Lowering the
-- quantity can't take stock below zero. Every edit is in the audit log
-- with its reason.
--
-- Run in the Supabase SQL editor. Safe to run more than once.
-- =====================================================================

create or replace function public.edit_receipt(
  p_id uuid, p_entry_date date, p_quantity numeric, p_reason text,
  p_mrr_no text default null, p_supplier text default null, p_remarks text default null, p_description text default null,
  p_width numeric default null, p_width_unit text default null, p_length numeric default null, p_length_unit text default null
) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_old receipts%rowtype;
  v_txn inventory_transactions%rowtype;
  v_on_hand numeric;
begin
  if not public.is_admin() then raise exception 'Only ADMIN can edit received entries'; end if;
  if p_reason is null or btrim(p_reason) = '' then raise exception 'A reason is required'; end if;
  if p_quantity is null or p_quantity <= 0 then raise exception 'Quantity must be greater than 0'; end if;
  if p_entry_date is null then raise exception 'Date is required'; end if;

  select * into v_old from receipts where id = p_id for update;
  if not found then raise exception 'Received entry not found'; end if;
  if v_old.voided_at is not null then raise exception 'This entry is voided'; end if;

  perform 1 from items where id = v_old.item_id for update;
  select * into v_txn from inventory_transactions
  where reference_type = 'receipts' and reference_id = p_id and transaction_type = 'RECEIVED' and reversal_of is null;
  if not found then raise exception 'Ledger entry not found'; end if;
  if not public.in_stock_year(v_txn.transaction_date, v_txn.created_at) then
    raise exception 'This entry belongs to a closed year and can''t be edited';
  end if;

  if p_quantity < v_old.quantity then
    select coalesce(sum(quantity), 0) into v_on_hand from inventory_transactions where item_id = v_old.item_id;
    if v_on_hand - (v_old.quantity - p_quantity) < 0 then
      raise exception 'Stock would go negative: % on hand, % less received', v_on_hand, v_old.quantity - p_quantity;
    end if;
  end if;

  update receipts set
    entry_date = p_entry_date, quantity = p_quantity,
    mrr_no = nullif(btrim(p_mrr_no), ''), supplier = nullif(btrim(p_supplier), ''),
    remarks = nullif(btrim(p_remarks), ''), description = nullif(btrim(p_description), ''),
    width = p_width, width_unit = nullif(btrim(p_width_unit), ''), length = p_length, length_unit = nullif(btrim(p_length_unit), '')
  where id = p_id;

  update inventory_transactions set transaction_date = p_entry_date, quantity = p_quantity, remarks = nullif(btrim(p_remarks), '')
  where id = v_txn.id;

  insert into audit_logs (user_id, action, entity_type, entity_id, old_data, new_data)
  select auth.uid(), 'UPDATE', 'receipts', p_id, to_jsonb(v_old), to_jsonb(r) || jsonb_build_object('reason', p_reason)
  from receipts r where r.id = p_id;
end;
$$;

revoke execute on function public.edit_receipt from anon, public;
grant execute on function public.edit_receipt to authenticated;
