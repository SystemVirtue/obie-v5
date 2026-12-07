-- Functional test of the guest-request RPCs. Runs entirely inside a
-- transaction that is ROLLED BACK, so no local data is modified.
\set ON_ERROR_STOP on
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.assert(cond boolean, msg text) RETURNS void AS $$
BEGIN
  IF cond IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', msg; END IF;
  RAISE NOTICE 'ok: %', msg;
END $$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------- fixtures
UPDATE public.players
   SET status = 'online', last_heartbeat = now()
 WHERE id = '00000000-0000-0000-0000-000000000001';

DELETE FROM public.queue WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.guest_requests WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.guest_sessions WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.guest_settings WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.guest_search_settings WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.r2_files WHERE bucket_name = 'guesttest';

INSERT INTO public.r2_files (bucket_name, object_key, file_name, public_url, title, artist, duration, youtube_id) VALUES
  ('guesttest','pool/01-song-title-1234.mp4','01-song-title-1234.mp4','https://x/1','Song Title 1234','The Band',201,NULL),
  ('guesttest','pool/02-love-story.mp4','02-love-story.mp4','https://x/2','Love Story','Taylor',215,NULL),
  ('guesttest','pool/03-karaoke-love.mp4','03-karaoke-love.mp4','https://x/3','Karaoke Love','Taylor',230,NULL),
  ('guesttest','pool/04-lovely-day.mp4','04-lovely-day.mp4','https://x/4','Lovely Day','Bill',240,NULL),
  ('guesttest','pool/05-song-title-99.mp4','05-song-title-99.mp4','https://x/5','Song Title 99','Other',180,'yt99');

INSERT INTO public.guest_settings (player_id, guest_requests_enabled, request_lane)
VALUES ('00000000-0000-0000-0000-000000000001', true, 'priority');

INSERT INTO public.guest_sessions (id, player_id, device_id, expires_at)
VALUES ('11111111-1111-1111-1111-111111111111',
        '00000000-0000-0000-0000-000000000001',
        '22222222-2222-2222-2222-222222222222',
        now() + interval '180 minutes');
INSERT INTO public.guest_sessions (id, player_id, device_id, expires_at)
VALUES ('44444444-4444-4444-4444-444444444444',
        '00000000-0000-0000-0000-000000000001',
        '33333333-3333-3333-3333-333333333333',
        now() + interval '180 minutes');

-- ------------------------------------------------------- guest_is_karaoke
SELECT pg_temp.assert(public.guest_is_karaoke('Karaoke Love', NULL, NULL), 'karaoke in title');
SELECT pg_temp.assert(public.guest_is_karaoke('x', 'KARAOKE-love.mp4', NULL), 'karaoke in file_name (case-insens)');
SELECT pg_temp.assert(public.guest_is_karaoke(NULL, NULL, 'pool/karaoke-01.mp4'), 'karaoke in object_key');
SELECT pg_temp.assert(NOT public.guest_is_karaoke('Love Story', '02-love-story.mp4', 'pool/02.mp4'), 'not karaoke');
SELECT pg_temp.assert(NOT public.guest_is_karaoke(NULL, NULL, NULL), 'nulls safe');

-- ----------------------------------------------------- guest_search_media
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_media('song title', false, 25, 0)) = 2,
  'multi-token prefix search returns both Song Title tracks (got ' ||
  (SELECT count(*)::text FROM public.guest_search_media('song title', false, 25, 0)) || ')');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_media('song title 12', false, 25, 0)) = 1,
  'narrower prefix narrows results');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_media('lo', false, 25, 0)) = 0,
  'too-short query returns nothing');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_media('', false, 25, 0)) = 0,
  'empty query returns nothing');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_media('!!!', false, 25, 0)) = 0,
  'punctuation-only query returns nothing');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_media('love', false, 25, 0)) = 1,
  'single token love, non-karaoke, matches only Love Story (got ' ||
  (SELECT count(*)::text FROM public.guest_search_media('love', false, 25, 0)) || ')');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_media('love', true, 25, 0)) = 1,
  'karaoke filter isolates Karaoke Love');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_media(repeat('a', 200), false, 25, 0)) = 0,
  'over-long query returns nothing');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_media('song title', false, 1, 0)) = 1,
  'limit honoured');

-- ---------------------------------------- guest_search_settings (defaults)
INSERT INTO public.guest_search_settings (player_id)
VALUES ('00000000-0000-0000-0000-000000000001');
SELECT pg_temp.assert(
  (SELECT karaoke_enabled AND youtube_enabled FROM public.guest_search_settings
    WHERE player_id = '00000000-0000-0000-0000-000000000001'),
  'a settings row with no explicit switches leaves both sources on');
DELETE FROM public.guest_search_settings WHERE player_id = '00000000-0000-0000-0000-000000000001';

-- --------------------------------------- guest_search_library (inclusive)
-- The difference from guest_search_media that matters: p_include_karaoke is
-- inclusive, so true means "karaoke alongside everything else" rather than
-- "karaoke only". These three assertions are the contract the guest-request
-- function relies on.
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library('love', false, 25, 0)) = 1,
  'include_karaoke false hides karaoke (Love Story only, got ' ||
  (SELECT count(*)::text FROM public.guest_search_library('love', false, 25, 0)) || ')');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library('love', true, 25, 0)) = 2,
  'include_karaoke true adds karaoke alongside regular tracks (got ' ||
  (SELECT count(*)::text FROM public.guest_search_library('love', true, 25, 0)) || ')');
SELECT pg_temp.assert(
  (SELECT bool_and(NOT is_karaoke) FROM public.guest_search_library('love', false, 25, 0)),
  'no karaoke rows leak through when include_karaoke is false');

SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library('song title', false, 25, 0)) = 2,
  'multi-token prefix search returns both Song Title tracks');
SELECT pg_temp.assert(
  (SELECT title FROM public.guest_search_library('song title', false, 25, 0) LIMIT 1)
    = 'Song Title 1234',
  'library search is ordered by title');
SELECT pg_temp.assert(
  (SELECT youtube_id FROM public.guest_search_library('song title 99', false, 25, 0) LIMIT 1)
    = 'yt99',
  'library search exposes youtube_id so a duplicate YouTube hit can be dropped');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library('lo', false, 25, 0)) = 0,
  'too-short query returns nothing');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library(repeat('a', 200), false, 25, 0)) = 0,
  'over-long query returns nothing');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library('song title', true, 1, 0)) = 1,
  'limit honoured and clamped');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library('song title', true, 25, 1)) = 1,
  'offset honoured');

-- ------------------------------------ guest_search_library_mode (exclusive)
-- The kiosk mode radio needs karaoke-only, which p_include_karaoke cannot
-- express (it is inclusive). karaoke and library must be exact complements so
-- that their union is 'all' for every query the guest can type, and each half
-- must agree with the boolean RPC it supersedes.
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love','karaoke',25,0)) = 1,
  'karaoke mode returns only the karaoke track (got ' ||
  (SELECT count(*)::text FROM public.guest_search_library_mode('love','karaoke',25,0)) || ')');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love','library',25,0)) = 1,
  'library mode excludes the karaoke track (got ' ||
  (SELECT count(*)::text FROM public.guest_search_library_mode('love','library',25,0)) || ')');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love','all',25,0)) = 2,
  'all mode combines both halves (got ' ||
  (SELECT count(*)::text FROM public.guest_search_library_mode('love','all',25,0)) || ')');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love','all',25,0)) =
  (SELECT count(*) FROM public.guest_search_library_mode('love','karaoke',25,0))
  + (SELECT count(*) FROM public.guest_search_library_mode('love','library',25,0)),
  'karaoke + library partition all mode exactly');
SELECT pg_temp.assert(
  (SELECT bool_and(is_karaoke) FROM public.guest_search_library_mode('love','karaoke',25,0)),
  'karaoke mode leaks no non-karaoke row');
SELECT pg_temp.assert(
  (SELECT bool_and(NOT is_karaoke) FROM public.guest_search_library_mode('love','library',25,0)),
  'library mode leaks no karaoke row');

-- Equivalence with the boolean RPC: the mode RPC is a superset, so any drift
-- here would silently change search results between old and new callers.
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love','library',25,0)) =
  (SELECT count(*) FROM public.guest_search_library('love', false, 25, 0)),
  'library mode matches guest_search_library(include_karaoke false)');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love','all',25,0)) =
  (SELECT count(*) FROM public.guest_search_library('love', true, 25, 0)),
  'all mode matches guest_search_library(include_karaoke true)');
SELECT pg_temp.assert(
  (SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '')
     FROM public.guest_search_library_mode('love','library',25,0)) =
  (SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '')
     FROM (SELECT id FROM public.guest_search_library('love', false, 25, 0)) s),
  'library mode returns the identical result set, not merely the same size');
SELECT pg_temp.assert(
  (SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '')
     FROM public.guest_search_library_mode('song title','library',25,0)) =
  (SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '')
     FROM (SELECT id FROM public.guest_search_library('song title', false, 25, 0)) s),
  'multi-token queries stay equivalent between the two RPCs');

SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love','nonsense',25,0)) = 1,
  'an unrecognised mode degrades to library rather than failing');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love')) = 1,
  'the default mode is library');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love',NULL,25,0)) = 1,
  'a null mode degrades to library');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('lo','all',25,0)) = 0,
  'mode search rejects a too-short query');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode(repeat('a', 200),'all',25,0)) = 0,
  'mode search rejects an over-long query');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love','all',1,0)) = 1,
  'mode search honours and clamps the limit');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_search_library_mode('love','all',25,1)) = 1,
  'mode search honours the offset');
SELECT pg_temp.assert(
  (SELECT title FROM public.guest_search_library_mode('love','all',25,0) LIMIT 1) = 'Karaoke Love',
  'mode search keeps the shared title ordering');
SELECT pg_temp.assert(
  (SELECT youtube_id FROM public.guest_search_library_mode('song title 99','library',25,0) LIMIT 1)
    = 'yt99',
  'mode search still exposes youtube_id for duplicate suppression');

-- ------------------------------------------------- guest_queue_snapshot
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_queue_snapshot('00000000-0000-0000-0000-000000000001')
    WHERE kind = 'next') = 0,
  'snapshot has no next rows on empty queue');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_queue_snapshot('00000000-0000-0000-0000-000000000001')) <= 1,
  'snapshot has at most the now-playing row on empty queue');

-- --------------------------------------------------- guest_request_song
SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/01-song-title-1234.mp4',
     'Song Title 1234','The Band','https://x/1',201,'https://x/t.jpg')),
  'first request succeeds');

SELECT pg_temp.assert(
  (SELECT "position" FROM public.guest_queue_snapshot('00000000-0000-0000-0000-000000000001')
    WHERE kind = 'next' ORDER BY 1 LIMIT 1) = 0,
  'snapshot shows the queued item as the next row');
SELECT pg_temp.assert(
  (SELECT queue_type FROM public.guest_queue_snapshot('00000000-0000-0000-0000-000000000001')
    WHERE kind = 'next' LIMIT 1) = 'priority',
  'guest requests land in the priority lane');

SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/02-love-story.mp4',
     'Love Story','Taylor','https://x/2',215,NULL)) = 'request_already_active',
  'second request from same device blocked');
SELECT pg_temp.assert(
  (SELECT active_title FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/02-love-story.mp4',
     'Love Story','Taylor','https://x/2',215,NULL)) = 'Song Title 1234',
  'blocked response names the active song');

SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '33333333-3333-3333-3333-333333333333',
     '44444444-4444-4444-4444-444444444444',
     'cloudflare:guesttest/pool/01-song-title-1234.mp4',
     'Song Title 1234','The Band','https://x/1',201,NULL)) = 'duplicate_in_queue',
  'different device, same song -> duplicate_in_queue');

SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '33333333-3333-3333-3333-333333333333',
     '44444444-4444-4444-4444-444444444444',
     'cloudflare:guesttest/pool/02-love-story.mp4',
     'Love Story','Taylor','https://x/2',215,NULL)),
  'different device, different song succeeds');

-- Re-scan same device_id -> still blocked, not a second request.
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/03-karaoke-love.mp4',
     'Karaoke Love','Taylor','https://x/3',230,NULL)) = 'request_already_active',
  'same device after rescan stays blocked');

-- Admin removes the queue row -> device may request again.
DELETE FROM public.queue
 WHERE media_item_id = (SELECT gr.media_item_id FROM public.guest_requests gr
                         JOIN public.queue q ON q.id = gr.queue_item_id
                        WHERE gr.device_id = '22222222-2222-2222-2222-222222222222');
SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/03-karaoke-love.mp4',
     'Karaoke Love','Taylor','https://x/3',230,NULL)),
  'allowed again after admin removal');

-- Expiry / kill switches.
UPDATE public.guest_sessions
   SET expires_at = now() - interval '1 second'
 WHERE id = '11111111-1111-1111-1111-111111111111';
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/04-lovely-day.mp4',
     'Lovely Day','Bill','https://x/4',240,NULL)) = 'session_expired',
  'expired session rejected');
UPDATE public.guest_sessions
   SET expires_at = now() + interval '180 minutes'
 WHERE id = '11111111-1111-1111-1111-111111111111';

-- Unknown session id.
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '99999999-9999-9999-9999-999999999999',
     'cloudflare:guesttest/pool/04-lovely-day.mp4',
     'Lovely Day','Bill','https://x/4',240,NULL)) = 'session_expired',
  'unknown session rejected');

-- Revoked session.
UPDATE public.guest_sessions SET revoked = true WHERE id = '11111111-1111-1111-1111-111111111111';
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/04-lovely-day.mp4',
     'Lovely Day','Bill','https://x/4',240,NULL)) = 'session_expired',
  'revoked session rejected');
UPDATE public.guest_sessions SET revoked = false WHERE id = '11111111-1111-1111-1111-111111111111';

-- Feature disabled.
UPDATE public.guest_settings SET guest_requests_enabled = false
 WHERE player_id = '00000000-0000-0000-0000-000000000001';
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/04-lovely-day.mp4',
     'Lovely Day','Bill','https://x/4',240,NULL)) = 'feature_disabled',
  'feature_disabled honoured');
UPDATE public.guest_settings SET guest_requests_enabled = true
 WHERE player_id = '00000000-0000-0000-0000-000000000001';

-- Missing settings row == disabled.
DELETE FROM public.guest_settings WHERE player_id = '00000000-0000-0000-0000-000000000001';
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/04-lovely-day.mp4',
     'Lovely Day','Bill','https://x/4',240,NULL)) = 'feature_disabled',
  'missing settings row means disabled');
INSERT INTO public.guest_settings (player_id, guest_requests_enabled, request_lane)
VALUES ('00000000-0000-0000-0000-000000000001', true, 'priority');

-- Player offline (stale heartbeat).
DELETE FROM public.guest_requests WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.queue WHERE player_id = '00000000-0000-0000-0000-000000000001';
UPDATE public.players SET last_heartbeat = now() - interval '90 seconds'
 WHERE id = '00000000-0000-0000-0000-000000000001';
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/04-lovely-day.mp4',
     'Lovely Day','Bill','https://x/4',240,NULL)) = 'player_offline',
  'stale heartbeat -> player_offline');
UPDATE public.players SET last_heartbeat = now()
 WHERE id = '00000000-0000-0000-0000-000000000001';

-- Rate limit: 1 per window.
UPDATE public.guest_settings
   SET rate_limit_count = 1, rate_limit_window_seconds = 3600
 WHERE player_id = '00000000-0000-0000-0000-000000000001';
SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/04-lovely-day.mp4',
     'Lovely Day','Bill','https://x/4',240,NULL)),
  'rate-limit fixture: request 1 allowed');
DELETE FROM public.queue WHERE player_id = '00000000-0000-0000-0000-000000000001';
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/05-song-title-99.mp4',
     'Song Title 99','Other','https://x/5',180,NULL)) = 'rate_limited',
  'rate_limited on second request in window');
SELECT pg_temp.assert(
  (SELECT retry_after FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/05-song-title-99.mp4',
     'Song Title 99','Other','https://x/5',180,NULL)) BETWEEN 1 AND 3600,
  'retry_after is a sane number of seconds');
UPDATE public.guest_settings SET rate_limit_count = 0
 WHERE player_id = '00000000-0000-0000-0000-000000000001';

-- Queue capacity.
UPDATE public.player_settings SET priority_queue_limit = 1
 WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.guest_requests WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.queue WHERE player_id = '00000000-0000-0000-0000-000000000001';
SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/04-lovely-day.mp4',
     'Lovely Day','Bill','https://x/4',240,NULL)),
  'capacity fixture: request 1 allowed');
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '33333333-3333-3333-3333-333333333333',
     '44444444-4444-4444-4444-444444444444',
     'cloudflare:guesttest/pool/05-song-title-99.mp4',
     'Song Title 99','Other','https://x/5',180,NULL)) = 'queue_full',
  'queue_full when priority lane is full');

-- ------------------------------------------------- guest_active_request
SELECT pg_temp.assert(
  (SELECT title FROM public.guest_active_request(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222')) = 'Lovely Day',
  'guest_active_request returns the active song');

-- --------------------------------- adjustable per-device request cap
-- Headroom in the lane, so capacity is never what blocks these requests.
UPDATE public.player_settings SET priority_queue_limit = 10
 WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.guest_requests WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.queue WHERE player_id = '00000000-0000-0000-0000-000000000001';
UPDATE public.guest_settings SET max_active_requests_per_device = 1
 WHERE player_id = '00000000-0000-0000-0000-000000000001';

-- Idle: still exactly one row, so the client never handles a missing row.
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_active_request(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222')) = 1,
  'guest_active_request returns exactly one row when idle');
SELECT pg_temp.assert(
  (SELECT active_count FROM public.guest_active_request(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222')) = 0,
  'idle active_count is 0');
SELECT pg_temp.assert(
  (SELECT title FROM public.guest_active_request(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222')) IS NULL,
  'idle active details are null');

-- Cap of 1 (the default): one request, then blocked.
SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/01-song-title-1234.mp4',
     'Song Title 1234','The Band','https://x/1',201,NULL)),
  'cap 1: first request allowed');
SELECT pg_temp.assert(
  (SELECT active_count FROM public.guest_active_request(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222')) = 1,
  'active_count is 1 while under a cap of 1');
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/02-love-story.mp4',
     'Love Story','Taylor','https://x/2',215,NULL)) = 'request_already_active',
  'cap 1: second request blocked');

-- Raising the cap applies to the very next request, with no re-scan.
UPDATE public.guest_settings SET max_active_requests_per_device = 2
 WHERE player_id = '00000000-0000-0000-0000-000000000001';
SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/02-love-story.mp4',
     'Love Story','Taylor','https://x/2',215,NULL)),
  'cap 2: second request now allowed');
SELECT pg_temp.assert(
  (SELECT active_count FROM public.guest_active_request(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222')) = 2,
  'active_count tracks both waiting requests');
SELECT pg_temp.assert(
  (SELECT title FROM public.guest_active_request(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222')) = 'Song Title 1234',
  'active details name the request closest to playing');
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/03-karaoke-love.mp4',
     'Karaoke Love','Taylor','https://x/3',230,NULL)) = 'request_already_active',
  'cap 2: third request blocked');

-- Lowering the cap is enforced immediately too.
UPDATE public.guest_settings SET max_active_requests_per_device = 1
 WHERE player_id = '00000000-0000-0000-0000-000000000001';
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_request_song(
     '00000000-0000-0000-0000-000000000001',
     '22222222-2222-2222-2222-222222222222',
     '11111111-1111-1111-1111-111111111111',
     'cloudflare:guesttest/pool/03-karaoke-love.mp4',
     'Karaoke Love','Taylor','https://x/3',230,NULL)) = 'request_already_active',
  'cap lowered to 1 blocks immediately');

-- -------------------------------------------------- guest_purge_old_rows
SELECT pg_temp.assert(
  public.guest_purge_old_rows(100) >= 0,
  'purge runs and returns a count');

-- Every request wrote exactly one guest_requests row per allowed request.
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_requests
    WHERE player_id = '00000000-0000-0000-0000-000000000001') =
  (SELECT count(*) FROM public.queue
    WHERE player_id = '00000000-0000-0000-0000-000000000001'
      AND requested_by = 'guest'),
  'guest_requests rows match guest queue rows');

-- --------------------------- guest_profiles / staged requests (EDIT FOUR)
-- A guest holds one song in the priority queue at a time, so a second request
-- must be parked rather than refused, and must then be promoted automatically
-- once the guest's queue slot empties.
DELETE FROM public.guest_staged_requests WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.guest_profiles        WHERE player_id = '00000000-0000-0000-0000-000000000001';

SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_set_display_name(
     '00000000-0000-0000-0000-000000000001',
     '11111111-1111-1111-1111-111111111111', 'A')) = 'name_too_short',
  'a one-character display name is refused');
SELECT pg_temp.assert(
  (SELECT display_name FROM public.guest_set_display_name(
     '00000000-0000-0000-0000-000000000001',
     '11111111-1111-1111-1111-111111111111', '  Mike  ')) = 'Mike',
  'display name is trimmed and stored');
SELECT pg_temp.assert(
  (SELECT display_name FROM public.guest_set_display_name(
     '00000000-0000-0000-0000-000000000001',
     '11111111-1111-1111-1111-111111111111', 'Mikey')) = 'Mikey',
  'renaming the same device replaces the previous name');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_profiles
    WHERE player_id = '00000000-0000-0000-0000-000000000001') = 1,
  'one profile row per device, never a duplicate');
SELECT pg_temp.assert(
  (SELECT length(display_name) FROM public.guest_set_display_name(
     '00000000-0000-0000-0000-000000000001',
     '11111111-1111-1111-1111-111111111111', repeat('x', 40))) = 24,
  'an over-long display name is truncated to 24 characters');

-- A device that has never been named reports a null display name.
SELECT pg_temp.assert(
  (public.guest_my_requests('00000000-0000-0000-0000-000000000001',
                            '55555555-5555-5555-5555-555555555555')->>'displayName') IS NULL,
  'an unnamed device has no display name');
SELECT pg_temp.assert(
  jsonb_typeof(public.guest_my_requests('00000000-0000-0000-0000-000000000001',
                                        '55555555-5555-5555-5555-555555555555')->'staged') = 'array',
  'staged is always an array, never null');
SELECT pg_temp.assert(
  (public.guest_my_requests('00000000-0000-0000-0000-000000000001',
                            '55555555-5555-5555-5555-555555555555')->'active')
    = 'null'::jsonb,
  'active is null when the guest has nothing in the queue');

SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_stage_request(
     '00000000-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555',
     NULL, 'stage-a', 'Staged Song', 'Staged Artist', 'https://x/sa', 190, NULL)),
  'a song can be staged while nothing is active');
SELECT pg_temp.assert(
  jsonb_array_length(public.guest_my_requests(
    '00000000-0000-0000-0000-000000000001',
    '55555555-5555-5555-5555-555555555555')->'staged') = 1,
  'the staged song appears in the payload');
SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_stage_request(
     '00000000-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555',
     NULL, 'stage-a', 'Staged Song', 'Staged Artist', 'https://x/sa', 190, NULL)),
  're-staging the same song is an idempotent success');
SELECT pg_temp.assert(
  jsonb_array_length(public.guest_my_requests(
    '00000000-0000-0000-0000-000000000001',
    '55555555-5555-5555-5555-555555555555')->'staged') = 1,
  're-staging does not create a second row');
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_stage_request(
     '00000000-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555',
     NULL, NULL, 'No Source', NULL, 'https://x/ns', NULL, NULL)) = 'invalid_media',
  'staging without a source id is rejected');
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_stage_request(
     '00000000-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555',
     NULL, 'no-url', 'No Url', NULL, NULL, NULL, NULL)) = 'invalid_media',
  'staging without a url is rejected (media_items.url is NOT NULL)');

-- Cap: five staged rows per device.
INSERT INTO public.guest_staged_requests
  (player_id, device_id, source_id, title, url, source_type)
SELECT '00000000-0000-0000-0000-000000000001',
       '55555555-5555-5555-5555-555555555555',
       'filler-' || i, 'Filler ' || i, 'https://x/filler/' || i, 'cloudflare'
FROM generate_series(1,4) i;
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_stage_request(
     '00000000-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555',
     NULL, 'stage-over', 'Over', NULL, 'https://x/over', NULL, NULL)) = 'staged_full',
  'the staged cap is enforced');

-- Cancel (EDIT FIVE) removes only staged rows.
SELECT pg_temp.assert(
  (SELECT ok FROM public.guest_unstage_request(
     '00000000-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555',
     (SELECT id FROM public.guest_staged_requests
       WHERE player_id = '00000000-0000-0000-0000-000000000001'
         AND source_id = 'stage-a'))),
  'a staged request can be cancelled');
SELECT pg_temp.assert(
  (SELECT error_code FROM public.guest_unstage_request(
     '00000000-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555',
     gen_random_uuid())) = 'not_found',
  'cancelling a request that is not yours is refused');
SELECT pg_temp.assert(
  (SELECT count(*) FROM public.guest_staged_requests
    WHERE player_id = '00000000-0000-0000-0000-000000000001') = 4,
  'exactly one staged row was removed');

-- Promotion: nothing moves while the guest is active, and the next staged song
-- goes in once the guest's queue slot frees up.
DELETE FROM public.guest_staged_requests
  WHERE player_id = '00000000-0000-0000-0000-000000000001'
    AND source_id <> 'filler-1';
DELETE FROM public.guest_requests WHERE player_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM public.queue WHERE player_id = '00000000-0000-0000-0000-000000000001';

-- Earlier sections spend the per-device request allowance, so lift it here;
-- the promotion path is not what the rate limiter is being tested for.
UPDATE public.guest_settings SET rate_limit_count = 100
 WHERE player_id = '00000000-0000-0000-0000-000000000001';

DELETE FROM public.guest_sessions
 WHERE player_id = '00000000-0000-0000-0000-000000000001'
   AND device_id = '55555555-5555-5555-5555-555555555555';

INSERT INTO public.guest_sessions (player_id, device_id, expires_at)
VALUES ('00000000-0000-0000-0000-000000000001',
        '55555555-5555-5555-5555-555555555555', now() + interval '2 hours');

DO $$
DECLARE
  p CONSTANT UUID := '00000000-0000-0000-0000-000000000001';
  d CONSTANT UUID := '55555555-5555-5555-5555-555555555555';
  v_sid UUID;
  r RECORD;
BEGIN
  SELECT id INTO v_sid FROM public.guest_sessions
   WHERE player_id = p AND device_id = d LIMIT 1;

  SELECT * INTO r FROM public.guest_request_song(
    p, d, v_sid, 'promo-a', 'Now Playing', 'Artist', 'https://x/pa', 200, NULL);

  PERFORM pg_temp.assert(r.ok, 'the guest''s own request enters the queue');
  PERFORM pg_temp.assert(
    public.guest_promote_staged(p) = 0,
    'nothing is promoted while the guest has an active request');

  UPDATE public.queue SET played_at = now() WHERE id = r.queue_item_id;

  PERFORM pg_temp.assert(
    public.guest_promote_staged(p) = 1,
    'the staged song is promoted once the guest''s slot frees up');
  PERFORM pg_temp.assert(
    (public.guest_my_requests(p, d)->'active'->>'title') = 'Filler 1',
    'the promoted song is the oldest staged one');
  PERFORM pg_temp.assert(
    jsonb_array_length(public.guest_my_requests(p, d)->'staged') = 0,
    'promotion clears the staged row');
  PERFORM pg_temp.assert(
    public.guest_promote_staged(p) = 0,
    'promotion is idempotent and promotes one song per device');
END $$;

-- -- ------------------------------------------------- function privilege lockdown
-- Supabase grants EXECUTE to anon/authenticated by default on every new
-- function in public, so a bare "REVOKE ... FROM PUBLIC" leaves the function
-- callable by anon. Only guest_queue_snapshot (public now-playing) may be
-- anon-callable; everything else is service_role only.
SELECT pg_temp.assert(
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'guest\_%'
      AND has_function_privilege('anon', p.oid, 'EXECUTE')) = 1,
  'anon can execute exactly one guest function');

SELECT pg_temp.assert(
  has_function_privilege('anon', 'public.guest_queue_snapshot(uuid)', 'EXECUTE'),
  'the anon-executable function is guest_queue_snapshot');

SELECT pg_temp.assert(
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'guest\_%'
      AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) = 0,
  'authenticated can execute no guest function');

SELECT pg_temp.assert(
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'guest\_%'
      AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE')) = 0,
  'service_role can execute every guest function');

SELECT pg_temp.assert(
  (SELECT count(*) FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')
      AND table_name IN ('guest_settings','guest_sessions',
                         'guest_requests','guest_media_flags',
                         'guest_profiles','guest_staged_requests')) = 0,
  'anon/authenticated hold no privileges on guest tables');

\echo '=== ALL GUEST RPC TESTS PASSED ==='
ROLLBACK;
