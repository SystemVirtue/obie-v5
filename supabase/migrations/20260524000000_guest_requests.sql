-- ============================================================================
-- Guest Requests — additive, isolated guest-mode schema
-- ============================================================================
-- PRODUCTION SAFETY (see docs/guest-requests/RECON.md, CHANGE_LEDGER.md):
--   * Creates ONLY new objects, all prefixed guest_.
--   * Alters NO existing table, column, index, policy, trigger, function,
--     view, publication, extension or role.
--   * No CREATE OR REPLACE, no DROP, no UPDATE/DELETE/TRUNCATE/backfill,
--     no triggers, no policy changes, no ALTER PUBLICATION, no extensions.
--   * Ships DISABLED: a missing guest_settings row means guest mode is off.
--   * Every statement is retry-safe (IF NOT EXISTS / existence-guarded).
--   * Reversible with supabase/rollbacks/20260524000000_guest_requests_down.sql
-- ============================================================================

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- 1. guest_settings — one row per player; absence means feature disabled.
--    Deliberately NOT in player_settings: anon can read that table, which
--    would leak venue_token (verified: policy "Anon can read player settings"
--    USING (true)).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guest_settings (
  player_id                     UUID PRIMARY KEY,
  guest_requests_enabled        BOOLEAN     NOT NULL DEFAULT false,
  session_minutes               INTEGER     NOT NULL DEFAULT 180,
  rate_limit_count              INTEGER     NOT NULL DEFAULT 3,
  rate_limit_window_seconds     INTEGER     NOT NULL DEFAULT 600,
  max_active_requests_per_device INTEGER    NOT NULL DEFAULT 1,
  request_lane                  TEXT        NOT NULL DEFAULT 'priority',
  flood_limit_per_hour          INTEGER     NOT NULL DEFAULT 120,
  venue_token                   TEXT,
  previous_venue_token          TEXT,
  venue_token_rotated_at        TIMESTAMPTZ,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT guest_settings_request_lane_check
    CHECK (request_lane IN ('priority', 'normal')),
  CONSTRAINT guest_settings_session_minutes_check
    CHECK (session_minutes >= 1 AND session_minutes <= 180),
  CONSTRAINT guest_settings_rate_check
    CHECK (rate_limit_count >= 0 AND rate_limit_window_seconds >= 0),
  CONSTRAINT guest_settings_active_check
    CHECK (max_active_requests_per_device >= 1),
  CONSTRAINT guest_settings_flood_check
    CHECK (flood_limit_per_hour >= 0)
);

-- ---------------------------------------------------------------------------
-- 2. guest_sessions — time-limited guest sessions (absolute, never sliding).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guest_sessions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id      UUID        NOT NULL,
  device_id      UUID        NOT NULL,
  ip_hash        TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL,
  revoked        BOOLEAN     NOT NULL DEFAULT false,
  request_count  INTEGER     NOT NULL DEFAULT 0,
  last_request_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_guest_sessions_player_expires
  ON public.guest_sessions (player_id, expires_at);

CREATE INDEX IF NOT EXISTS idx_guest_sessions_ip_created
  ON public.guest_sessions (ip_hash, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_guest_sessions_created
  ON public.guest_sessions (created_at);

-- ---------------------------------------------------------------------------
-- 3. guest_requests — one row per successful guest request.
--    queue_item_id is queue_add()'s return value (see RECON §1.1). A row is
--    "active" iff its queue item still exists and played_at IS NULL; that is
--    derived from live queue state, with no hooks/triggers on queue.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guest_requests (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id     UUID        NOT NULL,
  device_id     UUID        NOT NULL,
  session_id    UUID        NOT NULL,
  media_item_id UUID        NOT NULL,
  queue_item_id UUID,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_guest_requests_player_device_created
  ON public.guest_requests (player_id, device_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_guest_requests_queue_item
  ON public.guest_requests (queue_item_id);

CREATE INDEX IF NOT EXISTS idx_guest_requests_created
  ON public.guest_requests (created_at);

-- ---------------------------------------------------------------------------
-- 4. guest_media_flags — OPTIONAL cache written only by
--    scripts/backfill-karaoke.mjs. Never written by a migration or by runtime
--    requests. guest_search_media() uses it only when a flag is present.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guest_media_flags (
  media_item_id UUID PRIMARY KEY,
  is_karaoke    BOOLEAN     NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 5. RLS: enabled on every new table, with NO policies. Only the service role
--    (edge function + CLI scripts) can touch these. Explicit REVOKE so the
--    default PUBLIC grants cannot leak the venue token or device ids.
-- ---------------------------------------------------------------------------
ALTER TABLE public.guest_settings    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guest_sessions    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guest_requests    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guest_media_flags ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.guest_settings    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.guest_sessions    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.guest_requests    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.guest_media_flags FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.guest_settings    TO service_role;
GRANT ALL ON TABLE public.guest_sessions    TO service_role;
GRANT ALL ON TABLE public.guest_requests    TO service_role;
GRANT ALL ON TABLE public.guest_media_flags TO service_role;

-- ---------------------------------------------------------------------------
-- 6. guest_is_karaoke — the single karaoke rule, computed at query time.
--    Case-insensitive "karaoke" in title / file name / R2 object key.
--    Collation-independent (position() on lower()) so IMMUTABLE holds.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_is_karaoke(text,text,text)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_is_karaoke(
        p_title TEXT,
        p_file_name TEXT,
        p_object_key TEXT
      )
      RETURNS BOOLEAN
      LANGUAGE sql
      IMMUTABLE
      PARALLEL SAFE
      SET search_path = public
      AS $body$
        SELECT position('karaoke' IN lower(coalesce(p_title, ''))) > 0
            OR position('karaoke' IN lower(coalesce(p_file_name, ''))) > 0
            OR position('karaoke' IN lower(coalesce(p_object_key, ''))) > 0;
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.guest_is_karaoke(text, text, text) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_is_karaoke(text, text, text) TO service_role;
  END IF;
END
$outer$;

-- ---------------------------------------------------------------------------
-- 7. guest_search_media — read-only R2 search, index-backed.
--    Uses r2_files (the real DJAMMS index — RECON §2) and the EXACT existing
--    GIN expression idx_r2_files_title:
--      to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(file_name,''))
--    Measured 5-23 ms at 100k rows versus ~1.7 s for the ILIKE pattern.
--    A single-token prefix seq-scans (recon §9.2), so the trailing prefix
--    wildcard is applied only when >= 2 tokens are present.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_search_media(text,boolean,integer,integer)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_search_media(
        p_q TEXT,
        p_karaoke BOOLEAN DEFAULT false,
        p_limit INTEGER DEFAULT 25,
        p_offset INTEGER DEFAULT 0
      )
      RETURNS TABLE (
        id UUID,
        title TEXT,
        artist TEXT,
        duration INTEGER,
        thumbnail TEXT,
        public_url TEXT,
        is_karaoke BOOLEAN
      )
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '3s'
      AS $body$
      DECLARE
        v_q       TEXT;
        v_tokens  TEXT[];
        v_n       INTEGER;
        v_tsq     TSQUERY;
        v_limit   INTEGER;
        v_offset  INTEGER;
        v_karaoke BOOLEAN := coalesce(p_karaoke, false);
      BEGIN
        v_limit  := least(greatest(coalesce(p_limit, 25), 1), 25);
        v_offset := greatest(coalesce(p_offset, 0), 0);
        v_q      := btrim(coalesce(p_q, ''));

        -- Bound the work: too-short queries do no database work at all.
        IF length(v_q) < 3 OR length(v_q) > 100 THEN
          RETURN;
        END IF;

        -- Sanitise to alphanumeric tokens; anything else is dropped, so the
        -- tsquery is built from known-safe lexemes only.
        SELECT array_agg(t) INTO v_tokens
        FROM (
          SELECT t
          FROM regexp_split_to_table(lower(v_q), '\s+') AS t
          WHERE t ~ '^[a-z0-9]+$'
            AND t <> ''
        ) s;

        IF v_tokens IS NULL THEN
          RETURN;
        END IF;

        v_n := array_length(v_tokens, 1);

        IF v_n >= 2 THEN
          -- Type-ahead: prefix-match the last token (index-backed with >=2 terms).
          v_tokens[v_n] := v_tokens[v_n] || ':*';
          v_tsq := to_tsquery('simple', array_to_string(v_tokens, ' & '));
        ELSE
          -- Single token: exact lexeme only (a lone prefix would seq-scan).
          v_tsq := to_tsquery('simple', v_tokens[1]);
        END IF;

        RETURN QUERY
        SELECT r.id,
               coalesce(nullif(btrim(r.title), ''), r.file_name) AS title,
               r.artist,
               r.duration,
               r.thumbnail,
               r.public_url,
               coalesce(f.is_karaoke,
                        public.guest_is_karaoke(r.title, r.file_name, r.object_key)) AS is_karaoke
        FROM public.r2_files r
        LEFT JOIN public.guest_media_flags f ON f.media_item_id = r.id
        WHERE to_tsvector('simple',
                          coalesce(r.title, '') || ' ' || coalesce(r.file_name, '')) @@ v_tsq
          AND coalesce(f.is_karaoke,
                       public.guest_is_karaoke(r.title, r.file_name, r.object_key)) = v_karaoke
        ORDER BY coalesce(nullif(btrim(r.title), ''), r.file_name), r.id
        LIMIT v_limit
        OFFSET v_offset;
      END;
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.guest_search_media(text, boolean, integer, integer) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_search_media(text, boolean, integer, integer) TO service_role;
  END IF;
END
$outer$;

-- ---------------------------------------------------------------------------
-- 8. guest_queue_snapshot — read-only now-playing + next N.
--    Returns no session or device identifiers. GRANTed to anon because the
--    kiosk shows the same public information; bounded and time-limited.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_queue_snapshot(uuid)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_queue_snapshot(p_player_id UUID)
      RETURNS TABLE (
        kind TEXT,
        title TEXT,
        artist TEXT,
        thumbnail TEXT,
        "position" INTEGER,
        queue_type TEXT
      )
      LANGUAGE sql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '3s'
      STABLE
      AS $body$
        WITH np AS (
          SELECT ps.current_media_id
          FROM public.player_status ps
          WHERE ps.player_id = p_player_id
          LIMIT 1
        ),
        nxt AS (
          SELECT q.position AS pos, q.type, q.media_item_id
          FROM public.queue q
          WHERE q.player_id = p_player_id
            AND q.played_at IS NULL
          ORDER BY (q.type <> 'priority'), q.position
          LIMIT 10
        )
        SELECT 'now_playing'::TEXT AS kind,
               coalesce(nullif(btrim(mi.title), ''), 'Unknown') AS title,
               mi.artist,
               mi.thumbnail,
               0 AS "position",
               NULL::TEXT AS queue_type
        FROM np
        JOIN public.media_items mi ON mi.id = np.current_media_id

        UNION ALL

        SELECT 'next'::TEXT AS kind,
               coalesce(nullif(btrim(mi.title), ''), 'Unknown') AS title,
               mi.artist,
               mi.thumbnail,
               nxt.pos,
               nxt.type
        FROM nxt
        JOIN public.media_items mi ON mi.id = nxt.media_item_id;
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.guest_queue_snapshot(uuid) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_queue_snapshot(uuid) TO anon, service_role;
  END IF;
END
$outer$;

-- ---------------------------------------------------------------------------
-- 9. guest_request_song — the atomic request path (service_role only).
--    Order of checks: feature enabled -> player online -> active request ->
--    duplicate in queue -> rate limit -> queue capacity -> enqueue.
--    Takes a two-integer advisory lock in a dedicated namespace so it can
--    never collide with queue_add's single-argument hashtext('queue_'||id)
--    lock, then calls the untouched queue_add in the same transaction.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_request_song(uuid,uuid,uuid,text,text,text,text,integer,text,text,jsonb)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_request_song(
        p_player_id UUID,
        p_device_id UUID,
        p_session_id UUID,
        p_source_id TEXT,
        p_title TEXT,
        p_artist TEXT,
        p_url TEXT,
        p_duration INTEGER,
        p_thumbnail TEXT,
        p_source_type TEXT DEFAULT 'cloudflare',
        p_metadata JSONB DEFAULT NULL
      )
      RETURNS TABLE (
        ok BOOLEAN,
        error_code TEXT,
        queue_item_id UUID,
        "position" INTEGER,
        active_title TEXT,
        active_artist TEXT,
        active_position INTEGER,
        retry_after INTEGER
      )
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '3s'
      AS $body$
      DECLARE
        c_lock_namespace CONSTANT INTEGER := 861_421;  -- guest requests only
        v_settings       public.guest_settings%ROWTYPE;
        v_session        public.guest_sessions%ROWTYPE;
        v_online         BOOLEAN;
        v_active_limit   INTEGER;
        v_active_count   INTEGER;
        v_active_title   TEXT;
        v_active_artist  TEXT;
        v_active_pos     INTEGER;
        v_dup            BOOLEAN;
        v_window_start   TIMESTAMPTZ;
        v_window_first   TIMESTAMPTZ;
        v_recent_count   INTEGER;
        v_retry_after    INTEGER;
        v_lane_count     INTEGER;
        v_limit          INTEGER;
        v_media_id       UUID;
        v_queue_id       UUID;
        v_position       INTEGER;
      BEGIN
        -- Serialise per (player, device): two simultaneous taps yield one win.
        PERFORM pg_advisory_xact_lock(
          c_lock_namespace,
          hashtext(p_player_id::text || ':' || p_device_id::text)
        );

        -- 1. Feature enabled? A missing row means disabled (kill switch).
        SELECT * INTO v_settings
        FROM public.guest_settings
        WHERE player_id = p_player_id;

        IF NOT FOUND OR NOT v_settings.guest_requests_enabled THEN
          RETURN QUERY SELECT false, 'feature_disabled'::TEXT, NULL::UUID, NULL::INTEGER,
                              NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::INTEGER;
          RETURN;
        END IF;

        -- 2. Session must exist, match, be live and unrevoked (defence in depth;
        --    the edge function validates the signed token as well).
        SELECT * INTO v_session
        FROM public.guest_sessions
        WHERE id = p_session_id;

        IF NOT FOUND
           OR v_session.player_id <> p_player_id
           OR v_session.device_id <> p_device_id
           OR v_session.revoked
           OR v_session.expires_at <= now() THEN
          RETURN QUERY SELECT false, 'session_expired'::TEXT, NULL::UUID, NULL::INTEGER,
                              NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::INTEGER;
          RETURN;
        END IF;

        -- 3. Player must be online (30s heartbeat window, same rule as
        --    player_heartbeat()). kiosk-handler performs no such check.
        SELECT (p.status = 'online'
                AND p.last_heartbeat > now() - INTERVAL '30 seconds')
          INTO v_online
        FROM public.players p
        WHERE p.id = p_player_id;

        IF NOT coalesce(v_online, false) THEN
          RETURN QUERY SELECT false, 'player_offline'::TEXT, NULL::UUID, NULL::INTEGER,
                              NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::INTEGER;
          RETURN;
        END IF;

        -- 4. Per-device active request cap. "Active" means the queue row still
        --    exists and has not played yet, so the allowance self-clears on
        --    playback, skip, admin removal or clear. The cap is configurable
        --    via guest_settings.max_active_requests_per_device; a NULL or
        --    sub-1 value falls back to 1 so the default is always safe.
        v_active_limit := greatest(coalesce(v_settings.max_active_requests_per_device, 1), 1);

        -- count(*) OVER () is evaluated over the whole active set before LIMIT,
        -- so one pass yields both the total and the details of the request
        -- closest to playing. Order by position, not created_at: requests made
        -- in the same transaction share now(), which would tie.
        SELECT coalesce(count(*) OVER (), 0)::INTEGER, mi.title, mi.artist, q.position
          INTO v_active_count, v_active_title, v_active_artist, v_active_pos
        FROM public.guest_requests gr
        JOIN public.queue q ON q.id = gr.queue_item_id
        JOIN public.media_items mi ON mi.id = gr.media_item_id
        WHERE gr.player_id = p_player_id
          AND gr.device_id = p_device_id
          AND q.played_at IS NULL
        ORDER BY q.position ASC, gr.created_at DESC
        LIMIT 1;

        IF coalesce(v_active_count, 0) >= v_active_limit THEN
          RETURN QUERY SELECT false, 'request_already_active'::TEXT, NULL::UUID, NULL::INTEGER,
                              v_active_title, v_active_artist, v_active_pos, NULL::INTEGER;
          RETURN;
        END IF;

        -- 5. Duplicate: the same song already waiting in this player's queue.
        SELECT EXISTS (
          SELECT 1
          FROM public.queue q
          JOIN public.media_items mi ON mi.id = q.media_item_id
          WHERE q.player_id = p_player_id
            AND q.played_at IS NULL
            AND mi.source_id = p_source_id
        ) INTO v_dup;

        IF v_dup THEN
          RETURN QUERY SELECT false, 'duplicate_in_queue'::TEXT, NULL::UUID, NULL::INTEGER,
                              NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::INTEGER;
          RETURN;
        END IF;

        -- 6. Rate limit (per device per window). rate_limit_count = 0 disables it.
        IF v_settings.rate_limit_count > 0 AND v_settings.rate_limit_window_seconds > 0 THEN
          v_window_start := now() - make_interval(secs => v_settings.rate_limit_window_seconds);

          SELECT count(*), min(gr.created_at)
            INTO v_recent_count, v_window_first
          FROM public.guest_requests gr
          WHERE gr.player_id = p_player_id
            AND gr.device_id = p_device_id
            AND gr.created_at > v_window_start;

          IF v_recent_count >= v_settings.rate_limit_count THEN
            v_retry_after := greatest(
              1,
              ceil(extract(epoch FROM
                (v_window_first + make_interval(secs => v_settings.rate_limit_window_seconds)) - now()
              ))::INTEGER
            );
            RETURN QUERY SELECT false, 'rate_limited'::TEXT, NULL::UUID, NULL::INTEGER,
                                NULL::TEXT, NULL::TEXT, NULL::INTEGER, v_retry_after;
            RETURN;
          END IF;
        END IF;

        -- 7. Queue capacity for the target lane (mirrors queue_add's own gate).
        SELECT count(*) INTO v_lane_count
        FROM public.queue q
        WHERE q.player_id = p_player_id
          AND q.type = v_settings.request_lane
          AND q.played_at IS NULL;

        SELECT CASE WHEN v_settings.request_lane = 'priority'
                    THEN ps.priority_queue_limit
                    ELSE ps.max_queue_size
               END
          INTO v_limit
        FROM public.player_settings ps
        WHERE ps.player_id = p_player_id;

        IF v_limit IS NOT NULL AND v_lane_count >= v_limit THEN
          RETURN QUERY SELECT false, 'queue_full'::TEXT, NULL::UUID, NULL::INTEGER,
                              NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::INTEGER;
          RETURN;
        END IF;

        -- 8. Enqueue through the existing, untouched path.
        v_media_id := public.create_or_get_media_item(
          p_source_id,
          coalesce(p_source_type, 'cloudflare'),
          p_title,
          p_artist,
          p_url,
          p_duration,
          p_thumbnail,
          p_metadata
        );

        v_queue_id := public.queue_add(
          p_player_id,
          v_media_id,
          v_settings.request_lane,
          'guest'
        );

        INSERT INTO public.guest_requests (
          player_id, device_id, session_id, media_item_id, queue_item_id
        ) VALUES (
          p_player_id, p_device_id, p_session_id, v_media_id, v_queue_id
        );

        UPDATE public.guest_sessions
           SET request_count = request_count + 1,
               last_request_at = now()
         WHERE id = p_session_id;

        SELECT q.position INTO v_position
        FROM public.queue q
        WHERE q.id = v_queue_id;

        RETURN QUERY SELECT true, NULL::TEXT, v_queue_id, v_position,
                            NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::INTEGER;
      EXCEPTION
        WHEN OTHERS THEN
          -- queue_add raises on capacity/race; surface it as a clean code and
          -- never leak internals to a guest client.
          RETURN QUERY SELECT false,
                              CASE
                                WHEN SQLERRM ILIKE '%queue%full%' THEN 'queue_full'
                                ELSE 'server_error'
                              END::TEXT,
                              NULL::UUID, NULL::INTEGER,
                              NULL::TEXT, NULL::TEXT, NULL::INTEGER, NULL::INTEGER;
      END;
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.guest_request_song(uuid, uuid, uuid, text, text, text, text, integer, text, text, jsonb) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_request_song(uuid, uuid, uuid, text, text, text, text, integer, text, text, jsonb) TO service_role;
  END IF;
END
$outer$;

-- ---------------------------------------------------------------------------
-- 10. guest_active_request — read-only lookup used by the status action.
--     service_role only; always returns exactly one row carrying the active
--     request count plus the details of the request closest to playing (all
--     NULL when there is none), so a client can compare against
--     max_active_requests_per_device.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_active_request(uuid,uuid)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_active_request(p_player_id UUID, p_device_id UUID)
      RETURNS TABLE (
        active_count INTEGER,
        title TEXT,
        artist TEXT,
        "position" INTEGER,
        queue_type TEXT
      )
      LANGUAGE sql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '3s'
      STABLE
      AS $body$
        WITH active AS (
          SELECT mi.title AS title,
                 mi.artist AS artist,
                 q.position AS pos,
                 q.type AS qtype,
                 gr.created_at AS created_at
          FROM public.guest_requests gr
          JOIN public.queue q ON q.id = gr.queue_item_id
          JOIN public.media_items mi ON mi.id = gr.media_item_id
          WHERE gr.player_id = p_player_id
            AND gr.device_id = p_device_id
            AND q.played_at IS NULL
        )
        SELECT
          (SELECT count(*)::INTEGER FROM active),
          (SELECT a.title    FROM active a ORDER BY a.pos ASC, a.created_at DESC LIMIT 1),
          (SELECT a.artist   FROM active a ORDER BY a.pos ASC, a.created_at DESC LIMIT 1),
          (SELECT a.pos      FROM active a ORDER BY a.pos ASC, a.created_at DESC LIMIT 1),
          (SELECT a.qtype    FROM active a ORDER BY a.pos ASC, a.created_at DESC LIMIT 1);
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.guest_active_request(uuid, uuid) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_active_request(uuid, uuid) TO service_role;
  END IF;
END
$outer$;

-- ---------------------------------------------------------------------------
-- 11. guest_purge_old_rows — opportunistic cleanup called by the edge
--     function (no pg_cron). Deletes at most p_max_rows per call.
--     Only touches guest_ tables.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_purge_old_rows(integer)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_purge_old_rows(p_max_rows INTEGER DEFAULT 100)
      RETURNS INTEGER
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '3s'
      AS $body$
      DECLARE
        v_limit INTEGER := least(greatest(coalesce(p_max_rows, 100), 1), 100);
        v_total INTEGER := 0;
        v_n     INTEGER := 0;
      BEGIN
        WITH doomed AS (
          SELECT id FROM public.guest_sessions
          WHERE created_at < now() - INTERVAL '7 days'
          LIMIT v_limit
        )
        DELETE FROM public.guest_sessions gs
        USING doomed d
        WHERE gs.id = d.id;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        v_total := v_total + v_n;

        WITH doomed AS (
          SELECT id FROM public.guest_requests
          WHERE created_at < now() - INTERVAL '7 days'
          LIMIT greatest(v_limit - v_total, 0)
        )
        DELETE FROM public.guest_requests gr
        USING doomed d
        WHERE gr.id = d.id;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        v_total := v_total + v_n;

        RETURN v_total;
      END;
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.guest_purge_old_rows(integer) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_purge_old_rows(integer) TO service_role;
  END IF;
END
$outer$;

COMMENT ON TABLE public.guest_settings IS
  'Guest-mode settings per player. Absence of a row = guest mode disabled. Service-role only (venue_token).';
COMMENT ON TABLE public.guest_sessions IS
  'Time-limited guest sessions. Absolute expiry, never sliding. No RLS policies.';
COMMENT ON TABLE public.guest_requests IS
  'Guest song requests. Active iff queue_item_id still present in queue with played_at IS NULL.';
COMMENT ON FUNCTION public.guest_is_karaoke(text, text, text) IS
  'Single karaoke rule: case-insensitive "karaoke" in title, file name or R2 object key.';
COMMENT ON FUNCTION public.guest_search_media(text, boolean, integer, integer) IS
  'Read-only R2 (DJAMMS) search over r2_files using the existing GIN index. Max 25 rows.';
COMMENT ON FUNCTION public.guest_request_song(uuid, uuid, uuid, text, text, text, text, integer, text, text, jsonb) IS
  'Atomic guest request: active/duplicate/rate/capacity checks then the existing queue_add.';
