-- =====================================================================
-- Stocks → click an item: Details beside its history.
--
-- Free-text notes about the item itself, typed in by an ADMIN. Remarks is
-- the existing items.remarks (also on Items and Beginning Inventory).
-- The items policies already cover these: active users read, ADMIN edits.
--
-- Run in the Supabase SQL editor. Safe to run more than once.
-- =====================================================================

alter table public.items add column if not exists gsm text;
alter table public.items add column if not exists thickness text;
alter table public.items add column if not exists special_traits text;
alter table public.items add column if not exists agent text;
alter table public.items add column if not exists customer text;

-- Let the app see the new columns right away.
notify pgrst, 'reload schema';
