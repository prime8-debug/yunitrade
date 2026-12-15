-- =====================================================================
-- Stocks → item Details: Supplier.
--
-- Run after 0040 in the Supabase SQL editor. Safe to run more than once.
-- =====================================================================

alter table public.items add column if not exists supplier text;

-- Let the app see the new column right away.
notify pgrst, 'reload schema';
