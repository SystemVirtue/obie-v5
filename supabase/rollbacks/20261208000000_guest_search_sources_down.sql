-- ============================================================================
-- Guest Requests — ROLLBACK for 20261208000000_guest_search_sources.sql
-- ============================================================================
-- Removes ONLY the objects created by the search-sources migration:
--   * public.guest_search_library(text, boolean, integer, integer)
--   * public.guest_search_settings
--
-- Safe to run while the live system is serving traffic. Nothing pre-existing
-- depends on either object.
--
-- It does NOT touch: r2_files, guest_media_flags, guest_settings,
-- guest_sessions, guest_requests, guest_search_media, any policy, any
-- publication, any extension, or any pre-existing function.
--
-- IMPORTANT — redeploy guest-request first. The deployed edge function calls
-- guest_search_library(); once this rollback has run, that call fails and guest
-- search returns 500. Roll the function back to the revision that calls
-- guest_search_media() as part of the same change.
--
-- Usage (local):  psql "$LOCAL_DB_URL" -f supabase/rollbacks/20261208000000_guest_search_sources_down.sql
-- Usage (prod):   run manually, at a quiet time, AFTER redeploying the previous
--                 guest-request revision.
-- ============================================================================

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- Function first (it is independent of the table, but keep the order obvious).
DROP FUNCTION IF EXISTS public.guest_search_library(text, boolean, integer, integer);

-- Then the table.
DROP TABLE IF EXISTS public.guest_search_settings;

-- guest_search_media is intentionally left alone: it belongs to
-- 20260524000000_guest_requests.sql and is removed by that migration's own
-- rollback. Leaving it in place means search still works after this rollback
-- once the older function revision is redeployed.
