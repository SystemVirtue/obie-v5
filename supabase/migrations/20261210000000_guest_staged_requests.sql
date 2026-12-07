-- ---------------------------------------------------------------------------
-- Guest staged requests + per-device display names (ADDITIVE ONLY).
--
-- A guest may hold exactly one song in the priority queue at a time
-- (guest_settings.max_active_requests_per_device = 1). EDIT FOUR lets a guest
-- line up further songs anyway: those live here, NOT in public.queue, and are
-- promoted into the queue by guest_promote_staged() once the guest has nothing
-- playing or pending.
--
-- guest_profiles exists so the kiosk can say "#5 in the queue ... 7 Years -
-- Lukas Graham" and mark a line as yours. The name is unique PER DEVICE, not
-- globally: two guests called "John" are both allowed, because blocking the
-- second one at the door is worse than a duplicate.
--
-- Every object added here is new and guest_*-prefixed. Nothing pre-existing is
-- altered, dropped, or backfilled.
-- ---------------------------------------------------------------------------

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- 1. guest_profiles — the display name bound to a device
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guest_profiles (
  player_id    UUID        NOT NULL,
  device_id    UUID        NOT NULL,
  display_name TEXT        NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (player_id, device_id),
  CONSTRAINT guest_profiles_display_name_len
    CHECK (char_length(btrim(display_name)) BETWEEN 2 AND 24)
);

-- ---------------------------------------------------------------------------
-- 2. guest_staged_requests — songs waiting for the guest's slot to clear.
--    Columns mirror guest_request_song()'s arguments so promotion is a
--    straight pass-through with no field mapping to get wrong.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guest_staged_requests (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id   UUID        NOT NULL,
  device_id   UUID        NOT NULL,
  session_id  UUID,
  source_id   TEXT        NOT NULL,
  title       TEXT        NOT NULL,
  artist      TEXT,
  url         TEXT,
  duration    INTEGER,
  thumbnail   TEXT,
  source_type TEXT        NOT NULL DEFAULT 'cloudflare',
  metadata    JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT guest_staged_requests_device_unique
    UNIQUE (player_id, device_id, source_type, source_id)
);

CREATE INDEX IF NOT EXISTS idx_guest_staged_requests_player_device
  ON public.guest_staged_requests (player_id, device_id, created_at);

-- ---------------------------------------------------------------------------
-- 3. RLS — enabled, no policies. Service role only.
-- ---------------------------------------------------------------------------
ALTER TABLE public.guest_profiles        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guest_staged_requests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.guest_profiles         FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.guest_staged_requests  FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.guest_profiles         TO service_role;
GRANT ALL ON TABLE public.guest_staged_requests  TO service_role;

-- ---------------------------------------------------------------------------
-- 4. guest_set_display_name — upsert the device's name.
--    Same name on the same device is a no-op refresh, not an error.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_set_display_name(uuid,uuid,text)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_set_display_name(
        p_player_id    UUID,
        p_device_id    UUID,
        p_display_name TEXT
      )
      RETURNS TABLE (ok BOOLEAN, error_code TEXT, display_name TEXT)
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '3s'
      AS $body$
      DECLARE
        v_name TEXT := btrim(coalesce(p_display_name, ''));
      BEGIN
        IF char_length(v_name) < 2 THEN
          RETURN QUERY SELECT false, 'name_too_short'::TEXT, NULL::TEXT;
          RETURN;
        END IF;

        IF char_length(v_name) > 24 THEN
          v_name := left(v_name, 24);
        END IF;

        INSERT INTO public.guest_profiles (player_id, device_id, display_name)
        VALUES (p_player_id, p_device_id, v_name)
        ON CONFLICT (player_id, device_id) DO UPDATE
          SET display_name = EXCLUDED.display_name,
              updated_at   = now();

        RETURN QUERY SELECT true, NULL::TEXT, v_name;
      END;
      $body$;

    REVOKE ALL ON FUNCTION public.guest_set_display_name(uuid, uuid, text)
      FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_set_display_name(uuid, uuid, text)
      TO service_role;
    $fn$;
  END IF;
END
$outer$;

-- ---------------------------------------------------------------------------
-- 5. guest_my_requests — the single payload shape the kiosk renders.
--    { displayName, active: {...} | null, staged: [...] }
--    Built as one function so every caller (status, request, stage, cancel)
--    cannot drift from the others.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_my_requests(uuid,uuid)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_my_requests(p_player_id UUID, p_device_id UUID)
      RETURNS JSONB
      LANGUAGE sql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '3s'
      STABLE
      AS $body$
        SELECT jsonb_build_object(
          'displayName', (
            SELECT p.display_name
            FROM public.guest_profiles p
            WHERE p.player_id = p_player_id AND p.device_id = p_device_id
          ),
          'active', (
            SELECT jsonb_build_object(
                     'count',     a.active_count,
                     'title',     a.title,
                     'artist',    a.artist,
                     'position',  a."position",
                     'queueType', a.queue_type
                   )
            FROM public.guest_active_request(p_player_id, p_device_id) a
            WHERE a.active_count > 0
          ),
          'staged', coalesce((
            SELECT jsonb_agg(
                     jsonb_build_object(
                       'id',         s.id,
                       'title',      s.title,
                       'artist',     s.artist,
                       'sourceType', s.source_type,
                       'duration',   s.duration,
                       'thumbnail',  s.thumbnail,
                       'createdAt',  s.created_at
                     ) ORDER BY s.created_at, s.id
                   )
            FROM public.guest_staged_requests s
            WHERE s.player_id = p_player_id AND s.device_id = p_device_id
          ), '[]'::JSONB),
          'stagedLimit', 5
        );
      $body$;

    REVOKE ALL ON FUNCTION public.guest_my_requests(uuid, uuid)
      FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_my_requests(uuid, uuid) TO service_role;
    $fn$;
  END IF;
END
$outer$;

-- ---------------------------------------------------------------------------
-- 6. guest_stage_request — line a song up behind the guest's active request.
--    A repeat of the same song is treated as success (idempotent), because the
--    kiosk re-renders and a double tap must not surface an error.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_stage_request(uuid,uuid,uuid,text,text,text,text,integer,text,text,jsonb)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_stage_request(
        p_player_id   UUID,
        p_device_id   UUID,
        p_session_id  UUID,
        p_source_id   TEXT,
        p_title       TEXT,
        p_artist      TEXT,
        p_url         TEXT,
        p_duration    INTEGER,
        p_thumbnail   TEXT,
        p_source_type TEXT DEFAULT 'cloudflare',
        p_metadata    JSONB DEFAULT NULL
      )
      RETURNS TABLE (ok BOOLEAN, error_code TEXT, payload JSONB)
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '3s'
      AS $body$
      DECLARE
        c_max_staged CONSTANT INTEGER := 5;
        v_count INTEGER;
        v_limit INTEGER;
      BEGIN
        -- url is NOT NULL in media_items, so a row without one would fail at
        -- promotion time instead of here. Reject it now.
        IF p_source_id IS NULL
           OR btrim(coalesce(p_title, '')) = ''
           OR btrim(coalesce(p_url, '')) = '' THEN
          RETURN QUERY SELECT false, 'invalid_media'::TEXT,
            public.guest_my_requests(p_player_id, p_device_id);
          RETURN;
        END IF;

        v_limit := c_max_staged;

        SELECT count(*) INTO v_count
        FROM public.guest_staged_requests s
        WHERE s.player_id = p_player_id AND s.device_id = p_device_id;

        -- Already staged: idempotent success, no second row.
        IF EXISTS (
          SELECT 1 FROM public.guest_staged_requests s
          WHERE s.player_id = p_player_id
            AND s.device_id = p_device_id
            AND s.source_type = coalesce(p_source_type, 'cloudflare')
            AND s.source_id = p_source_id
        ) THEN
          RETURN QUERY SELECT true, NULL::TEXT,
            public.guest_my_requests(p_player_id, p_device_id);
          RETURN;
        END IF;

        IF v_count >= v_limit THEN
          RETURN QUERY SELECT false, 'staged_full'::TEXT,
            public.guest_my_requests(p_player_id, p_device_id);
          RETURN;
        END IF;

        INSERT INTO public.guest_staged_requests (
          player_id, device_id, session_id, source_id, title, artist,
          url, duration, thumbnail, source_type, metadata
        ) VALUES (
          p_player_id, p_device_id, p_session_id, p_source_id, btrim(p_title),
          p_artist, p_url, p_duration, p_thumbnail,
          coalesce(p_source_type, 'cloudflare'), p_metadata
        );

        RETURN QUERY SELECT true, NULL::TEXT,
          public.guest_my_requests(p_player_id, p_device_id);
      END;
      $body$;

    REVOKE ALL ON FUNCTION public.guest_stage_request(uuid, uuid, uuid, text, text, text, text, integer, text, text, jsonb)
      FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_stage_request(uuid, uuid, uuid, text, text, text, text, integer, text, text, jsonb)
      TO service_role;
    $fn$;
  END IF;
END
$outer$;

-- ---------------------------------------------------------------------------
-- 7. guest_unstage_request — EDIT FIVE. Cancels a STAGED row only. The song
--    already in the priority queue is never removable here.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_unstage_request(uuid,uuid,uuid)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_unstage_request(
        p_player_id UUID,
        p_device_id UUID,
        p_request_id UUID
      )
      RETURNS TABLE (ok BOOLEAN, error_code TEXT, payload JSONB)
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '3s'
      AS $body$
      BEGIN
        DELETE FROM public.guest_staged_requests s
        WHERE s.id = p_request_id
          AND s.player_id = p_player_id
          AND s.device_id = p_device_id;

        IF NOT FOUND THEN
          RETURN QUERY SELECT false, 'not_found'::TEXT,
            public.guest_my_requests(p_player_id, p_device_id);
          RETURN;
        END IF;

        RETURN QUERY SELECT true, NULL::TEXT,
          public.guest_my_requests(p_player_id, p_device_id);
      END;
      $body$;

    REVOKE ALL ON FUNCTION public.guest_unstage_request(uuid, uuid, uuid)
      FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_unstage_request(uuid, uuid, uuid)
      TO service_role;
    $fn$;
  END IF;
END
$outer$;

-- ---------------------------------------------------------------------------
-- 8. guest_promote_staged — the promotion engine.
--
--    For the whole player, promote at most one staged song per device, and only
--    for devices with nothing active. Running it per player (not per device)
--    means any kiosk polling the same venue keeps every other guest's queue
--    moving, so a guest who pockets their phone still gets their next song.
--
--    Called from the status and session actions. It is a no-op (one cheap
--    index lookup) when nobody has staged anything.
--
--    The session is resolved HERE, not taken from the staged row. Sessions are
--    minted with a fixed 180-minute expiry that requesting does not extend, so
--    a stored session id would be dead for anyone who staged late in their
--    visit. Resolving the device's current live session means a staged song
--    survives a reconnect. If the device has no live session the row is kept
--    untouched rather than deleted, so a returning guest still gets their song.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_promote_staged(uuid)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_promote_staged(p_player_id UUID)
      RETURNS INTEGER
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public
      SET statement_timeout = '5s'
      AS $body$
      DECLARE
        r RECORD;
        v_ok BOOLEAN;
        v_sid UUID;
        v_promoted INTEGER := 0;
      BEGIN
        FOR r IN
          SELECT DISTINCT ON (s.device_id) s.*
          FROM public.guest_staged_requests s
          WHERE s.player_id = p_player_id
            AND NOT EXISTS (
              SELECT 1
              FROM LATERAL public.guest_active_request(p_player_id, s.device_id) a
              WHERE a.active_count > 0
            )
          ORDER BY s.device_id, s.created_at, s.id
        LOOP
          SELECT gs.id INTO v_sid
          FROM public.guest_sessions gs
          WHERE gs.player_id = p_player_id
            AND gs.device_id = r.device_id
            AND NOT gs.revoked
            AND gs.expires_at > now()
          ORDER BY gs.created_at DESC
          LIMIT 1;

          CONTINUE WHEN v_sid IS NULL;

          SELECT q.ok INTO v_ok
          FROM public.guest_request_song(
            p_player_id,
            r.device_id,
            v_sid,
            r.source_id,
            r.title,
            r.artist,
            r.url,
            r.duration,
            r.thumbnail,
            r.source_type,
            r.metadata
          ) q;

          IF v_ok THEN
            DELETE FROM public.guest_staged_requests s WHERE s.id = r.id;
            v_promoted := v_promoted + 1;
          ELSE
            -- Any other refusal (queue full, duplicate, rate limit) is
            -- transient: keep the row for the next tick, but keep working
            -- through the other devices instead of stalling them all.
            CONTINUE;
          END IF;
        END LOOP;

        RETURN v_promoted;
      END;
      $body$;

    REVOKE ALL ON FUNCTION public.guest_promote_staged(uuid)
      FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_promote_staged(uuid) TO service_role;
    $fn$;
  END IF;
END
$outer$;