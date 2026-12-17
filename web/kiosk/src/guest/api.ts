// Client for the guest-request edge function.
//
// Deliberately independent of @shared/supabase-client: guest mode must not
// pull in kiosk session, credit, or queue logic. It only needs the project URL
// and anon key to reach the edge function.

const FUNCTIONS_URL = `${import.meta.env.VITE_SUPABASE_URL || ''}/functions/v1/guest-request`;
const ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

export type GuestSource = 'cloudflare' | 'youtube';

/**
 * The three mutually-exclusive media modes. 'karaoke' and 'library' are exact
 * complements over the venue's own catalogue; 'all' is their union.
 */
export type GuestSearchMode = 'karaoke' | 'library' | 'all';

export const GUEST_SEARCH_MODES: readonly GuestSearchMode[] = ['karaoke', 'library', 'all'];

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

/** Which of the three media modes this venue can actually deliver. */
export type GuestModeAvailability = Record<GuestSearchMode, boolean>;

/**
 * Fallback availability, derived from the source switches alone. Used when the
 * deployed function is older than this client and reports no `modes`, so the
 * selector still hides what the venue cannot serve.
 */
function deriveModes(sources: GuestSourceAvailability): GuestModeAvailability {
  return {
    karaoke: sources.karaoke,
    library: true,
    all: sources.karaoke && sources.youtube,
  };
}

function normaliseModes(
  raw: unknown,
  fallback: GuestModeAvailability
): GuestModeAvailability {
  if (!raw || typeof raw !== 'object') return fallback;
  const value = raw as Record<string, unknown>;
  return {
    karaoke: value.karaoke === true,
    library: value.library !== false,
    all: value.all === true,
  };
}

/**
 * Pick a mode to run. Mirrors the server's clamp: an unavailable or
 * unrecognised choice falls back to the widest mode this venue offers.
 */
export function resolveGuestMode(
  wanted: GuestSearchMode,
  modes: GuestModeAvailability
): GuestSearchMode {
  if (modes[wanted]) return wanted;
  if (modes.all) return 'all';
  if (modes.karaoke) return 'karaoke';
  return 'library';
}

export interface GuestSearchResponse {
  results: GuestSearchResult[];
  sources: GuestSourceAvailability;
  modes: GuestModeAvailability;
  /** The mode the server actually ran, after clamping to the venue's limits. */
  mode: GuestSearchMode;
  /**
   * Which provider answered the search. `'youtube'` is the normal YouTube Data
   * API path; anything else means the venue's keyless fallback served it, which
   * the guest page may note discreetly.
   */
  provider: string;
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
  /** Server-side mode availability, so the selector hides unusable modes. */
  modes: GuestModeAvailability;
  /** null until the guest picks a name; the page prompts when it is null. */
  displayName: string | null;
  staged: GuestStagedRequest[];
}

/**
 * A song the guest picked while their queue slot was still occupied. The
 * server moves it into the queue on its own once the slot frees up.
 */
export interface GuestStagedRequest {
  id: string;
  title: string;
  artist: string | null;
  sourceType: GuestSource;
  duration: number | null;
  thumbnail: string | null;
  createdAt: string;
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
  | 'staged_full'
  | 'not_found'
  | 'invalid_media'
  | 'name_too_short'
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
      // Only reached if staging was refused: the song could not be lined up
      // behind the one already playing.
      return 'You already have a request in the queue';
    case 'staged_full':
      return 'You already have the maximum number of songs lined up';
    case 'invalid_media':
      return 'That song cannot be requested — try another';
    case 'not_found':
      return 'That request is no longer queued';
    case 'name_too_short':
      return 'Please use at least 2 characters';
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
  'staged_full',
  'not_found',
  'invalid_media',
  'name_too_short',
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

/** The guest's own snapshot: display name plus the songs lined up behind them. */
export interface GuestMyRequests {
  displayName: string | null;
  staged: GuestStagedRequest[];
  stagedLimit: number | null;
}

function normaliseStaged(raw: unknown): GuestStagedRequest[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const row = (entry ?? {}) as Record<string, unknown>;
    return {
      id: String(row.id ?? ''),
      title: String(row.title ?? ''),
      artist: (row.artist as string | null) ?? null,
      sourceType: row.sourceType === 'youtube' ? 'youtube' : 'cloudflare',
      duration: (row.duration as number | null) ?? null,
      thumbnail: (row.thumbnail as string | null) ?? null,
      createdAt: String(row.createdAt ?? ''),
    };
  });
}

/**
 * Normalises the `guest_my_requests` payload. Accepts either the bare payload
 * or the wrapper the function returns, so callers can pass `my_requests`,
 * `payload`, or the whole response body.
 */
function normaliseMyRequests(raw: unknown): GuestMyRequests {
  const source = (raw ?? {}) as Record<string, unknown>;
  const body = (source.my_requests ?? source.payload ?? source) as Record<string, unknown>;
  return {
    displayName: typeof body.displayName === 'string' ? body.displayName : null,
    staged: normaliseStaged(body.staged),
    stagedLimit: typeof body.stagedLimit === 'number' ? body.stagedLimit : null,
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

  // The session nests the source switches under `search_*`; the search
  // response reports them unsuffixed. Rename so both paths agree.
  const sources = normaliseSources(
    {
      karaoke_enabled: settings.search_karaoke_enabled,
      youtube_enabled: settings.search_youtube_enabled,
    },
    { karaoke: true, youtube: false }
  );

  return {
    token: String(payload.token),
    expiresAt: new Date(String(payload.expires_at)).getTime(),
    playerId: String(payload.player_id),
    sessionMinutes: Number(settings.session_minutes ?? 180),
    maxActiveRequests: Number(settings.max_active_requests_per_device ?? 1),
    requestLane: String(settings.request_lane ?? 'priority'),
    sources,
    modes: normaliseModes(payload.modes, deriveModes(sources)),
    displayName: typeof payload.display_name === 'string' ? payload.display_name : null,
    staged: normaliseStaged(payload.staged),
  };
}

/** EDIT FOUR: a name the venue can call the guest by. Trimmed server-side. */
export async function setGuestDisplayName(token: string, displayName: string): Promise<string | null> {
  const payload = await call({ action: 'name', display_name: displayName }, token);
  return typeof payload.display_name === 'string' ? payload.display_name : null;
}

/** EDIT FIVE. Only staged songs can be cancelled; the queued one cannot. */
export async function cancelStagedRequest(
  token: string,
  requestId: string
): Promise<GuestMyRequests> {
  const payload = await call({ action: 'unstage', request_id: requestId }, token);
  return normaliseMyRequests(payload);
}

/** Refresh the guest's own state without pulling the whole queue snapshot. */
export async function fetchMyRequests(token: string): Promise<GuestMyRequests> {
  const payload = await call({ action: 'mine' }, token);
  return normaliseMyRequests(payload);
}

/**
 * Search one media mode. The returned `sources`/`modes` are what the server
 * actually allowed, not what was asked for — a guest can only narrow the
 * venue's switches, never widen them — so the caller can drop an option the
 * venue has just turned off.
 */
export async function searchMedia(
  token: string,
  query: string,
  options: { mode: GuestSearchMode }
): Promise<GuestSearchResponse> {
  const payload = await call({ action: 'search', q: query, mode: options.mode }, token);
  const sources = normaliseSources(payload.sources, { karaoke: true, youtube: false });
  const modes = normaliseModes(payload.modes, deriveModes(sources));
  const mode = resolveGuestMode(
    typeof payload.mode === 'string' ? (payload.mode as GuestSearchMode) : options.mode,
    modes
  );

  return {
    results: Array.isArray(payload.results)
      ? (payload.results as Record<string, unknown>[]).map(normaliseResult)
      : [],
    sources,
    modes,
    mode,
    provider: typeof payload.search_provider === 'string' ? payload.search_provider : 'youtube',
  };
}

export interface GuestRequestOutcome {
  queueItemId: string | null;
  position: number | null;
  /**
   * True when the guest already held the queue slot and the song was lined up
   * behind it instead. It will be promoted server-side, not by this page.
   */
  staged: boolean;
  myRequests: GuestMyRequests;
}

export async function requestSong(
  token: string,
  result: GuestSearchResult
): Promise<GuestRequestOutcome> {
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
    queueItemId: payload.queue_item_id ? String(payload.queue_item_id) : null,
    position: (payload.position as number | null) ?? null,
    staged: payload.staged === true,
    myRequests: normaliseMyRequests(payload),
  };
}

export interface GuestStatus {
  active: GuestActiveRequest | null;
  activeCount: number;
  maxActive: number;
  queue: GuestQueueRow[];
  displayName: string | null;
  staged: GuestStagedRequest[];
  stagedLimit: number | null;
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
    displayName: typeof payload.display_name === 'string' ? payload.display_name : null,
    staged: normaliseStaged(payload.staged),
    stagedLimit: typeof payload.staged_limit === 'number' ? payload.staged_limit : null,
  };
}
