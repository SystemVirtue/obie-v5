-- ============================================================================
-- Guest Requests — search sources: Cloudflare-first ordering, source toggles
-- ============================================================================
-- PRODUCTION SAFETY (same contract as 20260524000000_guest_requests.sql):
--   * Creates ONLY new guest_* objects. Nothing that already exists is altered,
--     dropped or backfilled — verified with
--     `node scripts/check-additive-migration.mjs <this file>`.
--   * guest_search_media() is deliberately LEFT IN PLACE. It is superseded by
--     guest_search_library() below, but the additive contract forbids DROP, so
--     the old function stays as a harmless, service_role-only leftover. No
--     client calls it once guest-request is redeployed.
--   * Ships with defaults that preserve the pre-existing behaviour: guest
--     search still returns the venue's own (Cloudflare/R2) catalogue, and a
--     guest that sends no source flags gets exactly today's result set.
--   * Every statement is retry-safe (IF NOT EXISTS / existence-guarded).
--   * Reversible with
--     supabase/rollbacks/20261208000000_guest_search_sources_down.sql
-- ============================================================================

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- 1. guest_search_settings — per-venue search source availability.
--
--    Kept in its own table rather than added to guest_settings because the
--    additive contract forbids ALTERing an object an earlier migration
--    created. This also makes the whole feature independently reversible:
--    dropping this one table removes it completely.
--
--    ABSENCE OF A ROW MEANS "USE THE COLUMN DEFAULTS" (both sources enabled).
--    That is the opposite of guest_settings, where absence disables guest
--    mode — guest mode itself is still gated solely by
--    guest_settings.guest_requests_enabled, so there is exactly one kill
--    switch and it lives in the table an operator already knows.
--
--    Like guest_settings this table is service-role only: it is RLS-enabled
--    with no policies and explicitly REVOKEd from PUBLIC/anon/authenticated,
--    because an anon-readable row would tell a guest which sources the venue
--    has switched off.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guest_search_settings (
  player_id       UUID PRIMARY KEY,
  karaoke_enabled BOOLEAN     NOT NULL DEFAULT true,
  youtube_enabled BOOLEAN     NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.guest_search_settings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.guest_search_settings FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.guest_search_settings TO service_role;

COMMENT ON TABLE public.guest_search_settings IS
  'Per-venue guest search source availability. No row = column defaults (both sources on). Service-role only; exposed to admins via the guest-admin edge function.';

-- ---------------------------------------------------------------------------
-- 2. guest_search_library — read-only search over the venue's own catalogue.
--
--    Identical query plan to guest_search_media (same r2_files scan, same
--    index-backed tsvector expression, same ORDER BY), with two changes:
--
--      a) p_include_karaoke makes the karaoke filter INCLUSIVE:
--           false -> non-karaoke only  (the previous default behaviour)
--           true  -> karaoke AND non-karaoke, i.e. "show everything"
--         The old function could only ever return one of the two halves.
--
--      b) it also returns r2_files.youtube_id, so the edge function can drop
--         YouTube search results that are already in the venue's own library
--         (5541 of 8354 rows carry a youtube_id) before the guest ever sees a
--         duplicate.
--
--    Bound on work is unchanged: queries under 3 or over 100 characters do no
--    database work, a single-token query matches the exact lexeme only (a lone
--    prefix would seq-scan), and the limit is clamped to 1..25.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_search_library(text,boolean,integer,integer)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_search_library(
        p_q TEXT,
        p_include_karaoke BOOLEAN DEFAULT false,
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
        is_karaoke BOOLEAN,
        youtube_id TEXT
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
        v_include BOOLEAN := coalesce(p_include_karaoke, false);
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
                        public.guest_is_karaoke(r.title, r.file_name, r.object_key)) AS is_karaoke,
               r.youtube_id
        FROM public.r2_files r
        LEFT JOIN public.guest_media_flags f ON f.media_item_id = r.id
        WHERE to_tsvector('simple',
                          coalesce(r.title, '') || ' ' || coalesce(r.file_name, '')) @@ v_tsq
          AND (v_include
               OR coalesce(f.is_karaoke,
                           public.guest_is_karaoke(r.title, r.file_name, r.object_key)) = false)
        ORDER BY coalesce(nullif(btrim(r.title), ''), r.file_name), r.id
        LIMIT v_limit
        OFFSET v_offset;
      END;
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.guest_search_library(text, boolean, integer, integer) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_search_library(text, boolean, integer, integer) TO service_role;
  END IF;
END
$outer$;

COMMENT ON FUNCTION public.guest_search_library(text, boolean, integer, integer) IS
  'Read-only search over the venue''s own R2/Cloudflare catalogue. p_include_karaoke=false returns non-karaoke only; true includes karaoke alongside regular songs. Supersedes guest_search_media().';

COMMENT ON FUNCTION public.guest_search_media(text, boolean, integer, integer) IS
  'SUPERSEDED by guest_search_library(). Kept only because the additive contract forbids DROP. p_karaoke=true returns karaoke only, which no caller wants any more.';
