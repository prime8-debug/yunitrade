-- =====================================================================
-- Shipment of each withdrawal (like FH26004): column E of the WITHDRAWAL
-- MICHAEL sheet. Shown in Withdraw → Roll / PC and Verify.
--
-- The auto-withdrawals job fills it in, also on withdrawals it already
-- posted. Withdrawals typed by hand have none unless they match a row.
--
-- Run in the Supabase SQL editor, then redeploy the auto-withdrawals
-- function. Safe to run more than once.
-- =====================================================================

alter table public.withdrawals add column if not exists shipment text;
