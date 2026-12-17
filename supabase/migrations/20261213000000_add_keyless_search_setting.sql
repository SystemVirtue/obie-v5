-- Keyless YouTube search fallback — administrator-controlled, per venue.
--
-- Additive only: the live jukebox runs on this same database, so the whole
-- change is one nullable-safe column with a default. Every existing row keeps
-- the current behaviour (fallback off) the moment this is applied.
--
-- Scope note: the additive-migration gate (scripts/check-additive-migration.mjs)
-- encodes the *guest-requests* contract — "add guest_* objects and nothing else".
-- This migration deliberately touches public.player_settings, exactly like
-- 20261212120000_add_auto_level_playback_setting.sql, so the gate does not
-- apply to it. The lock guards below are still included because the gate is
-- right that a migration must bound its own lock wait on a live database.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

ALTER TABLE public.player_settings
  ADD COLUMN IF NOT EXISTS keyless_search_enabled BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.player_settings.keyless_search_enabled IS
  'When true, kiosk and guest search fall back to a configured keyless provider (Invidious/Piped) if every YouTube Data API v3 key is quota-exhausted. Also requires a keyless instance to be configured in Edge Function secrets; API keys are never exposed to clients.';
