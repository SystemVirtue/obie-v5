// Client for the guest-request edge function.
//
// Deliberately independent of @shared/supabase-client: guest mode must not
// pull in kiosk session, credit, or queue logic. It only needs the project URL
// and anon key to reach the edge function.

const FUNCTIONS_URL = `${import.meta.env.VITE_SUPABASE_URL || ''}/functions/v1/guest-request`;
const ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

export type GuestSource = 'cloudflare' | 'youtube';

export interface GuestSearchResult {
  id: string;
  source: GuestSource;
  /** What gets posted back on request; the server resolves it to a row. */
  source_id: string;
  title: string;
  artist: string | null;
  duration: number | null;
  thumbnail: string | null;
  url: string;
  public_url: string | null;
  is_karaoke: boolean;
  youtube_id: string | null;
}

/** Which sources the venue has switched on. Guests can only narrow these. */
export interface GuestSourceAvailability {
  karaoke: boolean;
  youtube: boolean;
}

export interface GuestSearchResponse {
  results: GuestSearchResult[];
  sources: GuestSourceAvailability;
}

export interface GuestActiveRequest {
  title: string;
  artist: string | null;
  position: number | null;
  queue_type: string | null;
}

export interface GuestQueueRow {
  kind: 'now_playing' | 'next';
  title: string | null;
  artist: string | null;
  thumbnail: string | null;
  position: number | null;
  queue_type: string | null;
}

export interface GuestSessionInfo {
  token: string;
  expiresAt: number;
  playerId: string;
  sessionMinutes: number;
  maxActiveRequests: number;
  requestLane: string;
  /** Server-side source switches, so the page only offers what is available. */
  sources: GuestSourceAvailability;
}

/** Every error the RPC or function can produce, plus transport failures. */
export type GuestErrorCode =
  | 'feature_disabled'
  | 'session_expired'
  | 'player_offline'
  | 'request_already_active'
  | 'duplicate_in_queue'
  | 'rate_limited'
  | 'queue_full'
  | 'server_error'
  | 'network_error'
  | 'bad_request';

export class GuestError extends Error {
  readonly code: GuestErrorCode;
  readonly active?: GuestActiveRequest | null;
  readonly retryAfter?: number | null;

  constructor(
    code: GuestErrorCode,
    message: string,
    options?: { active?: GuestActiveRequest | null; retryAfter?: number | null }
  ) {
    super(message);
    this.name = 'GuestError';
    this.code = code;
    this.active = options?.active ?? null;
    this.retryAfter = options?.retryAfter ?? null;
  }
}

/** User-facing copy for each failure mode. */
export function guestErrorMessage(error: GuestError): string {
  switch (error.code) {
    case 'request_already_active':
      // Fixed copy: the venue sign says exactly this.
      return 'You already have a request in the queue';
    case 'duplicate_in_queue':
      return 'That song is already in the queue';
    case 'rate_limited': {
      const minutes = error.retryAfter ? Math.max(1, Math.ceil(error.retryAfter / 60)) : null;
      return minutes
        ? `Too many requests — try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
        : 'Too many requests — please try again later';
    }
    case 'queue_full':
      return 'The queue is full right now — try again in a moment';
    case 'player_offline':
      return 'The jukebox is offline right now';
    case 'feature_disabled':
      return 'Song requests are not available at this venue';
    case 'session_expired':
      return 'Your session has ended — scan the QR code again';
    default:
      return 'Something went wrong — please try again';
  }
}

interface FunctionResponse {
  ok?: boolean;
  error_code?: string;
  message?: string;
  [key: string]: unknown;
}

const KNOWN_CODES: GuestErrorCode[] = [
  'feature_disabled',
  'session_expired',
  'player_offline',
  'request_already_active',
  'duplicate_in_queue',
  'rate_limited',
  'queue_full',
  'server_error',
  'bad_request',
];

async function call(body: Record<string, unknown>, token?: string): Promise<FunctionResponse> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (ANON_KEY) {
    headers.apikey = ANON_KEY;
    // The gateway needs the anon key; an authenticated guest call replaces it
    // with the session token, which the function verifies itself.
    headers.Authorization = `Bearer ${token ?? ANON_KEY}`;
  } else if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetch(FUNCTIONS_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  } catch {
    throw new GuestError('network_error', 'Network request failed');
  }

  let payload: FunctionResponse;
  try {
    payload = await response.json();
  } catch {
    throw new GuestError('server_error', `Unexpected response (${response.status})`);
  }

  if (payload?.ok === false || !response.ok) {
    const code = (payload?.error_code ?? 'server_error') as GuestErrorCode;
    const safeCode: GuestErrorCode = KNOWN_CODES.includes(code) ? code : 'server_error';
    throw new GuestError(safeCode, payload?.message ?? safeCode, {
      active: payload?.active_title
        ? {
            title: String(payload.active_title),
            artist: (payload.active_artist as string | null) ?? null,
            position: (payload.active_position as number | null) ?? null,
            queue_type: null,
          }
        : null,
      retryAfter: (payload?.retry_after as number | null) ?? null,
    });
  }

  return payload;
}

function normaliseResult(row: Record<string, unknown>): GuestSearchResult {
  const url = String(row.url ?? row.public_url ?? '');
  return {
    id: String(row.id ?? ''),
    source: row.source === 'youtube' ? 'youtube' : 'cloudflare',
    // Functions deployed before YouTube existed returned only public_url, so
    // fall back to it rather than posting an empty identifier.
    source_id: String(row.source_id ?? row.public_url ?? ''),
    title: String(row.title ?? ''),
    artist: (row.artist as string | null) ?? null,
    duration: (row.duration as number | null) ?? null,
    thumbnail: (row.thumbnail as string | null) ?? null,
    url,
    public_url: (row.public_url as string | null) ?? null,
    is_karaoke: row.is_karaoke === true,
    youtube_id: (row.youtube_id as string | null) ?? null,
  };
}

function normaliseSources(
  raw: unknown,
  fallback: GuestSourceAvailability
): GuestSourceAvailability {
  if (!raw || typeof raw !== 'object') return fallback;
  const value = raw as { karaoke_enabled?: unknown; youtube_enabled?: unknown };
  return {
    karaoke: value.karaoke_enabled !== false,
    youtube: value.youtube_enabled === true,
  };
}

/** Exchange a venue QR token for a time-limited session. */
export async function startGuestSession(
  venueToken: string,
  deviceId: string
): Promise<GuestSessionInfo> {
  const payload = await call({ action: 'session', venue_token: venueToken, device_id: deviceId });
  const settings = (payload.settings ?? {}) as Record<string, unknown>;

  return {
    token: String(payload.token),
    expiresAt: new Date(String(payload.expires_at)).getTime(),
    playerId: String(payload.player_id),
    sessionMinutes: Number(settings.session_minutes ?? 180),
    maxActiveRequests: Number(settings.max_active_requests_per_device ?? 1),
    requestLane: String(settings.request_lane ?? 'priority'),
    // The session nests the source switches under `search_*`; the search
    // response reports them unsuffixed. Rename so both paths agree.
    sources: normaliseSources(
      {
        karaoke_enabled: settings.search_karaoke_enabled,
        youtube_enabled: settings.search_youtube_enabled,
      },
      { karaoke: true, youtube: false }
    ),
  };
}

/**
 * Search. The returned `sources` is what the server actually allowed, not what
 * was asked for — a guest can only narrow the venue's switches, never widen
 * them — so the caller can drop a chip the venue has just turned off.
 */
export async function searchMedia(
  token: string,
  query: string,
  options: { karaoke: boolean; youtube: boolean }
): Promise<GuestSearchResponse> {
  const payload = await call(
    { action: 'search', q: query, karaoke: options.karaoke, youtube: options.youtube },
    token
  );
  return {
    results: Array.isArray(payload.results)
      ? (payload.results as Record<string, unknown>[]).map(normaliseResult)
      : [],
    sources: normaliseSources(payload.sources, { karaoke: true, youtube: false }),
  };
}

export async function requestSong(
  token: string,
  result: GuestSearchResult
): Promise<{ queueItemId: string; position: number | null }> {
  const payload = await call(
    {
      action: 'request',
      // source_id is the stable identifier the edge function resolves back to a
      // media_items row: the R2 public URL for library rows, youtube:<videoId>
      // for YouTube rows.
      source_id: result.source_id,
      title: result.title,
      artist: result.artist,
      url: result.url,
      duration: result.duration,
      thumbnail: result.thumbnail,
      source_type: result.source,
    },
    token
  );

  return {
    queueItemId: String(payload.queue_item_id ?? ''),
    position: (payload.position as number | null) ?? null,
  };
}

export interface GuestStatus {
  active: GuestActiveRequest | null;
  activeCount: number;
  maxActive: number;
  queue: GuestQueueRow[];
}

export async function fetchGuestStatus(token: string): Promise<GuestStatus> {
  const payload = await call({ action: 'status' }, token);
  const active = (payload.active as GuestActiveRequest | null) ?? null;
  return {
    active,
    // Fall back to the pre-active_count shape if the deployed function is older
    // than this client, so a guest is never blocked while under the cap.
    activeCount: Number(payload.active_count ?? (active ? 1 : 0)),
    maxActive: Math.max(1, Number(payload.max_active ?? 1)),
    queue: Array.isArray(payload.queue) ? (payload.queue as GuestQueueRow[]) : [],
  };
}
