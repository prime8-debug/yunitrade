-- =====================================================================
-- Sales orders short of the ordered size are covered by splitting a wider
-- roll of the same product, e.g. a sales order for 1 × 3431-EGP-YEL-24
-- with none on hand: 1 × 3431-EGP-YEL-48 is split into 2 × 24, one goes
-- to the customer under the Job Order, the other into stock.
--
-- Used by Sales Orders → Apply Withdrawals and by the auto-withdrawals
-- function (service role, no signed-in user).
--
-- Run in the Supabase SQL editor, then redeploy the auto-withdrawals
-- function. Safe to run more than once.
-- =====================================================================

-- 1. post_split_withdrawal: also allow the service role (the automation),
--    which has no signed-in user. Everyone else still needs an active
--    account, and anon still can't execute it (0011 revoked that).
do $$
declare
  v_def text;
  v_old constant text := 'if not public.is_active_user() then raise exception ''Not authorized''; end if;';
  v_new constant text := 'if not (public.is_active_user() or coalesce(auth.role(), '''') = ''service_role'') then raise exception ''Not authorized''; end if;';
begin
  v_def := pg_get_functiondef('public.post_split_withdrawal(uuid, uuid, numeric, numeric, date, text, text, text, text)'::regprocedure);
  if position(v_old in v_def) > 0 then
    execute replace(v_def, v_old, v_new);
  elsif position(v_new in v_def) = 0 then
    raise exception 'post_split_withdrawal does not have the expected authorization check; update it by hand';
  end if;
end $$;

-- 2. The sales-order version: the same "already withdrawn" guard as
--    post_sales_order_withdrawal, then the split. The Job Order is the
--    Withdrawal No., so the automation sees the order as done afterwards.
create or replace function public.post_sales_order_split(
  p_source_item_id uuid,
  p_output_item_id uuid,
  p_source_quantity numeric,
  p_customer_quantity numeric,
  p_entry_date date,
  p_job_order text,
  p_customer text default null,
  p_remarks text default null
) returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  v_lock_id uuid;
begin
  if auth.uid() is not null and not public.is_active_user() then raise exception 'Not authorized'; end if;
  if auth.uid() is null and coalesce(auth.role(), '') <> 'service_role' then raise exception 'Not authorized'; end if;
  if p_job_order is null or btrim(p_job_order) = '' then raise exception 'Job order is required'; end if;

  -- Same lock order as post_split_withdrawal, so the two can't deadlock.
  for v_lock_id in
    select id from public.items where id in (p_source_item_id, p_output_item_id) order by id for update
  loop
    null;
  end loop;

  if exists (
    select 1 from public.withdrawals
    where item_id = p_output_item_id and voided_at is null
      and upper(btrim(withdrawal_no)) = upper(btrim(p_job_order))
  ) then
    raise exception 'Already withdrawn: %', p_job_order;
  end if;

  return public.post_split_withdrawal(
    p_source_item_id, p_output_item_id, p_source_quantity, p_customer_quantity,
    p_entry_date, p_customer, p_job_order, p_remarks, null
  );
end;
$$;

revoke execute on function public.post_sales_order_split from anon, public;
grant execute on function public.post_sales_order_split to authenticated, service_role;
