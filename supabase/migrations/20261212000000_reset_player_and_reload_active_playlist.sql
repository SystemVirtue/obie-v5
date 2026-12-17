SET lock_timeout = '5s';
SET statement_timeout = '30s';

CREATE FUNCTION public.reset_player_and_reload_active_playlist(
  p_player_id UUID
)
RETURNS TABLE(loaded_count INTEGER, playlist_name TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_playlist_id UUID;
  v_playlist_name TEXT;
  v_loaded_count INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('queue_' || p_player_id::text));

  SELECT pl.id, pl.name
    INTO v_playlist_id, v_playlist_name
  FROM public.players p
  JOIN public.playlists pl
    ON pl.id = p.active_playlist_id
   AND pl.player_id = p.id
  WHERE p.id = p_player_id;

  IF v_playlist_id IS NULL THEN
    RAISE EXCEPTION 'Active playlist not found for this player';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.playlist_items pi
    WHERE pi.playlist_id = v_playlist_id
      AND public.media_has_playable_route(pi.media_item_id)
  ) THEN
    RAISE EXCEPTION 'Active playlist has no playable media';
  END IF;

  PERFORM public.queue_clear(p_player_id, NULL);

  UPDATE public.player_status
  SET
    current_media_id = NULL,
    state = 'idle',
    progress = 0,
    now_playing_index = -1,
    queue_head_position = 0,
    source = 'youtube',
    local_url = NULL,
    playback_started_at = NULL,
    playback_error = NULL,
    playback_error_code = NULL,
    playback_error_at = NULL,
    last_recovery_reason = NULL,
    last_updated = NOW()
  WHERE player_id = p_player_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Player status not found';
  END IF;

  SELECT loaded.loaded_count
    INTO v_loaded_count
  FROM public.load_playlist(p_player_id, v_playlist_id, 0, FALSE) AS loaded;

  IF v_loaded_count < 1 THEN
    RAISE EXCEPTION 'Active playlist has no playable media';
  END IF;

  RETURN QUERY SELECT v_loaded_count, v_playlist_name;
END;
$function$;

REVOKE ALL ON FUNCTION public.reset_player_and_reload_active_playlist(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_player_and_reload_active_playlist(UUID) TO service_role;

RESET lock_timeout;
RESET statement_timeout;
