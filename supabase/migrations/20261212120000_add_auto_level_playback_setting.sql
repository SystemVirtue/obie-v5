ALTER TABLE public.player_settings
  ADD COLUMN IF NOT EXISTS auto_level_enabled BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.player_settings.auto_level_enabled IS
  'Apply dynamic compression and makeup gain to HTML video playback to reduce loudness differences between tracks.';
