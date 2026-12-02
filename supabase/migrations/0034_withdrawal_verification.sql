-- =====================================================================
-- Withdrawal verification: the encoder checks each withdrawal (automatic
-- or typed by hand) against its physical withdrawal slip.
--
--   unchecked  nobody has compared it with the slip yet (default)
--   verified   the slip matches: item code, quantity, Job Order, customer
--   mismatch   the slip doesn't match; check_note says what's wrong
--
-- Checking never changes the withdrawal itself, so it can't affect stock.
-- Any active account can mark an unchecked withdrawal; changing one that
-- is already checked (including undoing it) is ADMIN only.
--
-- Run in the Supabase SQL editor. Safe to run more than once.
-- =====================================================================

alter table public.withdrawals add column if not exists check_status text not null default 'unchecked';
alter table public.withdrawals add column if not exists checked_by uuid references public.profiles (id);
alter table public.withdrawals add column if not exists checked_at timestamptz;
alter table public.withdrawals add column if not exists check_note text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'withdrawals_check_status_check') then
    alter table public.withdrawals add constraint withdrawals_check_status_check
      check (check_status in ('unchecked', 'verified', 'mismatch'));
  end if;
end $$;

create index if not exists withdrawals_check_status_idx on public.withdrawals (check_status) where voided_at is null;

-- Marks one or more withdrawals. p_note is required for 'mismatch'.
create or replace function public.set_withdrawal_check(
  p_ids uuid[],
  p_status text,
  p_note text default null
) returns integer
language plpgsql security definer set search_path = public
as $$
declare
  v_count integer;
begin
  if not public.is_active_user() then raise exception 'Not authorized'; end if;
  if p_status not in ('unchecked', 'verified', 'mismatch') then raise exception 'Unknown check status %', p_status; end if;
  if p_status = 'mismatch' and nullif(btrim(p_note), '') is null then
    raise exception 'Say what doesn''t match the withdrawal slip';
  end if;
  if coalesce(array_length(p_ids, 1), 0) = 0 then return 0; end if;

  if not public.is_admin() and exists (
    select 1 from withdrawals where id = any (p_ids) and check_status <> 'unchecked'
  ) then
    raise exception 'Already checked — only ADMIN can change a checked withdrawal';
  end if;

  update withdrawals set
    check_status = p_status,
    checked_by = case when p_status = 'unchecked' then null else auth.uid() end,
    checked_at = case when p_status = 'unchecked' then null else now() end,
    check_note = case when p_status = 'mismatch' then btrim(p_note) else null end
  where id = any (p_ids);
  get diagnostics v_count = row_count;

  insert into audit_logs (user_id, action, entity_type, entity_id, new_data)
  select auth.uid(), 'CHECK', 'withdrawals', id, jsonb_build_object('check_status', p_status, 'check_note', p_note)
  from unnest(p_ids) as id;

  return v_count;
end;
$$;

revoke execute on function public.set_withdrawal_check from anon, public;
grant execute on function public.set_withdrawal_check to authenticated;
