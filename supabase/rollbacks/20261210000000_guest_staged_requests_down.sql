-- ============================================================================
-- Guest Requests — ROLLBACK for 20261210000000_guest_staged_requests.sql
-- ============================================================================
-- Removes ONLY the objects created by the staged-requests migration:
--   * public.guest_my_requests(uuid, uuid)
--   * public.guest_promote_staged(uuid)
--   * public.guest_set_display_name(uuid, uuid, text)
--   * public.guest_stage_request(uuid, uuid, uuid, text, text, text, text,
--                                integer, text, text, jsonb)
--   * public.guest_unstage_request(uuid, uuid, uuid)
--   * public.guest_staged_requests
--   * public.guest_profiles
--
-- Safe to run while the live system is serving traffic. Nothing pre-existing
-- depends on it.
--
-- It does NOT touch: queue, players, guest_settings, guest_sessions,
-- guest_requests, guest_search_*, r2_files, guest_media_flags, any policy, any
-- publication, any extension, or any pre-existing function.
--
-- IMPORTANT — redeploy guest-request FIRST. A guest-request build that handles
-- action=name|mine|unstage, or that stages an over-limit request instead of
-- refusing it, calls these functions. Once this rollback has run those calls
-- fail and the guest kiosk shows server_error. Roll the function back to the
-- revision that only services session|search|request|status as part of the
-- same change. A resident staged row would also be lost here, so the rollback
-- is a deliberate "abandon parked requests" decision, not a transparent undo.
--
-- Usage (local):  psql "$LOCAL_DB_URL" -f supabase/rollbacks/20261210000000_guest_staged_requests_down.sql
-- ============================================================================

SET lock_timeout = '3s';
SET statement_timeout = '30s';

DROP FUNCTION IF EXISTS public.guest_stage_request(uuid, uuid, uuid, text, text, text, text, integer, text, text, jsonb);
DROP FUNCTION IF EXISTS public.guest_unstage_request(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.guest_set_display_name(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.guest_my_requests(uuid, uuid);

-- Dropped last: it reads guest_staged_requests, so the table must outlive it.
DROP FUNCTION IF EXISTS public.guest_promote_staged(uuid);

DROP TABLE IF EXISTS public.guest_staged_requests;
DROP TABLE IF EXISTS public.guest_profiles;