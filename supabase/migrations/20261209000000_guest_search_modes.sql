-- ============================================================================
-- Guest Requests — three-way search mode (Karaoke / Library / All Media)
-- ============================================================================
-- PRODUCTION SAFETY (same contract as 20260524000000_guest_requests.sql):
--   * Creates ONLY a new guest_* object. Nothing that already exists is
--     altered, dropped or backfilled.
--   * guest_search_library() and guest_search_media() are deliberately LEFT IN
--     PLACE. Both remain callable and keep their exact current behaviour, so a
--     guest-request deployment that predates this function still works.
--   * The new function's default p_mode is 'library', which is byte-for-byte
--     the result set guest_search_library(p_include_karaoke => false) already
--     returns today. Omitting the argument reproduces existing behaviour.
--   * Every statement is retry-safe (existence-guarded, IF NOT EXISTS).
--   * Reversible with
--     supabase/rollbacks/20261209000000_guest_search_modes_down.sql
-- ============================================================================

SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- guest_search_library_mode — the venue's own catalogue, filtered by mode.
--
--    The guest UI now offers three mutually-exclusive media modes, and the
--    previous boolean could not express one of them:
--
--      p_mode = 'karaoke' -> karaoke rows only
--                            (Karaoke / Singalong: the Cloudflare collection)
--      p_mode = 'library' -> non-karaoke rows only
--                            (Library / Search Collection: everything else)
--      p_mode = 'all'     -> both halves, i.e. "show everything"
--
--    guest_search_library(p_include_karaoke) could only ever do the last two
--    ('library' and 'all'); 'karaoke' was unreachable, which is why this is a
--    new function rather than another argument on the old one — the additive
--    contract forbids replacing a function an earlier migration created.
--
--    The karaoke flag itself is unchanged: guest_media_flags.is_karaoke when
--    an operator has curated it, otherwise the guest_is_karaoke() heuristic
--    over title/file_name/object_key. 'karaoke' and 'library' are therefore
--    exact complements, and their union is exactly 'all'.
--
--    Bound on work is unchanged: queries under 3 or over 100 characters do no
--    database work at all, a single-token query matches the exact lexeme only
--    (a lone prefix would seq-scan), and the limit is clamped to 1..25.
-- ---------------------------------------------------------------------------
DO $outer$
BEGIN
  IF to_regprocedure('public.guest_search_library_mode(text,text,integer,integer)') IS NULL THEN
    EXECUTE $fn$
      CREATE FUNCTION public.guest_search_library_mode(
        p_q TEXT,
        p_mode TEXT DEFAULT 'library',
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
        -- Anything unrecognised falls back to the pre-existing behaviour
        -- (non-karaoke only) rather than widening the result set.
        v_mode    TEXT := lower(btrim(coalesce(p_mode, 'library')));
      BEGIN
        v_limit  := least(greatest(coalesce(p_limit, 25), 1), 25);
        v_offset := greatest(coalesce(p_offset, 0), 0);
        v_q      := btrim(coalesce(p_q, ''));

        IF v_mode NOT IN ('karaoke', 'library', 'all') THEN
          v_mode := 'library';
        END IF;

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
          AND (
            v_mode = 'all'
            OR (v_mode = 'karaoke'
                AND coalesce(f.is_karaoke,
                             public.guest_is_karaoke(r.title, r.file_name, r.object_key)) = true)
            OR (v_mode = 'library'
                AND coalesce(f.is_karaoke,
                             public.guest_is_karaoke(r.title, r.file_name, r.object_key)) = false)
          )
        ORDER BY coalesce(nullif(btrim(r.title), ''), r.file_name), r.id
        LIMIT v_limit
        OFFSET v_offset;
      END;
      $body$;

    REVOKE ALL ON FUNCTION public.guest_search_library_mode(text, text, integer, integer)
      FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.guest_search_library_mode(text, text, integer, integer)
      TO service_role;
    $fn$;
  END IF;
END
$outer$;

COMMENT ON FUNCTION public.guest_search_library_mode(text, text, integer, integer) IS
  'Read-only search over the venue''s own R2/Cloudflare catalogue, filtered by media mode. p_mode: karaoke = karaoke only, library = non-karaoke only, all = both. Default library matches the pre-existing guest_search_library(p_include_karaoke => false) result set. Karaoke and library are exact complements; their union is all.';