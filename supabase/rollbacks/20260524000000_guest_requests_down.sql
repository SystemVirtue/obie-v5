-- ============================================================================
-- Guest Requests — ROLLBACK for 20260524000000_guest_requests.sql
-- ============================================================================
-- Removes ONLY objects created by the guest-requests migration. Safe to run at
-- any time, including while the live system is serving traffic, because no
-- existing object depends on any of these.
--
-- It does NOT touch: queue, players, player_settings, player_status,
-- media_items, r2_files, system_logs, kiosk_sessions, any policy, any
-- publication, any extension, or any pre-existing function.
--
-- Usage (local):  psql "$LOCAL_DB_URL" -f supabase/rollbacks/20260524000000_guest_requests_down.sql
-- Usage (prod):   run manually, at a quiet time, AFTER setting
--                 guest_settings.guest_requests_enabled = false and after
--                 `supabase functions delete guest-request`.
-- ============================================================================

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- Functions first (they reference the tables).
DROP FUNCTION IF EXISTS public.guest_request_song(uuid, uuid, uuid, text, text, text, text, integer, text, text, jsonb);
DROP FUNCTION IF EXISTS public.guest_active_request(uuid, uuid);
DROP FUNCTION IF EXISTS public.guest_queue_snapshot(uuid);
DROP FUNCTION IF EXISTS public.guest_search_media(text, boolean, integer, integer);
DROP FUNCTION IF EXISTS public.guest_purge_old_rows(integer);
DROP FUNCTION IF EXISTS public.guest_is_karaoke(text, text, text);

-- Then the tables (indexes and constraints go with them).
DROP TABLE IF EXISTS public.guest_requests;
DROP TABLE IF EXISTS public.guest_sessions;
DROP TABLE IF EXISTS public.guest_media_flags;
DROP TABLE IF EXISTS public.guest_settings;

-- Safety net: nothing else may remain with the guest_ prefix.
DO $outer$
DECLARE
  v_leftover TEXT;
BEGIN
  SELECT string_agg(c.relname, ', ')
    INTO v_leftover
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
    AND c.relname LIKE 'guest\_%';

  IF v_leftover IS NOT NULL THEN
    RAISE EXCEPTION 'Rollback incomplete: guest_ tables still present: %', v_leftover;
  END IF;
END
$outer$;
