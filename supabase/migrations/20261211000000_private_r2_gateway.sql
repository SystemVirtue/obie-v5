-- Remove direct anonymous access to the R2 catalogue. Edge Functions that
-- serve kiosk search and signed media URLs use the service-role client.
DROP POLICY IF EXISTS "Anon can read r2_files" ON public.r2_files;
REVOKE ALL ON TABLE public.r2_files FROM anon;

-- Persist only canonical Worker URLs. Signed query parameters are minted
-- per-request and are never stored in database rows.
UPDATE public.r2_files
SET public_url = regexp_replace(
  public_url,
  '^https?://[^/]+[.]r2[.]dev',
  'https://cloudflare.djamms.app',
  'i'
)
WHERE public_url ~* '^https?://[^/]+[.]r2[.]dev(/|$)';

UPDATE public.r2_files
SET thumbnail = regexp_replace(
  thumbnail,
  '^https?://[^/]+[.]r2[.]dev',
  'https://cloudflare.djamms.app',
  'i'
)
WHERE thumbnail ~* '^https?://[^/]+[.]r2[.]dev(/|$)';

UPDATE public.media_items
SET url = regexp_replace(
  url,
  '^https?://[^/]+[.]r2[.]dev',
  'https://cloudflare.djamms.app',
  'i'
)
WHERE url ~* '^https?://[^/]+[.]r2[.]dev(/|$)';

UPDATE public.media_items
SET thumbnail = regexp_replace(
  thumbnail,
  '^https?://[^/]+[.]r2[.]dev',
  'https://cloudflare.djamms.app',
  'i'
)
WHERE thumbnail ~* '^https?://[^/]+[.]r2[.]dev(/|$)';

UPDATE public.media_playback_overrides
SET playback_url = regexp_replace(
  playback_url,
  '^https?://[^/]+[.]r2[.]dev',
  'https://cloudflare.djamms.app',
  'i'
)
WHERE playback_url ~* '^https?://[^/]+[.]r2[.]dev(/|$)';

UPDATE public.player_status
SET local_url = regexp_replace(
  local_url,
  '^https?://[^/]+[.]r2[.]dev',
  'https://cloudflare.djamms.app',
  'i'
)
WHERE local_url ~* '^https?://[^/]+[.]r2[.]dev(/|$)';

UPDATE public.player_settings
SET cloudflare_r2_public_url = regexp_replace(
  cloudflare_r2_public_url,
  '^https?://[^/]+[.]r2[.]dev/?$',
  'https://cloudflare.djamms.app',
  'i'
)
WHERE cloudflare_r2_public_url ~* '^https?://[^/]+[.]r2[.]dev/?$';
