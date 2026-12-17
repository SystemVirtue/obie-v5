// Shared Supabase Client and Types
// Used by all three frontend apps

import { createClient, SupabaseClient, RealtimeChannel } from '@supabase/supabase-js';

// =============================================================================
// TYPES
// =============================================================================

export interface Player {
  id: string;
  name: string;
  status: 'offline' | 'online' | 'error';
  last_heartbeat: string;
  active_playlist_id: string | null;
  priority_player_id?: string | null;
  priority_endpoint_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlayerEndpoint {
  endpoint_id: string;
  player_id: string;
  session_id: string;
  role: 'master' | 'slave';
  status: 'connected' | 'disconnected';
  origin: string | null;
  user_agent: string | null;
  connected_at: string;
  last_seen: string;
  disconnected_at: string | null;
  identify_until: string | null;
  created_at: string;
  updated_at: string;
}

export interface Playlist {
  id: string;
  player_id: string;
  name: string;
  description: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface PlaylistItem {
  id: string;
  playlist_id: string;
  position: number;
  media_item_id: string;
  added_at: string;
}

export interface MediaItem {
  id: string;
  source_id: string;
  source_type: string;
  title: string;
  artist: string | null;
  url: string;
  duration: number | null;
  thumbnail: string | null;
  fetched_at: string;
  metadata: Record<string, any>;
  youtube_id?: string | null;
  youtube_playability_status?: 'unknown' | 'playable' | 'embed_blocked' | 'restricted' | 'unavailable' | 'invalid' | 'check_failed';
  youtube_playability_reason?: string | null;
  youtube_playability_checked_at?: string | null;
  youtube_embeddable?: boolean | null;
  youtube_oembed_ok?: boolean | null;
  youtube_last_error_code?: string | null;
  youtube_last_error_at?: string | null;
  excluded_from_playback?: boolean;
  excluded_reason?: string | null;
  excluded_at?: string | null;
  replacement_media_item_id?: string | null;
}

export interface QueueItem {
  id: string;
  player_id: string;
  type: 'normal' | 'priority';
  media_item_id: string;
  position: number;
  requested_by: string | null;
  requested_at: string;
  played_at: string | null;
  reserved_at?: string | null;
  started_at?: string | null;
  failed_at?: string | null;
  retry_count?: number;
  last_error?: string | null;
  last_error_at?: string | null;
  expires_at: string;
  media_item?: MediaItem; // Joined data
}

export interface PlayerStatus {
  player_id: string;
  state: 'idle' | 'playing' | 'paused' | 'error' | 'loading';
  progress: number;
  current_media_id: string | null;
  now_playing_index: number;
  queue_head_position: number;
  last_updated: string;
  playback_started_at?: string | null;
  playback_error?: string | null;
  playback_error_code?: string | null;
  playback_error_at?: string | null;
  last_recovery_reason?: string | null;
  current_media?: MediaItem; // Joined data
  /** 'youtube' = normal iframe mode (default); 'local' = yt-dlp download; 'cloudflare' = R2 bucket */
  source?: 'youtube' | 'local' | 'cloudflare';
  /** Public URL for non-YouTube playback (yt-dlp download or Cloudflare R2 video) */
  local_url?: string | null;
}

/** One entry in the slideshow manifest (cached from the Supabase Storage slideshow folder). */
export interface SlideshowMediaItem {
  /** Public URL of the image or video file */
  url: string;
  /** Media kind; inferred from the file extension when omitted */
  type?: 'image' | 'video';
  /** Optional display name, only used for the admin preview list */
  title?: string;
}

export interface PlayerSettings {
  player_id: string;
  loop: boolean;
  shuffle: boolean;
  volume: number;
  auto_level_enabled?: boolean;
  freeplay: boolean;
  karaoke_mode?: boolean;
  coin_per_song: number;
  branding: {
    name: string;
    logo: string;
    theme: string;
  };
  search_enabled: boolean;
  max_queue_size: number;
  priority_queue_limit: number;
  kiosk_coin_acceptor_enabled?: boolean;
  kiosk_coin_acceptor_connected?: boolean;
  kiosk_coin_acceptor_device_id?: string | null;
  kiosk_show_virtual_coin_button?: boolean;
  player_mode?: 'iframe' | 'ytm_desktop';
  cloudflare_enabled?: boolean;
  /**
   * When true, kiosk and guest search fall back to a configured keyless
   * provider (Invidious/Piped) if every YouTube Data API v3 key is
   * quota-exhausted. Requires a keyless instance to be configured in Edge
   * Function secrets. Defaults to false, i.e. the pre-feature behaviour.
   */
  keyless_search_enabled?: boolean;
  /** @deprecated R2 origin is configured server-side; retained for older rows/clients. */
  cloudflare_r2_public_url?: string | null;
  silence_skip_enabled?: boolean;
  silence_skip_tail_seconds?: number;
  silence_skip_duration_ms?: number;
  silence_skip_threshold?: number;
  /** When true the player renders a slideshow overlay on top of the now-playing video */
  slideshow_enabled?: boolean;
  /** Supabase Storage folder prefix scanned for slideshow media (source of truth) */
  slideshow_folder?: string | null;
  /** Cached manifest of `slideshow_folder`, so players never list Storage directly */
  slideshow_media?: SlideshowMediaItem[];
  /** How long each still image is shown, in seconds */
  slideshow_image_seconds?: number;
  /** Fade in/out duration between slides, in milliseconds */
  slideshow_fade_ms?: number;
}

export interface KioskSession {
  session_id: string;
  player_id: string;
  credits: number;
  last_active: string;
  created_at: string;
  ip_address: string | null;
  user_agent: string | null;
}

export interface SystemLog {
  id: number;
  player_id: string | null;
  event: string;
  severity: 'debug' | 'info' | 'warn' | 'error';
  payload: Record<string, any>;
  timestamp: string;
}

export interface YouTubePlayabilityCheck {
  id: string;
  media_item_id: string | null;
  youtube_id: string;
  status: 'unknown' | 'playable' | 'embed_blocked' | 'restricted' | 'unavailable' | 'invalid' | 'check_failed';
  reason: string | null;
  checked_by: string | null;
  embeddable: boolean | null;
  oembed_ok: boolean | null;
  error_code: string | null;
  details: Record<string, any>;
  checked_at: string;
}

export interface YouTubeAlternativeCandidate {
  id: string;
  source_media_item_id: string | null;
  source_youtube_id: string;
  candidate_youtube_id: string;
  candidate_title: string;
  candidate_artist: string | null;
  candidate_url: string | null;
  candidate_duration: number | null;
  candidate_thumbnail: string | null;
  score: number;
  playability_status: 'unknown' | 'playable' | 'embed_blocked' | 'restricted' | 'unavailable' | 'invalid' | 'check_failed';
  playability_reason: string | null;
  details: Record<string, any>;
  created_at: string;
}

export interface MediaPlaybackOverride {
  media_item_id: string;
  override_type: 'cloudflare' | 'replacement' | 'excluded' | 'youtube';
  playback_url: string | null;
  r2_file_id: string | null;
  replacement_media_item_id: string | null;
  confidence: number;
  reason: string | null;
  details: Record<string, any>;
  created_at: string;
  updated_at: string;
}

export interface SystemHealthCheck {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  details?: Record<string, any>;
}

export interface SystemHealthReport {
  checked_at: string;
  status: 'ok' | 'warn' | 'error';
  duration_ms: number;
  checks: SystemHealthCheck[];
}

export interface R2File {
  id: string;
  bucket_name: string;
  object_key: string;
  youtube_id?: string | null;
  file_name: string;
  content_type: string | null;
  size_bytes: number | null;
  etag: string | null;
  last_modified: string | null;
  public_url: string;
  title: string | null;
  artist: string | null;
  duration: number | null;
  thumbnail: string | null;
  tags: string[] | null;
  synced_at: string;
  created_at: string;
}

export interface AdminBroadcast {
  id: number;
  event_type: 'refresh_prompt' | string;
  payload: Record<string, any>;
  created_at: string;
  created_by: string | null;
}

export interface Database {
  public: {
    Tables: {
      players: { Row: Player };
      player_endpoints: { Row: PlayerEndpoint };
      playlists: { Row: Playlist };
      playlist_items: { Row: PlaylistItem };
      media_items: { Row: MediaItem };
      queue: { Row: QueueItem };
      player_status: { Row: PlayerStatus };
      player_settings: { Row: PlayerSettings; Update: Partial<PlayerSettings> };
      kiosk_sessions: { Row: KioskSession };
      system_logs: { Row: SystemLog };
      youtube_playability_checks: { Row: YouTubePlayabilityCheck };
      youtube_alternative_candidates: { Row: YouTubeAlternativeCandidate };
      media_playback_overrides: { Row: MediaPlaybackOverride };
      r2_files: { Row: R2File };
      admin_broadcasts: {
        Row: AdminBroadcast;
        Insert: {
          event_type: string;
          payload?: Record<string, any>;
          created_by?: string | null;
        };
      };
    };
  };
}

// =============================================================================
// CLIENT INITIALIZATION
// =============================================================================

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

export const supabase: SupabaseClient<Database> = createClient(supabaseUrl, supabaseAnonKey);

// =============================================================================
// REALTIME HELPERS
// =============================================================================

// @ts-ignore - T is used in the interface definition
export interface RealtimeSubscription<T = any> {
  channel: RealtimeChannel;
  unsubscribe: () => void;
}

/**
 * Subscribe to real-time changes on a table
 */
export function subscribeToTable<T = any>(
  table: string,
  filter: { column?: string; value?: any } | null,
  callback: (payload: { eventType: 'INSERT' | 'UPDATE' | 'DELETE'; new: T; old: T }) => void
): RealtimeSubscription<T> {
  const channelName = filter?.column && filter?.value
    ? `${table}:${filter.column}=eq.${filter.value}`
    : `${table}:*`;

  const channel = supabase.channel(channelName);

  channel
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table,
        ...(filter?.column && filter?.value ? { filter: `${filter.column}=eq.${filter.value}` } : {})
      },
      (payload: any) => {
        callback({
          eventType: payload.eventType,
          new: payload.new as T,
          old: payload.old as T
        });
      }
    )
    .subscribe();

  return {
    channel,
    unsubscribe: () => {
      supabase.removeChannel(channel);
    }
  };
}

export function subscribeToAdminBroadcasts(
  callback: (broadcast: AdminBroadcast) => void,
  since?: string
): RealtimeSubscription<AdminBroadcast> {
  const channel = supabase.channel(`admin_broadcasts:${since ?? 'all'}`);

  channel
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'admin_broadcasts',
      },
      (payload: any) => {
        const next = payload.new as AdminBroadcast;
        if (since && next.created_at <= since) return;
        callback(next);
      }
    )
    .subscribe();

  return {
    channel,
    unsubscribe: () => {
      supabase.removeChannel(channel);
    }
  };
}

/**
 * Subscribe to player status updates
 */
export function subscribeToPlayerStatus(
  playerId: string,
  callback: (status: PlayerStatus) => void
): RealtimeSubscription<PlayerStatus> {
  let refetchTimeout: ReturnType<typeof setTimeout> | null = null;
  let latestStatusTimestamp = 0;

  const fetchStatus = (label: 'Initial' | 'Updated') => {
    supabase
      .from('player_status')
      .select('*, current_media:media_items(*)')
      .eq('player_id', playerId)
      .single()
      .then(({ data, error }) => {
        if (error) {
          console.error(`[subscribeToPlayerStatus] ❌ ${label.toLowerCase()} status error:`, error);
          return;
        }

        if (data) {
          const nextTimestamp = Date.parse((data as any).last_updated ?? '') || 0;
          if (nextTimestamp && nextTimestamp < latestStatusTimestamp) {
            console.warn(`[subscribeToPlayerStatus] Ignoring stale ${label.toLowerCase()} status snapshot:`, {
              state: (data as any).state,
              current_media_id: (data as any).current_media_id?.slice(0, 8) || 'none',
              last_updated: (data as any).last_updated,
            });
            return;
          }
          latestStatusTimestamp = Math.max(latestStatusTimestamp, nextTimestamp);
          console.log(`[subscribeToPlayerStatus] 📺 ${label} status:`, {
            state: (data as any).state,
            current_media_id: (data as any).current_media_id?.slice(0, 8) || 'none',
            title: (data as any).current_media?.title?.slice(0, 30) || 'none',
            progress: (data as any).progress,
            last_updated: (data as any).last_updated
          });
          callback(data as any);
        }
      });
  };

  // Fetch initial status with media_item join
  console.log('[subscribeToPlayerStatus] 🎵 Fetching initial player status...');
  fetchStatus('Initial');

  const sub = subscribeToTable<PlayerStatus>(
    'player_status',
    { column: 'player_id', value: playerId },
    (payload) => {
      console.log('[subscribeToPlayerStatus] 🔄 Status change detected:', {
        eventType: payload.eventType,
        old_state: payload.old?.state,
        new_state: payload.new?.state,
        old_media_id: payload.old?.current_media_id?.slice(0, 8) || 'none',
        new_media_id: payload.new?.current_media_id?.slice(0, 8) || 'none'
      });
      
      if (payload.eventType === 'UPDATE' || payload.eventType === 'INSERT') {
        console.log('[subscribeToPlayerStatus] 🔄 Fetching updated status with media...');
        if (refetchTimeout) clearTimeout(refetchTimeout);
        refetchTimeout = setTimeout(() => {
          refetchTimeout = null;
          fetchStatus('Updated');
        }, 120);
      }
    }
  );

  return {
    channel: sub.channel,
    unsubscribe: () => {
      if (refetchTimeout) clearTimeout(refetchTimeout);
      sub.unsubscribe();
    }
  };
}

/**
 * Subscribe to queue updates
 */
export function subscribeToQueue(
  playerId: string,
  callback: (items: QueueItem[]) => void
): RealtimeSubscription<QueueItem> {
  let refetchTimeout: ReturnType<typeof setTimeout> | null = null;
  let fetchInFlight = false;
  let refetchRequested = false;
  const finishFetch = () => {
    fetchInFlight = false;
    if (refetchRequested) {
      refetchRequested = false;
      if (refetchTimeout) clearTimeout(refetchTimeout);
      refetchTimeout = setTimeout(() => {
        refetchTimeout = null;
        fetchQueue();
      }, 250);
    }
  };

  const fetchQueue = () => {
    if (fetchInFlight) {
      refetchRequested = true;
      return;
    }
    fetchInFlight = true;
    
    supabase
      .from('queue')
      .select('id, player_id, type, media_item_id, position, requested_by, requested_at, played_at, expires_at, media_item:media_items(*)')
      .eq('player_id', playerId)
      .is('played_at', null)
      .order('type', { ascending: false })
      .order('position', { ascending: true })
      .then(({ data, error }) => {
        if (error) {
          console.error('[subscribeToQueue] ❌ Database error:', error);
          finishFetch();
          return;
        }
        
        if (data) {
          callback(data as QueueItem[]);
        }
        finishFetch();
      }, (error) => {
        console.error('[subscribeToQueue] ❌ Unexpected fetch failure:', error);
        finishFetch();
      });
  };
  
  // Fetch initial queue
  fetchQueue();

  // Subscribe to changes
  return subscribeToTable<QueueItem>(
    'queue',
    { column: 'player_id', value: playerId },
    () => {
      // Coalesce queue bursts into a single trailing fetch.
      if (refetchTimeout) clearTimeout(refetchTimeout);
      if (fetchInFlight) {
        refetchRequested = true;
      }
      refetchTimeout = setTimeout(() => {
        refetchTimeout = null;
        fetchQueue();
      }, 800); // Increased to 800ms to ensure all position updates complete
    }
  );
}

/**
 * Subscribe to player settings
 */
export function subscribeToPlayerSettings(
  playerId: string,
  callback: (settings: PlayerSettings) => void
): RealtimeSubscription<PlayerSettings> {
  // Fetch initial settings
  supabase
    .from('player_settings')
    .select('*')
    .eq('player_id', playerId)
    .single()
    .then(({ data }) => {
      if (data) callback(data);
    });

  return subscribeToTable<PlayerSettings>(
    'player_settings',
    { column: 'player_id', value: playerId },
    (payload) => {
      if (payload.eventType === 'UPDATE' || payload.eventType === 'INSERT') {
        callback(payload.new);
      }
    }
  );
}

/**
 * Subscribe to kiosk session
 */
export function subscribeToKioskSession(
  sessionId: string,
  callback: (session: KioskSession) => void
): RealtimeSubscription<KioskSession> {
  // Fetch initial session
  supabase
    .from('kiosk_sessions')
    .select('*')
    .eq('session_id', sessionId)
    .single()
    .then(({ data }) => {
      if (data) callback(data);
    });

  return subscribeToTable<KioskSession>(
    'kiosk_sessions',
    { column: 'session_id', value: sessionId },
    (payload) => {
      if (payload.eventType === 'UPDATE' || payload.eventType === 'INSERT') {
        callback(payload.new);
      }
    }
  );
}

/**
 * Subscribe to system logs
 */
export function subscribeToSystemLogs(
  playerId: string,
  callback: (log: SystemLog) => void
): RealtimeSubscription<SystemLog> {
  return subscribeToTable<SystemLog>(
    'system_logs',
    { column: 'player_id', value: playerId },
    (payload) => {
      if (payload.eventType === 'INSERT') {
        callback(payload.new);
      }
    }
  );
}

export function subscribeToPlayerEndpoints(
  playerId: string,
  callback: (endpoints: PlayerEndpoint[]) => void
): RealtimeSubscription<PlayerEndpoint> {
  const load = () => {
    supabase
      .from('player_endpoints')
      .select('*')
      .eq('player_id', playerId)
      .order('connected_at', { ascending: true })
      .then(({ data }) => {
        callback((data as PlayerEndpoint[]) || []);
      });
  };

  load();

  return subscribeToTable<PlayerEndpoint>(
    'player_endpoints',
    { column: 'player_id', value: playerId },
    () => load()
  );
}

export function subscribeToPlayerEndpoint(
  endpointId: string,
  callback: (endpoint: PlayerEndpoint | null) => void
): RealtimeSubscription<PlayerEndpoint> {
  const load = () => {
    supabase
      .from('player_endpoints')
      .select('*')
      .eq('endpoint_id', endpointId)
      .maybeSingle()
      .then(({ data }) => {
        callback((data as PlayerEndpoint | null) ?? null);
      });
  };

  load();

  return subscribeToTable<PlayerEndpoint>(
    'player_endpoints',
    { column: 'endpoint_id', value: endpointId },
    () => load()
  );
}

// =============================================================================
// API HELPERS
// =============================================================================

/**
 * Call queue manager edge function
 */
export async function callQueueManager(params: {
  player_id: string;
  action: 'add' | 'remove' | 'reorder' | 'next' | 'skip' | 'clear' | 'shuffle';
  media_item_id?: string;
  queue_id?: string;
  queue_ids?: string[];
  type?: 'normal' | 'priority';
  requested_by?: string;
}) {
  // For very large reorders, call the RPC directly to avoid sending a huge
  // payload through the Edge Function and to allow the client to use the
  // database RPC which accepts uuid[] more directly. This matches the
  // optimized behavior used in the compiled app bundle.
  try {
    if (params.action === 'reorder' && Array.isArray(params.queue_ids) && params.queue_ids.length > 50) {
      // Call the unambiguous wrapper RPC to avoid overload resolution issues
      const { error } = await supabase.rpc('queue_reorder_wrapper', {
        p_player_id: params.player_id,
        p_queue_ids: params.queue_ids,
        p_type: params.type || 'normal'
      } as any);
      if (error) throw error;
      return { success: true } as any;
    }

    const { data, error } = await supabase.functions.invoke('queue-manager', {
      body: params
    });

    if (error) {
      // Normalize error to a real Error so callers receive a message string
      throw new Error(error.message || JSON.stringify(error));
    }

    return data;
  } catch (err: any) {
    // If the caught error is a Postgres error object, normalize it so UI logs
    // show readable information (code/message/detail).
    if (err && typeof err === 'object' && (err.message || err.code)) {
      throw new Error(err.message || `db_error:${err.code || JSON.stringify(err)}`);
    }
    throw err;
  }
}

/**
 * Call player control edge function
 */
async function getFunctionInvokeErrorMessage(error: any): Promise<string> {
  const context = error?.context;
  if (context && typeof context.clone === 'function') {
    try {
      const body = await context.clone().text();
      if (body) {
        // Edge Functions in this project return `{ "error": "..." }` on failure.
        // Prefer that human-readable message over the generic supabase-js text
        // ("Edge Function returned a non-2xx status code").
        try {
          const parsed = JSON.parse(body);
          const message = parsed?.error ?? parsed?.message;
          if (typeof message === 'string' && message.trim()) return message;
        } catch {
          // Not JSON — fall through and use the raw body.
        }
        return body.slice(0, 500);
      }
    } catch {
      // Fall through to the generic message below.
    }
  }

  if (error?.message && error.message !== '[object Object]') return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export async function callPlayerControl(params: {
  player_id: string;
  state?: 'idle' | 'playing' | 'paused' | 'error' | 'loading';
  progress?: number;
  action?: 'heartbeat' | 'update' | 'ended' | 'skip' | 'register_session' | 'reset_priority' | 'client_log' | 'disconnect' | 'identify_endpoint' | 'set_master_endpoint' | 'playback_failed' | 'r2_playback_url';
  expected_media_id?: string;
  media_item_id?: string;
  session_id?: string;
  endpoint_id?: string;
  target_endpoint_id?: string;
  stored_player_id?: string;
  stored_endpoint_id?: string;
  initiator?: string;
  reason?: string;
  event_name?: string;
  severity?: 'debug' | 'info' | 'warn' | 'error';
  payload?: Record<string, any>;
  origin?: string;
  user_agent?: string;
}) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, error } = await supabase.functions.invoke('player-control', {
      body: params
    });

    if (!error) return data;

    lastError = error;
    const status = (error as any)?.context?.status;
    const message = await getFunctionInvokeErrorMessage(error);
    const transient = status === 502 || status === 503 || status === 504 || /\b(502|503|504)\b|network|timeout/i.test(message);
    if (!transient || attempt === 3) {
      throw new Error(message);
    }

    await new Promise(resolve => setTimeout(resolve, attempt * 350));
  }

  throw new Error(lastError instanceof Error ? lastError.message : JSON.stringify(lastError));
}

export async function createAdminBroadcast(params: {
  event_type: string;
  payload?: Record<string, any>;
  created_by?: string;
}) {
  const insertPayload: Database['public']['Tables']['admin_broadcasts']['Insert'] = {
    event_type: params.event_type,
    payload: params.payload ?? {},
    ...(params.created_by ? { created_by: params.created_by } : {}),
  };

  const { data, error } = await (supabase
    .from('admin_broadcasts') as any)
    .insert(insertPayload)
    .select()
    .single();

  if (error) {
    throw new Error(error.message || JSON.stringify(error));
  }

  return data as AdminBroadcast;
}

export async function callRadioGenerator(params: {
  player_id: string;
  action: 'generate';
  source: 'now_playing' | 'history' | 'playlist';
}) {
  const { data, error } = await supabase.functions.invoke('radio-generator', {
    body: params
  });

  if (error) {
    throw new Error(error.message || JSON.stringify(error));
  }

  return data;
}

/**
 * Trigger a yt-dlp download via the local companion service.
 *
 * Calls the download-service.mjs Node.js process running on localhost:3742
 * (hosted Supabase Edge Functions cannot shell out to yt-dlp).
 * The service downloads the video, uploads to Storage, and flips
 * player_status to source='local'.  The Player's Realtime subscription
 * then switches from the iframe to a native <video> element.
 *
 * Start the service:  node scripts/download-service.mjs
 */
export async function callDownloadVideo(params: {
  videoId: string;
  player_id?: string;
}): Promise<{ success: boolean; publicUrl?: string }> {
  const res = await fetch('http://127.0.0.1:3742/download', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(params),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(err.error ?? `Download service returned HTTP ${res.status}`);
  }

  return res.json() as Promise<{ success: boolean; publicUrl?: string }>;
}

/**
 * Call kiosk handler edge function
 *
 * Owner-scoped admin actions use the signed-in admin's session JWT. Kiosk
 * `search_r2` requests carry their kiosk session id and remain anonymous.
 */
export async function callKioskHandler(params: {
  session_id?: string;
  player_id?: string;
  action: 'init' | 'search' | 'credit' | 'request' | 'check' | 'search_r2' | 'request_r2' | 'admin_request';
  query?: string;
  media_item_id?: string;
  amount?: number;
  url?: string;
  r2_file_id?: string;
  add_to_queue?: boolean;
  title?: string;
  artist?: string | null;
  thumbnail?: string | null;
  duration?: number | null;
}) {
  try {
    // Public kiosk endpoint. Which auth header the gateway accepts depends on the
    // project's key generation, so send both and let it pick:
    //  - legacy projects (legacy anon/service_role JWTs): the gateway ignores
    //    `apikey` and requires `Authorization: Bearer <JWT>`, otherwise it replies
    //    401 UNAUTHORIZED_NO_AUTH_HEADER.
    //  - newer projects (`sb_publishable_...` keys): the anon key is a
    //    single-segment non-JWT, so `Bearer` is rejected with
    //    401 UNAUTHORIZED_INVALID_JWT_FORMAT and only `apikey` is accepted.
    const anonKeyIsJwt = supabaseAnonKey.split('.').length === 3;

    let authHeader: Record<string, string> = anonKeyIsJwt
      ? { Authorization: `Bearer ${supabaseAnonKey}` }
      : {};

    // Owner-scoped actions use the signed-in admin's token. Public kiosk
    // library searches carry a session_id and continue using kiosk auth.
    const needsAdminSession =
      params.action === 'admin_request' ||
      (params.action === 'search_r2' && !params.session_id);
    if (needsAdminSession) {
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !session?.access_token) {
        throw new Error('A signed-in session is required for this player action');
      }
      authHeader = { Authorization: `Bearer ${session.access_token}` };
    }

    const response = await fetch(`${supabaseUrl}/functions/v1/kiosk-handler`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: supabaseAnonKey,
        ...authHeader,
      },
      body: JSON.stringify(params),
    });

    if (!response.ok) {
      const errorText = await response.text();
      let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
      try {
        const errorData = JSON.parse(errorText);
        errorMessage = errorData.error || errorData.message || errorMessage;
      } catch {
        errorMessage = errorText || errorMessage;
      }
      throw new Error(errorMessage);
    }

    const data = await response.json();
    return data;
  } catch (err: any) {
    throw err;
  }
}

// =============================================================================
// SLIDESHOW MEDIA (Supabase Storage)
// =============================================================================

/** Public Supabase Storage bucket holding the slideshow stills and clips. */
export const SLIDESHOW_BUCKET = 'Obie_Birthday_Media';

const SLIDESHOW_IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|bmp|svg)(?:[?#]|$)/i;
const SLIDESHOW_VIDEO_RE = /\.(mp4|webm|m4v|mov|ogv|ogg|mkv)(?:[?#]|$)/i;

/** True when a file name has an image extension the slideshow can render. */
export function isSlideshowImageFile(name: string): boolean {
  return SLIDESHOW_IMAGE_RE.test(name);
}

/** True when a file name has a video extension the slideshow can render. */
export function isSlideshowVideoFile(name: string): boolean {
  return SLIDESHOW_VIDEO_RE.test(name);
}

/**
 * List the image/video files in a Supabase Storage folder, recursively.
 *
 * The bucket is public, so this runs straight from the browser with the anon key:
 * no Edge Function, no R2 credentials. The result is cached in
 * `player_settings.slideshow_media` so players never list the bucket themselves.
 *
 * Supabase's `list()` is not recursive — it returns one directory's immediate
 * children — so subfolders are walked explicitly. Folder rows arrive with a null
 * `metadata`, which is what distinguishes them from real files.
 *
 * @param prefix Optional folder prefix inside the bucket ('' or null = bucket root).
 */
export async function listSlideshowMedia(prefix?: string | null): Promise<SlideshowMediaItem[]> {
  const root = String(prefix ?? '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');

  const pageSize = 100;
  const maxDepth = 4;
  const found = new Map<string, SlideshowMediaItem>();
  const visitedDirs = new Set<string>();

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || visitedDirs.has(dir)) return;
    visitedDirs.add(dir);

    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await supabase.storage
        .from(SLIDESHOW_BUCKET)
        .list(dir, { limit: pageSize, offset, sortBy: { column: 'name', order: 'asc' } });

      if (error) {
        throw new Error(
          `Could not list ${SLIDESHOW_BUCKET}${dir ? `/${dir}` : ''}: ${error.message}`,
        );
      }

      const entries = data ?? [];
      for (const entry of entries) {
        const path = dir ? `${dir}/${entry.name}` : entry.name;

        // Folders have no metadata; recurse instead of treating them as files.
        if (!entry.metadata) {
          await walk(path, depth + 1);
          continue;
        }

        const type: 'image' | 'video' | null = SLIDESHOW_VIDEO_RE.test(entry.name)
          ? 'video'
          : SLIDESHOW_IMAGE_RE.test(entry.name)
            ? 'image'
            : null;
        if (!type) continue;

        const { data: publicData } = supabase.storage
          .from(SLIDESHOW_BUCKET)
          .getPublicUrl(path);
        const url = publicData?.publicUrl;
        if (!url) continue;

        found.set(path, { url, type, title: entry.name });
      }

      if (entries.length < pageSize) break;
    }
  };

  await walk(root, 0);
  return [...found.values()];
}

/**
 * Call playlist-manager Edge Function
 */
export async function callPlaylistManager(params: {
  action: 'create' | 'update' | 'delete' | 'add_item' | 'remove_item' | 'reorder' | 'scrape' | 'set_active' | 'clear_queue' | 'import_queue' | 'load_playlist' | 'reset_active_playlist' | 'remove_media_globally';
  player_id?: string;
  playlist_id?: string;
  name?: string;
  description?: string;
  media_item_id?: string;
  item_ids?: string[];
  url?: string;
  current_index?: number;
}) {
  const { data, error } = await supabase.functions.invoke('playlist-manager', {
    body: params
  });

  // Surface the Edge Function's own JSON error message (e.g. "YouTube API keys
  // not configured") instead of the generic "non-2xx status code" that
  // supabase-js produces. Without this the Admin UI shows an opaque failure.
  if (error) {
    throw new Error(await getFunctionInvokeErrorMessage(error));
  }
  return data;
}

/**
 * Run a YouTube iframe playability audit over stale, playlist, or explicit media items.
 */
export async function callYouTubePlayabilityAudit(params: {
  limit?: number;
  stale_hours?: number;
  checked_by?: string;
  playlist_id?: string;
  media_item_ids?: string[];
}) {
  const { data, error } = await supabase.functions.invoke('youtube-playability-audit', {
    body: params
  });

  if (error) throw error;
  return data as {
    checked_count: number;
    candidate_count: number;
    summary: Record<string, number>;
    videos: Array<Record<string, any>>;
  };
}

/**
 * Find embeddable YouTube alternatives for a known-bad or suspicious media item.
 */
export async function callYouTubeAlternativeFinder(params: {
  media_item_id?: string;
  youtube_id?: string;
  title?: string;
  artist?: string | null;
  duration?: number | null;
  query?: string;
  max_results?: number;
}) {
  const { data, error } = await supabase.functions.invoke('youtube-alternative-finder', {
    body: params
  });

  if (error) throw error;
  return data as {
    source: {
      media_item_id: string | null;
      youtube_id: string | null;
      title: string;
      artist: string;
      duration: number;
    };
    candidates: Array<Record<string, any>>;
    count: number;
  };
}

/**
 * Batch audit and generate alternative candidates for known-bad YouTube items.
 */
export async function callYouTubeRemediationWorker(params: {
  limit?: number;
  audit_limit?: number;
  stale_hours?: number;
  checked_by?: string;
  audit_first?: boolean;
  max_results?: number;
  statuses?: string[];
}) {
  const { data, error } = await supabase.functions.invoke('youtube-remediation-worker', {
    body: params
  });

  if (error) throw error;
  return data as {
    audit: null | {
      checked_count: number;
      candidate_count: number;
      summary: Record<string, number>;
    };
    selected_count: number;
    summary: {
      processed: number;
      r2: number;
      replacements: number;
      excluded: number;
      errors: number;
    };
    results: Array<Record<string, any>>;
  };
}

/**
 * Run a redacted production canary over environment, database, player endpoint,
 * catalog, logs, and YouTube API key health.
 */
export async function callSystemHealth(params: Record<string, never> = {}): Promise<SystemHealthReport> {
  const { data, error } = await supabase.functions.invoke('system-health', {
    body: params
  });

  if (error) throw error;
  return data as SystemHealthReport;
}

/**
 * Initialize player with default playlist and start auto-play
 */
export async function initializePlayerPlaylist(playerId: string) {
  const { data, error } = await supabase.rpc('initialize_player_playlist', {
    p_player_id: playerId
  } as any);

  if (error) throw error;
  return data?.[0] || null;
}

/**
 * Load a specific playlist into the player queue
 */
export async function loadPlaylist(playerId: string, playlistId: string, startIndex: number = 0) {
  const { data, error } = await supabase.rpc('load_playlist', {
    p_player_id: playerId,
    p_playlist_id: playlistId,
    p_start_index: startIndex
  } as any);

  if (error) throw error;
  return data?.[0] || null;
}

/**
 * Get default playlist for a player
 */
export async function getDefaultPlaylist(playerId: string) {
  const { data, error } = await supabase.rpc('get_default_playlist', {
    p_player_id: playerId
  } as any);

  if (error) throw error;
  return data?.[0] || null;
}

// =============================================================================
// DIRECT DATABASE QUERIES (for read-heavy operations)
// =============================================================================

/**
 * Get player by ID
 */
export async function getPlayer(playerId: string): Promise<Player | null> {
  const { data, error } = await supabase
    .from('players')
    .select('*')
    .eq('id', playerId)
    .single();

  if (error) throw error;
  return data;
}

/**
 * Get all playlists for a player
 */
export async function getPlaylists(playerId: string): Promise<Playlist[]> {
  // Prefer the aggregated view that includes item counts when available.
  // Fallback to the raw playlists table if the view does not exist.
  const viewSelect = '*, item_count';
  const { data, error } = await supabase
    .from('playlists_with_counts')
    .select(viewSelect)
    .eq('player_id', playerId)
    .order('created_at', { ascending: false });

  if (!error && data) {
    // Map view rows to Playlist shape while exposing item_count via casting below where needed
    return (data as any).map((row: any) => ({
      id: row.id,
      player_id: row.player_id,
      name: row.name,
      description: row.description,
      is_active: row.is_active,
      created_at: row.created_at,
      updated_at: row.updated_at,
      // item_count is available on the row if callers want it
      item_count: row.item_count,
    })) as any;
  }

  // Fallback: query playlists and return without counts
  const { data: rawData, error: rawErr } = await supabase
    .from('playlists')
    .select('*')
    .eq('player_id', playerId)
    .order('created_at', { ascending: false });

  if (rawErr) throw rawErr;
  return rawData || [];
}

/**
 * Get playlist items with media details
 */
export type PlaylistManagerAction = 'create' | 'update' | 'delete' | 'add_item' | 'remove_item' | 'reorder' | 'scrape' | 'set_active';

export async function getPlaylistItems(playlistId: string): Promise<(PlaylistItem & { media_item?: MediaItem })[]> {
  // Use a two-step fetch to avoid runtime PostgREST relationship cache issues
  const { data: items, error: itemsError } = await supabase
    .from('playlist_items')
    .select('*')
    .eq('playlist_id', playlistId)
    .order('position', { ascending: true });

  if (itemsError) {
    // If the error indicates a missing foreign key relationship, fall back to the two-step approach
    console.error('[getPlaylistItems] Initial fetch failed, error:', itemsError);
    throw itemsError;
  }

  const itemRows = (items || []) as PlaylistItem[];
  const mediaIds = Array.from(new Set(itemRows.map((i) => i.media_item_id).filter(Boolean)));

  if (mediaIds.length === 0) return itemRows as any;

  const { data: mediaRows, error: mediaError } = await supabase
    .from('media_items')
    .select('*')
    .in('id', mediaIds);

  if (mediaError) {
    console.error('[getPlaylistItems] Failed to fetch media_items:', mediaError);
    throw mediaError;
  }

  const mediaMap = new Map<string, MediaItem>();
  (mediaRows || []).forEach((m: any) => mediaMap.set(m.id, m));

  return itemRows.map((it) => ({
    ...it,
    media_item: mediaMap.get(it.media_item_id) as any,
  })) as any;
}

/**
 * Get queue items with media details
 */
export async function getQueue(playerId: string): Promise<QueueItem[]> {
  const { data, error } = await supabase
    .from('queue')
    .select('*, media_item:media_items(*)')
    .eq('player_id', playerId)
    .is('played_at', null)
    .order('type', { ascending: false })
    .order('position', { ascending: true });

  if (error) throw error;
  return data as any || [];
}

/**
 * Get total credits across all kiosk sessions for a player
 */
export async function getTotalCredits(playerId: string): Promise<number> {
  const { data, error } = await supabase
    .from('kiosk_sessions')
    .select('credits')
    .eq('player_id', playerId);

  if (error) throw error;
  return (data as { credits: number }[])?.reduce((sum, session) => sum + session.credits, 0) || 0;
}

/**
 * Update credits across all kiosk sessions for a player
 */
export async function updateAllCredits(playerId: string, action: 'clear' | 'add', amount?: number): Promise<void> {
  if (action === 'clear') {
    // Set credits to 0 for all sessions belonging to this player
    const { error } = await (supabase as any)
      .from('kiosk_sessions')
      .update({ credits: 0 })
      .eq('player_id', playerId);

    if (error) throw error;
  } else if (action === 'add' && amount) {
    // Add credits to the most-recently-active kiosk session for this player.
    // Admin +1/+3 buttons are expected to increment the visible total by a small amount,
    // so updating a single recent session prevents accidentally adding N times (one per session).
    const { data: sessions, error: fetchError } = await (supabase as any)
      .from('kiosk_sessions')
      .select('session_id, credits')
      .eq('player_id', playerId)
      .order('last_active', { ascending: false })
      .limit(1);

    if (fetchError) throw fetchError;

    if (sessions && sessions.length > 0) {
      const s = sessions[0];
      const newCredits = (s.credits || 0) + amount;
      const { error } = await (supabase as any)
        .from('kiosk_sessions')
        .update({ credits: newCredits })
        .eq('session_id', s.session_id);

      if (error) throw error;
    } else {
      // If there are no sessions, nothing to update
      return;
    }
  }
}

// =============================================================================
// AUTHENTICATION HELPERS
// =============================================================================

export interface AuthUser {
  id: string;
  email: string;
  role?: string;
}

/**
 * Sign up with email and password.
 * Supabase will send a confirmation email automatically.
 * The on_auth_user_created trigger provisions a player instance on first sign-in.
 */
export async function signUp(email: string, password: string) {
  const { data, error } = await supabase.auth.signUp({ email, password });
  if (error) throw error;
  return data;
}

/**
 * Send a one-time-code (OTP / magic link) to the given email.
 * Call verifyOtp() with the 6-digit code the user receives.
 */
export async function sendOtp(email: string) {
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: true }, // auto-creates account if new
  });
  if (error) throw error;
}

/**
 * Verify a 6-digit OTP sent via sendOtp().
 */
export async function verifyOtp(email: string, token: string) {
  const { data, error } = await supabase.auth.verifyOtp({
    email,
    token,
    type: 'email',
  });
  if (error) throw error;
  return data;
}

/**
 * Sign in with email and password
 */
export async function signIn(email: string, password: string) {
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error) throw error;
  return data;
}

/**
 * Resolve the current user's player_id via the get_my_player_id() RPC.
 * Returns null if the user has no player yet (race between trigger and first request).
 */
export async function getUserPlayerId(): Promise<string | null> {
  const { data, error } = await supabase.rpc('get_my_player_id' as any);
  if (error) {
    console.warn('[getUserPlayerId] RPC error, falling back to direct query:', error);
    // Fallback: direct query (works if RLS grants read access)
    const { data: rows } = await supabase
      .from('players')
      .select('id')
      .limit(1)
      .single();
    return (rows as any)?.id ?? null;
  }
  return (data as string) ?? null;
}

/**
 * Sign out
 */
export async function signOut() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

/**
 * Get current user
 */
export async function getCurrentUser(): Promise<AuthUser | null> {
  // Check for an existing session first. Calling getUser() with no session
  // throws AuthSessionMissingError, which surfaces as an uncaught promise
  // rejection on a cold page load before the user has signed in.
  const { data: { session }, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) throw sessionError;
  if (!session) return null;

  const { data: { user }, error } = await supabase.auth.getUser();
  if (error) {
    const name = (error as { name?: string }).name;
    const code = (error as { code?: string }).code;
    if (name === 'AuthSessionMissingError' || code === 'session_missing') return null;
    throw error;
  }
  if (!user) return null;

  return {
    id: user.id,
    email: user.email || '',
    role: user.user_metadata?.role || user.app_metadata?.role,
  };
}

/**
 * Subscribe to auth state changes
 */
export function subscribeToAuth(callback: (user: AuthUser | null) => void): { unsubscribe: () => void } {
  const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
    if (session?.user) {
      const user: AuthUser = {
        id: session.user.id,
        email: session.user.email || '',
        role: session.user.user_metadata?.role || session.user.app_metadata?.role,
      };
      callback(user);
    } else {
      callback(null);
    }
  });

  return {
    unsubscribe: () => subscription.unsubscribe(),
  };
}
