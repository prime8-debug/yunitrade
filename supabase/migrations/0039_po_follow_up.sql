-- =====================================================================
-- Purchase Orders → Orders: 30-day follow-up alert.
--
-- An order still open (not Received or Cancelled) 30 days after its PO
-- Date is flagged for follow-up. Following up stores a remark and the
-- date; the alert comes back 30 days after the last follow-up if the
-- order is still open.
--
-- Run after 0030. Safe to run more than once.
-- =====================================================================

alter table public.purchase_orders add column if not exists follow_up_remarks text;
alter table public.purchase_orders add column if not exists followed_up_on date;
