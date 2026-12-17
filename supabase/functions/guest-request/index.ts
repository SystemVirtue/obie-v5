// Guest Request Edge Function
//
// Public, unauthenticated entry point for guest kiosk mode. A guest scans a
// venue QR code, exchanges the venue token for a short-lived signed session,
// searches the media library, and adds one song to the priority queue.
//
// Isolation contract:
//   - This function only ever calls guest_* RPCs. It never touches queue_add,
//     playlists, credits, freeplay, or any admin surface directly.
//   - All mutating decisions (rate limits, duplicates, capacity, lane choice)
//     live in the SQL RPC so they are atomic and auditable in one place.
//   - Nothing here runs unless a guest_settings row exists and is enabled.
//
// Secrets: GUEST_SESSION_SECRET (required, >= 32 chars). No token is logged.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { signToken, timingSafeEqual, verifyToken, type GuestClaims } from './token.ts';
import {
  looksLikeKaraoke,
  mergeSearchResults,
  type SearchResult,
} from '../_shared/search-merge.ts';
import {
  createSignedR2Url,
  getR2ObjectKeyFromUrl,
  R2_URL_TTL,
} from '../_shared/r2-signing.ts';
import { resolveKeylessAllowed } from '../_shared/keyless-setting.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIN_SECRET_LENGTH = 32;
const MAX_QUERY_LENGTH = 100;
const MIN_QUERY_LENGTH = 3;
/** Sources a guest may request from. media_items.source_type has no CHECK. */
const GUEST_SOURCE_TYPES = ['cloudflare', 'youtube'];

// Error codes the kiosk page knows how to word. Anything else is reported as a
// generic server error so an unexpected string cannot leak through to the UI.
const GUEST_ERROR_CODES = [
  'feature_disabled',
  'session_expired',
  'player_offline',
  'request_already_active',
  'duplicate_in_queue',
  'rate_limited',
  'queue_full',
  'staged_full',
  'not_found',
  'invalid_media',
  'name_too_short',
  'bad_request',
  'server_error',
];

function env(name: string): string {
  return (Deno.env.get(name) ?? '').trim();
}

const SUPABASE_URL = env('SUPABASE_URL');
const SERVICE_ROLE_KEY = env('SUPABASE_SERVICE_ROLE_KEY') || env('SUPABASE_SERVICE_KEY');
const SESSION_SECRET = env('GUEST_SESSION_SECRET');
const ALLOWED_ORIGINS = env('GUEST_APP_ORIGIN')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

/* ------------------------------------------------------------------ cors */

function isAllowedOrigin(origin: string): boolean {
  if (!origin) return false;
  const normalised = origin.replace(/\/+$/, '');
  if (ALLOWED_ORIGINS.includes(normalised)) return true;
  // Local development against the kiosk dev server.
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalised);
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
    'Cache-Control': 'no-store',
  };
  // Echo only a known origin; anything else gets no CORS grant and is blocked
  // by the browser.
  if (isAllowedOrigin(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/* ----------------------------------------------------------------- token */

// Session tokens live in ./token.ts so they can be unit-tested without
// booting the HTTP server.

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.headers.get('cf-connecting-ip')?.trim() ?? req.headers.get('x-real-ip')?.trim() ?? 'unknown';
}

/* ------------------------------------------------------------- supabase */

function db() {
  return createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { 'x-client-info': 'guest-request' } },
  });
}

interface GuestSettingsRow {
  player_id: string;
  guest_requests_enabled: boolean;
  session_minutes: number;
  max_active_requests_per_device: number;
  request_lane: string;
  flood_limit_per_hour: number;
  venue_token: string | null;
  previous_venue_token: string | null;
}

const SETTINGS_COLUMNS =
  'player_id, guest_requests_enabled, session_minutes, max_active_requests_per_device, ' +
  'request_lane, flood_limit_per_hour, venue_token, previous_venue_token';

/**
 * Resolve the venue that owns `venueToken`. Comparison happens in JS in
 * constant time so a timing side channel cannot be used to recover the token.
 */
async function resolveVenue(
  supabase: ReturnType<typeof db>,
  venueToken: string
): Promise<{ settings: GuestSettingsRow; matchedPrevious: boolean } | null> {
  const { data, error } = await supabase
    .from('guest_settings')
    .select(SETTINGS_COLUMNS)
    .eq('guest_requests_enabled', true);

  if (error || !data) return null;

  for (const row of data as unknown as GuestSettingsRow[]) {
    if (row.venue_token && timingSafeEqual(row.venue_token, venueToken)) {
      return { settings: row, matchedPrevious: false };
    }
  }
  for (const row of data as unknown as GuestSettingsRow[]) {
    if (row.previous_venue_token && timingSafeEqual(row.previous_venue_token, venueToken)) {
      return { settings: row, matchedPrevious: true };
    }
  }
  return null;
}

interface GuestSearchSettings {
  karaoke_enabled: boolean;
  youtube_enabled: boolean;
}

/**
 * The guest UI's three mutually-exclusive media modes. 'karaoke' and 'library'
 * are exact complements over the venue's own catalogue, and 'all' is their
 * union, so a song can never be unreachable in every mode.
 */
type GuestSearchMode = 'karaoke' | 'library' | 'all';

interface GuestModeAvailability {
  karaoke: boolean;
  library: boolean;
  all: boolean;
}

/**
 * Which media modes this venue can actually deliver.
 *
 * The venue's own non-karaoke catalogue always exists, so 'library' is always
 * offered — with YouTube switched off it simply contains no YouTube rows.
 * 'karaoke' needs the Cloudflare karaoke collection, and 'all' only means
 * something once both collections are reachable. Modes that cannot be honoured
 * are reported as unavailable so the guest UI hides them rather than offering a
 * tap that returns nothing.
 */
function availableModes(sources: GuestSearchSettings): GuestModeAvailability {
  return {
    karaoke: sources.karaoke_enabled,
    library: true,
    all: sources.karaoke_enabled && sources.youtube_enabled,
  };
}

/**
 * Pick the mode to run, clamped to what the venue allows. A guest can only
 * narrow what the venue offers; an unavailable or unrecognised request falls
 * back to the widest mode that is available.
 */
function resolveMode(requested: unknown, modes: GuestModeAvailability): GuestSearchMode {
  const value = typeof requested === 'string' ? requested.trim().toLowerCase() : '';
  if (value === 'karaoke' && modes.karaoke) return 'karaoke';
  if (value === 'library' && modes.library) return 'library';
  if (value === 'all' && modes.all) return 'all';
  if (modes.all) return 'all';
  if (modes.karaoke) return 'karaoke';
  return 'library';
}

/**
 * The mode a request is asking for. Clients that predate the three-way mode
 * sent the old inclusive karaoke boolean, where `true` meant "karaoke
 * alongside everything" (= all) and `false` meant "non-karaoke only"
 * (= library), so those requests keep their existing result set.
 */
function requestedMode(body: Record<string, unknown>): unknown {
  return typeof body.mode === 'string' ? body.mode : body.karaoke === true ? 'all' : 'library';
}

/** True when the RPC itself is absent, i.e. this function shipped first. */
function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return (
    error.code === '42883' ||
    error.code === 'PGRST202' ||
    (error.message ?? '').includes('Could not find the function')
  );
}

/**
 * Source availability for a venue, read from guest_search_settings.
 *
 * A missing row means "use the defaults" (both sources available), which is the
 * opposite of guest_settings where a missing row disables guest mode. Guest
 * mode itself is still gated only by guest_settings.guest_requests_enabled.
 *
 * A read failure — including the table not existing yet, if this function is
 * deployed ahead of the migration — falls back to Cloudflare only, which is
 * exactly the behaviour guests had before YouTube was added. Degrading that way
 * keeps a configuration problem from turning into a broken kiosk.
 */
async function resolveSearchSettings(
  supabase: ReturnType<typeof db>,
  playerId: string
): Promise<GuestSearchSettings> {
  const { data, error } = await supabase
    .from('guest_search_settings')
    .select('karaoke_enabled, youtube_enabled')
    .eq('player_id', playerId)
    .maybeSingle();

  if (error) {
    console.error('[guest-request] search settings read failed:', error.code ?? 'unknown');
    return { karaoke_enabled: false, youtube_enabled: false };
  }
  if (!data) return { karaoke_enabled: true, youtube_enabled: true };

  const row = data as { karaoke_enabled?: boolean | null; youtube_enabled?: boolean | null };
  return {
    karaoke_enabled: row.karaoke_enabled !== false,
    youtube_enabled: row.youtube_enabled !== false,
  };
}

/** Fire-and-forget housekeeping; never affects the response. */
function opportunisticallyPurge(supabase: ReturnType<typeof db>): void {
  if (Math.random() > 0.05) return;
  void (async () => {
    try {
      await supabase.rpc('guest_purge_old_rows', { p_max_rows: 50 });
    } catch {
      // Housekeeping is best effort.
    }
  })();
}

/* ------------------------------------------------------------ validation */

function badRequest(req: Request, message: string): Response {
  return json(req, { ok: false, error_code: 'bad_request', message }, 400);
}

function readString(body: Record<string, unknown>, key: string, max = 500): string | null {
  const value = body[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

/* --------------------------------------------------------------- actions */

async function handleSession(req: Request, body: Record<string, unknown>) {
  const venueToken = readString(body, 'venue_token', 200);
  const deviceId = readString(body, 'device_id', 64);

  if (!venueToken) return badRequest(req, 'venue_token is required');
  if (!deviceId || !UUID_RE.test(deviceId)) return badRequest(req, 'device_id must be a UUID');

  const supabase = db();

  const venue = await resolveVenue(supabase, venueToken);
  if (!venue) {
    // Deliberately indistinguishable from a disabled venue.
    return json(req, { ok: false, error_code: 'feature_disabled' }, 404);
  }

  const { settings } = venue;
  const ipHash = await sha256Hex(`${clientIp(req)}:${settings.player_id}`);
  const sources = await resolveSearchSettings(supabase, settings.player_id);

  // Flood protection: cap how many sessions one address can open per hour.
  if (settings.flood_limit_per_hour > 0) {
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count } = await supabase
      .from('guest_sessions')
      .select('id', { count: 'exact', head: true })
      .eq('player_id', settings.player_id)
      .eq('ip_hash', ipHash)
      .gte('created_at', since);

    if ((count ?? 0) >= settings.flood_limit_per_hour) {
      return json(req, { ok: false, error_code: 'rate_limited', retry_after: 3600 }, 429);
    }
  }

  // Reuse a live session for this device so re-scanning does not burn the
  // device's request budget or create session churn.
  const { data: existing } = await supabase
    .from('guest_sessions')
    .select('id, expires_at')
    .eq('player_id', settings.player_id)
    .eq('device_id', deviceId)
    .eq('revoked', false)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  let sessionId: string;
  let expiresAt: string;

  if (existing) {
    sessionId = existing.id;
    expiresAt = existing.expires_at;
  } else {
    const expiry = new Date(Date.now() + settings.session_minutes * 60 * 1000);
    const { data: created, error: insertError } = await supabase
      .from('guest_sessions')
      .insert({
        player_id: settings.player_id,
        device_id: deviceId,
        ip_hash: ipHash,
        expires_at: expiry.toISOString(),
      })
      .select('id, expires_at')
      .single();

    if (insertError || !created) {
      console.error('[guest-request] session insert failed:', insertError?.code ?? 'unknown');
      return json(req, { ok: false, error_code: 'server_error' }, 500);
    }
    sessionId = created.id;
    expiresAt = created.expires_at;
  }

  opportunisticallyPurge(supabase);

  // A name is optional at session time: the guest page prompts for it once it
  // has a token, so a first-time visitor is never blocked by the session call.
  const username = readString(body, 'username', 24);
  if (username) {
    const named = await db().rpc('guest_set_display_name', {
      p_player_id: settings.player_id,
      p_device_id: deviceId,
      p_display_name: username,
    });
    if (named.error) {
      console.error('[guest-request] set_display_name failed:', named.error.code ?? 'unknown');
    }
  }

  const myRequests = await readMyRequests(supabase, settings.player_id, deviceId);

  const token = await signToken(
    {
      sid: sessionId,
      pid: settings.player_id,
      did: deviceId,
      exp: Math.floor(new Date(expiresAt).getTime() / 1000),
    },
    SESSION_SECRET
  );

  return json(req, {
    ok: true,
    token,
    expires_at: expiresAt,
    player_id: settings.player_id,
    // Reported at boot so the guest page can render the mode selector before
    // the first keystroke, rather than after.
    modes: availableModes(sources),
    // null until the guest picks a name, which is what triggers the prompt.
    display_name: myRequests.display_name,
    staged: myRequests.staged,
    settings: {
      session_minutes: settings.session_minutes,
      max_active_requests_per_device: settings.max_active_requests_per_device,
      request_lane: settings.request_lane,
      // Lets the guest page render only the source switches the venue allows.
      search_karaoke_enabled: sources.karaoke_enabled,
      search_youtube_enabled: sources.youtube_enabled,
    },
  });
}

interface LibraryRow {
  id: string;
  title: string;
  artist: string | null;
  duration: number | null;
  thumbnail: string | null;
  public_url: string | null;
  is_karaoke: boolean | null;
  youtube_id: string | null;
}

interface R2FileRow {
  id: string;
  bucket_name: string;
  object_key: string;
  public_url: string;
  thumbnail: string | null;
}

interface ScraperVideo {
  id?: string;
  title?: string;
  artist?: string;
  duration?: number;
  thumbnail?: string;
  thumbnailUrl?: string;
  url?: string;
}

/**
 * Map a guest_search_library row into the shape the guest page consumes.
 *
 * source_id stays the R2 public URL for library rows: that is the identifier
 * guest_request_song already resolves back to a media_items row, so the
 * request path is byte-for-byte what it was before YouTube existed.
 */
async function mapLibraryRow(row: LibraryRow, file: R2FileRow): Promise<SearchResult> {
  const mediaBaseUrl = env('CLOUDFLARE_R2_PUBLIC_URL');
  const signingKey = env('R2_URL_SIGNING_PRIVATE_KEY');
  const thumbnailKey = file.thumbnail
    ? getR2ObjectKeyFromUrl(file.thumbnail, mediaBaseUrl)
    : null;
  const thumbnail = thumbnailKey
    ? await createSignedR2Url(
        thumbnailKey,
        mediaBaseUrl,
        signingKey,
        R2_URL_TTL.thumbnail,
      )
    : null;
  return {
    id: row.id,
    source: 'cloudflare',
    source_id: `cloudflare:${file.object_key}`,
    source_type: 'cloudflare',
    title: row.title,
    artist: row.artist,
    duration: row.duration,
    thumbnail,
    url: file.public_url,
    public_url: file.public_url,
    is_karaoke: row.is_karaoke === true,
    youtube_id: row.youtube_id,
  };
}

/** A YouTube search outcome plus which provider actually answered it. */
interface YouTubeSearchOutcome {
  results: SearchResult[];
  /** `null` means the standard YouTube Data API path served the query. */
  provider: string | null;
}

/**
 * YouTube search, proxied through youtube-scraper exactly the way kiosk-handler
 * does it so API-key rotation and the embeddability filter behave identically.
 *
 * `keylessAllowed` is the venue's `player_settings.keyless_search_enabled`
 * setting. It is forwarded so the scraper may fall back to a keyless provider
 * when every API key is quota-exhausted; when it is false the request is
 * byte-for-byte what it was before the feature existed.
 *
 * Never throws: a YouTube outage or an exhausted API-key pool must not break
 * guest search, which still has the venue's own library to serve.
 */
async function searchYouTube(
  query: string,
  limit: number,
  keylessAllowed: boolean
): Promise<YouTubeSearchOutcome> {
  try {
    const response = await fetch(`${SUPABASE_URL}/functions/v1/youtube-scraper`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      },
      body: JSON.stringify({ query, type: 'search', keyless_allowed: keylessAllowed }),
    });

    if (!response.ok) {
      console.error('[guest-request] youtube search failed:', response.status);
      return { results: [], provider: null };
    }

    const payload = (await response.json()) as { videos?: ScraperVideo[]; provider?: string };
    const videos = Array.isArray(payload?.videos) ? payload.videos : [];
    const provider = typeof payload?.provider === 'string' ? payload.provider : null;

    const results = videos
      .filter((video) => typeof video.id === 'string' && video.id.length > 0)
      .slice(0, limit)
      .map((video) => {
        const videoId = String(video.id);
        const duration = Number(video.duration);
        return {
          id: `youtube:${videoId}`,
          source: 'youtube' as const,
          source_id: `youtube:${videoId}`,
          source_type: 'youtube' as const,
          title: String(video.title ?? '').slice(0, 300),
          artist: video.artist ? String(video.artist).slice(0, 300) : null,
          duration: Number.isFinite(duration) && duration > 0 ? Math.trunc(duration) : null,
          thumbnail: video.thumbnail || video.thumbnailUrl || null,
          url: video.url || `https://www.youtube.com/watch?v=${videoId}`,
          public_url: null,
          is_karaoke: looksLikeKaraoke(video.title),
        };
      });

    return { results, provider };
  } catch (error) {
    console.error(
      '[guest-request] youtube search error:',
      error instanceof Error ? error.message : 'unknown'
    );
    return { results: [], provider: null };
  }
}

async function handleSearch(req: Request, claims: GuestClaims, body: Record<string, unknown>) {
  const rawQuery = typeof body.q === 'string' ? body.q.trim() : '';
  if (rawQuery.length < MIN_QUERY_LENGTH) return json(req, { ok: true, results: [] });
  if (rawQuery.length > MAX_QUERY_LENGTH) return badRequest(req, 'query too long');

  const limit = Number.isFinite(Number(body.limit)) ? Number(body.limit) : 25;
  const offset = Number.isFinite(Number(body.offset)) ? Number(body.offset) : 0;
  const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), 25);
  const boundedOffset = Math.max(Math.trunc(offset), 0);

  const supabase = db();
  const sources = await resolveSearchSettings(supabase, claims.pid);

  // A guest can only ever narrow what the venue allows, never widen it: the
  // mode is clamped against the same settings, so flipping a switch in the
  // admin UI takes effect on the guest's next search with no redeploy.
  const modes = availableModes(sources);
  const mode = resolveMode(requestedMode(body), modes);
  // With the toggles replaced by a mode, YouTube is simply present whenever the
  // venue has it on; the mode decides which of its rows qualify.
  const includeYouTube = sources.youtube_enabled;

  let { data, error } = await supabase.rpc('guest_search_library_mode', {
    p_q: rawQuery,
    p_mode: mode,
    p_limit: boundedLimit,
    p_offset: boundedOffset,
  });

  if (error && isMissingFunction(error)) {
    // Deployed ahead of the migration: fall back to the boolean RPC so search
    // keeps working. 'karaoke' degrades to the full catalogue rather than
    // failing, which is the closest thing the old function can do.
    const legacy = await supabase.rpc('guest_search_library', {
      p_q: rawQuery,
      p_include_karaoke: mode !== 'library',
      p_limit: boundedLimit,
      p_offset: boundedOffset,
    });
    data = legacy.data;
    error = legacy.error;
  }

  if (error) {
    console.error('[guest-request] search failed:', error.code ?? 'unknown');
    return json(req, { ok: false, error_code: 'server_error' }, 500);
  }

  const libraryRows = (Array.isArray(data) ? data : []) as LibraryRow[];
  const filesById = new Map<string, R2FileRow>();
  if (libraryRows.length) {
    const { data: files, error: filesError } = await supabase
      .from('r2_files')
      .select('id, bucket_name, object_key, public_url, thumbnail')
      .in('id', libraryRows.map((row) => row.id));
    if (filesError) {
      console.error('[guest-request] R2 search enrichment failed:', filesError.code ?? 'unknown');
      return json(req, { ok: false, error_code: 'server_error' }, 500);
    }
    for (const file of (files ?? []) as R2FileRow[]) filesById.set(file.id, file);
  }

  const library: SearchResult[] = [];
  for (const row of libraryRows) {
    const file = filesById.get(row.id);
    if (!file) {
      console.error('[guest-request] R2 search result is missing its source file');
      return json(req, { ok: false, error_code: 'server_error' }, 500);
    }
    library.push(await mapLibraryRow(row, file));
  }

  // The venue's own catalogue is always first, and any YouTube row it already
  // covers is dropped, so a song never appears twice.
  //
  // The keyless setting is only read when YouTube is actually queried, so a
  // venue with YouTube off pays nothing for the feature.
  const keylessAllowed = includeYouTube
    ? await resolveKeylessAllowed(supabase, claims.pid)
    : false;
  const youtubeOutcome = includeYouTube
    ? await searchYouTube(rawQuery, boundedLimit, keylessAllowed)
    : { results: [], provider: null };
  const youtube = youtubeOutcome.results.filter(
    // Karaoke / Singalong is a karaoke-only view, so a YouTube result the
    // heuristics do not read as karaoke has no business in it.
    (row) => mode !== 'karaoke' || row.is_karaoke
  );

  return json(req, {
    ok: true,
    results: mergeSearchResults(library, youtube),
    // Re-reported on every search so a mid-session change by the operator is
    // reflected on the guest's next keystroke, without a re-scan.
    sources,
    modes,
    mode,
    // Which provider answered. 'youtube' is the normal path; anything else means
    // the keyless fallback served this search, which the guest page may note
    // discreetly. No provider configuration is ever included.
    search_provider: youtubeOutcome.provider ?? 'youtube',
  });
}

type GuestDb = ReturnType<typeof db>;

interface MyRequests {
  payload: Record<string, unknown> | null;
  display_name: string | null;
  staged: unknown[];
  staged_limit: number | null;
}

/**
 * One read of guest_my_requests, normalised. Never throws: a failed read
 * degrades to "no staged requests" rather than breaking a request or a poll.
 */
async function readMyRequests(
  supabase: GuestDb,
  playerId: string,
  deviceId: string
): Promise<MyRequests> {
  const { data, error } = await supabase.rpc('guest_my_requests', {
    p_player_id: playerId,
    p_device_id: deviceId,
  });

  if (error) {
    console.error('[guest-request] my_requests failed:', error.code ?? 'unknown');
    return { payload: null, display_name: null, staged: [], staged_limit: null };
  }

  const payload = (data ?? null) as Record<string, unknown> | null;
  const staged = Array.isArray(payload?.staged) ? (payload!.staged as unknown[]) : [];

  return {
    payload,
    display_name: typeof payload?.displayName === 'string' ? payload.displayName : null,
    staged,
    staged_limit: typeof payload?.stagedLimit === 'number' ? payload.stagedLimit : null,
  };
}

/** Promotion is best-effort: a failure must never fail the caller's action. */
async function promoteStaged(supabase: GuestDb, playerId: string): Promise<void> {
  const { error } = await supabase.rpc('guest_promote_staged', { p_player_id: playerId });
  if (error) {
    console.error('[guest-request] promote_staged failed:', error.code ?? 'unknown');
  }
}

async function handleName(req: Request, claims: GuestClaims, body: Record<string, unknown>) {
  const displayName = readString(body, 'display_name', 32);
  if (!displayName) return badRequest(req, 'display_name is required');

  const { data, error } = await db().rpc('guest_set_display_name', {
    p_player_id: claims.pid,
    p_device_id: claims.did,
    p_display_name: displayName,
  });

  if (error) {
    console.error('[guest-request] set_display_name failed:', error.code ?? 'unknown');
    return json(req, { ok: false, error_code: 'server_error' }, 500);
  }

  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  if (!row) return json(req, { ok: false, error_code: 'server_error' }, 500);
  if (!row.ok) return json(req, row, 409);

  const myRequests = await readMyRequests(db(), claims.pid, claims.did);
  return json(req, { ...row, my_requests: myRequests.payload }, 200);
}

/** EDIT FIVE. Cancels a STAGED song only; the queued song is never removable. */
async function handleUnstage(req: Request, claims: GuestClaims, body: Record<string, unknown>) {
  const requestId = readString(body, 'request_id', 64);
  if (!requestId || !UUID_RE.test(requestId)) return badRequest(req, 'request_id must be a UUID');

  const { data, error } = await db().rpc('guest_unstage_request', {
    p_player_id: claims.pid,
    p_device_id: claims.did,
    p_request_id: requestId,
  });

  if (error) {
    console.error('[guest-request] unstage_request failed:', error.code ?? 'unknown');
    return json(req, { ok: false, error_code: 'server_error' }, 500);
  }

  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  if (!row) return json(req, { ok: false, error_code: 'server_error' }, 500);

  return json(req, { ...row, my_requests: row.payload ?? null }, row.ok ? 200 : 409);
}

/** Explicit refresh of the guest's own state, without the full queue snapshot. */
async function handleMine(req: Request, claims: GuestClaims) {
  const supabase = db();
  await promoteStaged(supabase, claims.pid);
  const myRequests = await readMyRequests(supabase, claims.pid, claims.did);

  return json(req, {
    ok: true,
    display_name: myRequests.display_name,
    staged: myRequests.staged,
    staged_limit: myRequests.staged_limit,
    my_requests: myRequests.payload,
  });
}

async function handleRequest(req: Request, claims: GuestClaims, body: Record<string, unknown>) {
  const sourceId = readString(body, 'source_id', 1100);
  if (!sourceId) return badRequest(req, 'source_id is required');
  // Whitelisted: media_items.source_type has no CHECK constraint, so anything
  // else would be stored verbatim. Unknown values fall back to the previous
  // default rather than being rejected, so an older client keeps working.
  const requestedType = typeof body.source_type === 'string' ? body.source_type.slice(0, 40) : '';
  const sourceType = GUEST_SOURCE_TYPES.includes(requestedType)
    ? requestedType
    : sourceId.startsWith('youtube:') ? 'youtube' : 'cloudflare';
  let title = readString(body, 'title', 300);
  let url = readString(body, 'url', 1000);
  let artist = typeof body.artist === 'string' ? body.artist.slice(0, 300) : null;
  let thumbnail = typeof body.thumbnail === 'string' ? body.thumbnail.slice(0, 1000) : null;
  let durationRaw = Number(body.duration);
  let duration = Number.isFinite(durationRaw) && durationRaw > 0 ? Math.trunc(durationRaw) : null;
  let metadata = body.metadata && typeof body.metadata === 'object' ? body.metadata : null;
  let trustedSourceId = sourceId;

  const supabase = db();
  if (sourceType === 'cloudflare') {
    const publicBaseUrl = env('CLOUDFLARE_R2_PUBLIC_URL');
    const objectKey = sourceId.startsWith('cloudflare:')
      ? sourceId.slice('cloudflare:'.length)
      : getR2ObjectKeyFromUrl(sourceId, publicBaseUrl);
    if (!objectKey || objectKey.split('/').some((part) => !part || part === '.' || part === '..')) {
      return json(req, { ok: false, error_code: 'invalid_media' }, 400);
    }

    const { data: file, error: fileError } = await supabase
      .from('r2_files')
      .select('bucket_name, object_key, title, file_name, artist, duration, thumbnail, public_url')
      .eq('bucket_name', env('CLOUDFLARE_R2_BUCKET_NAME') || 'djamms-v1')
      .eq('object_key', objectKey)
      .maybeSingle();
    if (fileError) {
      console.error('[guest-request] R2 request lookup failed:', fileError.code ?? 'unknown');
      return json(req, { ok: false, error_code: 'server_error' }, 500);
    }
    if (!file) return json(req, { ok: false, error_code: 'not_found' }, 404);

    trustedSourceId = `cloudflare:${file.object_key}`;
    title = file.title || file.file_name;
    url = file.public_url;
    artist = file.artist;
    thumbnail = file.thumbnail;
    duration = file.duration;
    metadata = { bucket: file.bucket_name, object_key: file.object_key };
  }

  if (!title) return badRequest(req, 'title is required');
  if (!url) return badRequest(req, 'url is required');

  const { data, error } = await supabase.rpc('guest_request_song', {
    p_player_id: claims.pid,
    p_device_id: claims.did,
    p_session_id: claims.sid,
    p_source_id: trustedSourceId,
    p_title: title,
    p_artist: artist,
    p_url: url,
    p_duration: duration,
    p_thumbnail: thumbnail,
    p_source_type: sourceType,
    p_metadata: metadata,
  });

  if (error) {
    console.error('[guest-request] request_song failed:', error.code ?? 'unknown');
    return json(req, { ok: false, error_code: 'server_error' }, 500);
  }

  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  if (!row) return json(req, { ok: false, error_code: 'server_error' }, 500);

  if (!row.ok && row.error_code === 'request_already_active') {
    // EDIT FOUR: the guest already holds the queue slot, so line the song up
    // behind it rather than turning them away. Promotion happens server-side
    // once the slot frees up, so this works even if they close the page.
    const staged = await supabase.rpc('guest_stage_request', {
      p_player_id: claims.pid,
      p_device_id: claims.did,
      p_session_id: claims.sid,
      p_source_id: trustedSourceId,
      p_title: title,
      p_artist: artist,
      p_url: url,
      p_duration: duration,
      p_thumbnail: thumbnail,
      p_source_type: sourceType,
      p_metadata: metadata,
    });

    const stagedRow = (Array.isArray(staged.data) ? staged.data[0] : staged.data) as
      | Record<string, unknown>
      | null;

    if (staged.error || !stagedRow || !stagedRow.ok) {
      // Staging itself failed (cap reached, unusable media). Say why: the guest
      // is already at the queue limit, so "request already active" would be
      // misleading advice they cannot act on.
      const reason = typeof stagedRow?.error_code === 'string' ? stagedRow.error_code : '';
      const code = GUEST_ERROR_CODES.includes(reason) ? reason : 'request_already_active';
      return json(req, { ...row, ok: false, error_code: code }, code === 'rate_limited' ? 429 : 409);
    }

    return json(req, {
      ...row,
      ok: true,
      // The queue refused, but the request itself succeeded. Clearing the code
      // keeps a successful response from looking like a failure to any caller
      // that reads error_code before ok.
      error_code: null,
      staged: true,
      queue_item_id: null,
      position: null,
      my_requests: stagedRow.payload ?? null,
    }, 200);
  }

  // Whatever the outcome, hand back the guest's full picture so the page can
  // render "#N in the queue" and "My Requests" from one response.
  const myRequests = await readMyRequests(db(), claims.pid, claims.did);

  const status = row.ok ? 200 : row.error_code === 'rate_limited' ? 429 : 409;
  return json(req, { ...row, my_requests: myRequests.payload }, status);
}

async function handleStatus(req: Request, claims: GuestClaims) {
  const supabase = db();

  // Promotion rides on the poll: any guest with the venue open keeps every
  // other guest's queue moving, so a staged song does not depend on the guest
  // who staged it still having the page open.
  await promoteStaged(supabase, claims.pid);

  const [active, snapshot, settings] = await Promise.all([
    supabase.rpc('guest_active_request', { p_player_id: claims.pid, p_device_id: claims.did }),
    supabase.rpc('guest_queue_snapshot', { p_player_id: claims.pid }),
    supabase
      .from('guest_settings')
      .select('max_active_requests_per_device')
      .eq('player_id', claims.pid)
      .maybeSingle(),
  ]);

  if (active.error) {
    console.error('[guest-request] active_request failed:', active.error.code ?? 'unknown');
    return json(req, { ok: false, error_code: 'server_error' }, 500);
  }
  if (snapshot.error) {
    console.error('[guest-request] queue_snapshot failed:', snapshot.error.code ?? 'unknown');
    return json(req, { ok: false, error_code: 'server_error' }, 500);
  }
  // A settings read failure must not break the poll: log it and fall back to
  // the default cap of 1, which is the safe direction (never over-permissive).
  if (settings.error) {
    console.error('[guest-request] settings read failed:', settings.error.code ?? 'unknown');
  }

  const rows = Array.isArray(active.data) ? active.data : active.data ? [active.data] : [];
  const row = (rows[0] ?? null) as {
    active_count?: number;
    title?: string | null;
    artist?: string | null;
    position?: number | null;
    queue_type?: string | null;
  } | null;

  const activeCount = Math.max(0, Number(row?.active_count ?? 0));

  // Read live rather than trusting the token: an operator raising the cap then
  // takes effect on the next poll, without the guest re-scanning the QR.
  // Missing settings fall back to 1, matching the SQL default.
  const settingsRow = settings.data as { max_active_requests_per_device?: number | null } | null;
  const maxActive = Math.max(1, Number(settingsRow?.max_active_requests_per_device ?? 1));

  const myRequests = await readMyRequests(supabase, claims.pid, claims.did);

  return json(req, {
    ok: true,
    active_count: activeCount,
    max_active: maxActive,
    active:
      activeCount > 0 && row
        ? {
            title: row.title ?? '',
            artist: row.artist ?? null,
            position: row.position ?? null,
            queue_type: row.queue_type ?? null,
          }
        : null,
    queue: Array.isArray(snapshot.data) ? snapshot.data : [],
    // EDIT FOUR/FIVE: staged songs and the guest's display name.
    display_name: myRequests.display_name,
    staged: myRequests.staged,
    staged_limit: myRequests.staged_limit,
  });
}

/* ------------------------------------------------------------------ main */

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }

  if (req.method !== 'POST') {
    return json(req, { ok: false, error_code: 'method_not_allowed' }, 405);
  }

  if (!SESSION_SECRET || SESSION_SECRET.length < MIN_SECRET_LENGTH) {
    console.error('[guest-request] GUEST_SESSION_SECRET is missing or too short');
    return json(req, { ok: false, error_code: 'server_error' }, 500);
  }
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    console.error('[guest-request] Supabase credentials are not configured');
    return json(req, { ok: false, error_code: 'server_error' }, 500);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return badRequest(req, 'invalid JSON body');
  }
  if (!body || typeof body !== 'object') return badRequest(req, 'invalid JSON body');

  const action = typeof body.action === 'string' ? body.action : '';

  if (action === 'session') return await handleSession(req, body);

  if (
    action === 'search' || action === 'request' || action === 'status' ||
    action === 'name' || action === 'mine' || action === 'unstage'
  ) {
    const header = req.headers.get('authorization') ?? '';
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const claims = token ? await verifyToken(token, SESSION_SECRET) : null;
    if (!claims) return json(req, { ok: false, error_code: 'session_expired' }, 401);

    if (action === 'search') return await handleSearch(req, claims, body);
    if (action === 'request') return await handleRequest(req, claims, body);
    if (action === 'name') return await handleName(req, claims, body);
    if (action === 'mine') return await handleMine(req, claims);
    if (action === 'unstage') return await handleUnstage(req, claims, body);
    return await handleStatus(req, claims);
  }

  return badRequest(req, `unknown action: ${action || '(none)'}`);
});
