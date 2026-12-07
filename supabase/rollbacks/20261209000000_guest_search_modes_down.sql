-- ============================================================================
-- Guest Requests — ROLLBACK for 20261209000000_guest_search_modes.sql
-- ============================================================================
-- Removes ONLY the object created by the search-modes migration:
--   * public.guest_search_library_mode(text, text, integer, integer)
--
-- Safe to run while the live system is serving traffic. Nothing pre-existing
-- depends on it.
--
-- It does NOT touch: r2_files, guest_media_flags, guest_settings,
-- guest_sessions, guest_requests, guest_search_settings, guest_search_library,
-- guest_search_media, any policy, any publication, any extension, or any
-- pre-existing function.
--
-- IMPORTANT — redeploy guest-request first. A guest-request build that sends a
-- media mode calls guest_search_library_mode(); once this rollback has run,
-- that call fails and guest search returns 500. Roll the function back to the
-- revision that calls guest_search_library() as part of the same change.
--
-- Usage (local):  psql "$LOCAL_DB_URL" -f supabase/rollbacks/20261209000000_guest_search_modes_down.sql
-- ============================================================================

SET lock_timeout = '3s';
SET statement_timeout = '30s';

DROP FUNCTION IF EXISTS public.guest_search_library_mode(text, text, integer, integer);