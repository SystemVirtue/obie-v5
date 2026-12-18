// YouTube Scraper Edge Function
// Fetches metadata from YouTube videos and playlists using YouTube Data API v3
/// <reference lib="deno.window" />
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { corsHeaders } from '../_shared/cors.ts';
import { resolveKeylessAllowedForRequest } from '../_shared/keyless-setting.ts';
import {
  classifyYouTubeFailure,
  partitionApiKeys,
  shouldRotateApiKey,
  summariseKeyFailures,
  type KeyAttemptFailure,
  type YouTubeFailureKind,
} from '../_shared/youtube-api-key-rotation.ts';
import {
  buildProviders,
  decideKeylessFallback,
  hasUsableProvider,
  loadKeylessConfig,
  runKeylessSearch,
  type NormalisedSearchResult,
  type ProviderRegistry,
} from '../_shared/youtube-search/index.ts';

// Type definitions
interface ApiKey {
  key: string;
  name: string;
}

interface Video {
  id: string;
  title: string;
  artist: string;
  duration: number;
  thumbnail: string;
  thumbnailUrl?: string;
  url: string;
  embeddable?: boolean;
  oembedOk?: boolean | null;
  playabilityStatus?: 'unknown' | 'playable' | 'embed_blocked' | 'restricted' | 'unavailable' | 'invalid' | 'check_failed';
  playabilityReason?: string | null;
  alternativeScore?: number;
  /** Which provider produced this row: absent for YouTube Data API v3. */
  provider?: string;
}

const SEARCH_EMBED_CHECK_CONCURRENCY = 4;

// API Key rotation — reads YOUTUBE_API_KEY_1..11 Supabase secrets, plus the
// single-key forms documented in YOUTUBE_SETUP.md (YOUTUBE_API_KEY /
// YOUTUBE_API_KEYS) so the documented setup path works without renaming.
// These must be configured in your Supabase project settings
function loadApiKeys(): ApiKey[] {
  const candidates: ApiKey[] = [];
  const seen = new Set<string>();

  const add = (raw: string | undefined, name: string) => {
    const key = raw?.trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push({ key, name });
  };

  // Single-key forms first, so the documented setup path works out of the box.
  add(Deno.env.get('YOUTUBE_API_KEY'), 'YOUTUBE_API_KEY');
  for (const part of (Deno.env.get('YOUTUBE_API_KEYS') ?? '').split(/[,\s]+/)) {
    add(part, 'YOUTUBE_API_KEYS');
  }

  // Numbered rotation pool.
  for (let i = 1; i <= 11; i++) {
    add(Deno.env.get(`YOUTUBE_API_KEY_${i}`), `Key ${i}`);
  }

  // One malformed secret (for example a pasted JS array instead of a key list)
  // can contribute dozens of junk entries. Each costs a request per search and
  // buries the real failure, so drop them — without ever emptying the pool.
  const { usable, rejected } = partitionApiKeys(candidates);
  if (rejected.length > 0) {
    const sources = [...new Set(rejected.map((entry) => entry.name))].join(', ');
    console.warn(
      `Ignoring ${rejected.length} malformed YouTube API key entr${rejected.length === 1 ? 'y' : 'ies'} from ${sources}; expected "AIza" followed by 35 URL-safe characters.`
    );
  }
  return usable;
}

const API_KEYS: ApiKey[] = loadApiKeys();
let currentKeyIndex = 0;
const failedKeys = new Set<number>();
// Remember the most recent key that actually worked so warm isolates go straight
// to it instead of walking the dead entries at the front of the pool.
let lastKnownGoodIndex: number | null = null;

// Validate that at least one API key is configured
if (API_KEYS.length === 0) {
  console.error('ERROR: No YouTube API keys configured. Set YOUTUBE_API_KEY (single) or YOUTUBE_API_KEY_1 through YOUTUBE_API_KEY_11 in Supabase secrets.');
}

// Keyless fallback. Read once per isolate; both values are immutable for the
// lifetime of the process, so there is no repeated environment parsing.
// The feature stays completely inert unless an operator configures at least one
// instance URL *and* enables the setting for the venue.
const KEYLESS_CONFIG = loadKeylessConfig();
const KEYLESS_PROVIDERS: ProviderRegistry = buildProviders(KEYLESS_CONFIG);

if (KEYLESS_CONFIG.enabled && !hasUsableProvider(KEYLESS_CONFIG)) {
  console.log('[youtube-scraper] Keyless fallback is enabled but no provider instance is configured; it will stay idle.');
}

/**
 * A key-level API failure, tagged with how it failed so the caller can decide
 * whether a keyless provider is a legitimate fallback (quota) or whether the
 * real problem is a bad key that a fallback would only hide.
 */
// Lazily created service-role client, used only to resolve the venue's keyless
// setting when a caller did not resolve it itself. Created on first use so the
// cost is paid once per isolate and never on the ordinary kiosk path, which
// sends the already-resolved flag.
let settingsClient: any = null;
function settingsReader(): any {
  if (!settingsClient) {
    settingsClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    );
  }
  return settingsClient;
}

class YouTubeApiKeyError extends Error {
  readonly kind: YouTubeFailureKind;

  constructor(message: string, kind: YouTubeFailureKind) {
    super(message);
    this.name = 'YouTubeApiKeyError';
    this.kind = kind;
  }
}

function getNextApiKey(): string {
  // Prefer the last key known to work — dead keys are common in this pool and
  // re-probing them on every warm invocation costs seconds of latency.
  if (lastKnownGoodIndex !== null && !failedKeys.has(lastKnownGoodIndex)) {
    console.log(`Using ${API_KEYS[lastKnownGoodIndex].name} (last known good)`);
    return API_KEYS[lastKnownGoodIndex].key;
  }
  // Find next valid key (not in failed list) from the rotation pool
  const startIndex = currentKeyIndex;
  do {
    if (!failedKeys.has(currentKeyIndex)) {
      const key = API_KEYS[currentKeyIndex].key;
      const keyName = API_KEYS[currentKeyIndex].name;
      currentKeyIndex = (currentKeyIndex + 1) % API_KEYS.length;
      console.log(`Using ${keyName}`);
      return key;
    }
    currentKeyIndex = (currentKeyIndex + 1) % API_KEYS.length;
  }while (currentKeyIndex !== startIndex)
  // All keys failed - reset and try again
  console.log('All keys exhausted, resetting failed keys list');
  failedKeys.clear();
  const key = API_KEYS[currentKeyIndex].key;
  currentKeyIndex = (currentKeyIndex + 1) % API_KEYS.length;
  return key;
}

function markKeyAsFailed(apiKey: string): void {
  const index = API_KEYS.findIndex((k) => k.key === apiKey);
  if (index !== -1) {
    failedKeys.add(index);
    if (lastKnownGoodIndex === index) lastKnownGoodIndex = null;
    console.log(`Marked ${API_KEYS[index].name} as failed`);
  }
}

function markKeyAsGood(apiKey: string): void {
  const index = API_KEYS.findIndex((k) => k.key === apiKey);
  if (index !== -1) lastKnownGoodIndex = index;
}

function getYouTubeErrorReason(errorData: any): string | null {
  return errorData?.error?.errors?.[0]?.reason || errorData?.error?.status || null;
}

async function handleYouTubeApiError(response: Response, apiKey: string): Promise<void> {
  if (response.status !== 400 && response.status !== 403 && response.status !== 429) return;

  const errorData = await response.clone().json().catch(() => ({}));
  const reason = getYouTubeErrorReason(errorData);
  const message = errorData?.error?.message || `${response.status} ${response.statusText}`;

  if (!shouldRotateApiKey(response.status, reason, message)) {
    // Not a key problem (malformed query etc). Surface Google's real message
    // instead of the opaque "400 Bad Request" statusText so logs are actionable.
    throw new Error(`YouTube API error (${reason || response.status}): ${message}`);
  }

  markKeyAsFailed(apiKey);
  const kind = classifyYouTubeFailure(response.status, reason, message);
  throw new YouTubeApiKeyError(`YouTube API key failed (${reason || response.status}): ${message}`, kind);
}

/**
 * The Edge Function's request handler. Exported so it can be exercised directly
 * by tests; the `Deno.serve(handler)` call below is still the runtime entry
 * point, so nothing about deployment changes.
 */
export async function handler(req: Request): Promise<Response> {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  try {
    // Check if API keys are configured
    if (API_KEYS.length === 0) {
      return new Response(JSON.stringify({
        error: 'YouTube API keys not configured. Contact administrator.'
      }), {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }

    let videos: Video[] = [];
    let lastError: Error | null = null;
    const keyFailures: KeyAttemptFailure[] = [];
    const maxRetries = API_KEYS.length; // Try all keys if needed
    const body = await req.json();
    const { url, query, type = 'auto' } = body;
    // Every search origin must honour the same toggle. Callers that have
    // already resolved the venue setting send a boolean, which is used as-is;
    // anything else (admin paths, or a caller that forgot) is resolved here
    // from `player_settings.keyless_search_enabled`, so a missing flag can
    // never silently disable the fallback for one origin.
    const keylessAllowed = await resolveKeylessAllowedForRequest(
      body.keyless_allowed,
      settingsReader,
      body.player_id
    );
    let quotaExhausted = false;
    // Every action that actually performs a YouTube search benefits from the
    // fallback, so admin playlist/alternative searches honour the toggle too.
    // Non-search actions (URL resolution, metadata, playability) are excluded
    // so their behaviour is untouched.
    const keylessEligible = (type === 'search' || type === 'alternatives') && keylessAllowed;
    if (type !== 'search' && type !== 'alternatives' && !url && !body.video_id && !body.video_ids) {
      return new Response(JSON.stringify({
        error: 'url, video_id, or video_ids is required'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    if ((type === 'search' || type === 'alternatives') && !query && !(body.title || body.artist)) {
      return new Response(JSON.stringify({
        error: 'query, title, or artist is required for search'
      }), {
        status: 400,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json'
        }
      });
    }
    // Extract video or playlist ID from URL (only for non-search requests)
    let videoId = null;
    let playlistId = null;
    if (type !== 'search' && type !== 'alternatives' && url) {
      videoId = extractVideoId(url);
      playlistId = extractPlaylistId(url);
    }
    // Retry with different keys if quota exceeded
    for(let attempt = 0; attempt < maxRetries; attempt++){
      try {
        const apiKey = getNextApiKey();
        // Determine what to fetch
        if (type === 'search') {
          videos = await fetchSearch(query, apiKey);
        } else if (type === 'alternatives') {
          videos = await fetchAlternatives(body, apiKey);
        } else if (type === 'check') {
          const ids = Array.isArray(body.video_ids)
            ? body.video_ids
            : [body.video_id || videoId].filter(Boolean);
          videos = ids.length > 0 ? await annotateVideosForEmbedding(await fetchVideosBatch(ids.join(','), apiKey)) : [];
        } else if (type === 'auto' && playlistId || type === 'playlist') {
          if (!playlistId) {
            return new Response(JSON.stringify({
              error: 'Invalid playlist URL'
            }), {
              status: 400,
              headers: {
                ...corsHeaders,
                'Content-Type': 'application/json'
              }
            });
          }
          videos = await fetchPlaylist(playlistId, apiKey);
        } else if (type === 'auto' && videoId || type === 'video') {
          if (!videoId) {
            return new Response(JSON.stringify({
              error: 'Invalid video URL'
            }), {
              status: 400,
              headers: {
                ...corsHeaders,
                'Content-Type': 'application/json'
              }
            });
          }
          const video = await fetchVideo(videoId, apiKey);
          videos = video ? [
            video
          ] : [];
        } else {
          return new Response(JSON.stringify({
            error: 'Could not detect video or playlist ID from URL'
          }), {
            status: 400,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json'
            }
          });
        }
        markKeyAsGood(apiKey);
        break;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // Try the next configured key when this key is exhausted, disabled,
        // invalid, or blocked by referrer/IP restrictions for Edge/server calls.
        if (lastError instanceof YouTubeApiKeyError) {
          keyFailures.push({ message: lastError.message, kind: lastError.kind });
          // Remember whether quota was a reason we ran out of keys, because that
          // is the only failure a keyless provider can actually resolve.
          if (lastError.kind === 'quota') quotaExhausted = true;
          console.log(`YouTube API key failed on attempt ${attempt + 1}, trying next key: ${lastError.message}`);
          continue;
        }
        if (lastError.message.includes('YouTube API key failed')) {
          // Raised without a typed kind; still a rotation failure, so record it
          // as a key problem rather than a quota one.
          keyFailures.push({ message: lastError.message, kind: 'key' });
          console.log(`YouTube API key failed on attempt ${attempt + 1}, trying next key: ${lastError.message}`);
          continue;
        }
        // Other errors - don't retry
        throw lastError;
      }
    }
    // If we exhausted all retries
    if (videos.length === 0 && lastError) {
      // Rotation walks the whole pool, so `lastError` is frequently a junk
      // key's "API key not valid" arriving *after* every real key already
      // reported quota exhaustion. Surfacing the last error hides the
      // actionable 429 quota cause, so report the most explanatory one.
      const summary = summariseKeyFailures(keyFailures) ?? {
        message: lastError.message,
        kind: quotaExhausted ? 'quota' as const : 'key' as const,
      };
      const decision = decideKeylessFallback({
        // Non-key failures are rethrown inside the loop, so reaching here means
        // every key failed: either on quota or because the key itself is bad.
        failureKind: summary.kind === 'quota' ? 'quota' : 'key',
        keylessAllowed: keylessEligible,
        config: KEYLESS_CONFIG,
      });

      let keylessNote = '';
      if (decision.shouldFallback) {
        // `alternatives` searches by title/artist and then ranks by similarity;
        // reuse that same query and ranking so a fallback result set is
        // shaped exactly like the Data API's.
        const keylessQuery = type === 'alternatives' ? alternativesQuery(body) : (query ?? '');
        const keyless = await runKeylessSearch(keylessQuery, KEYLESS_CONFIG, KEYLESS_PROVIDERS, { limit: 15 });
        if (keyless.provider) {
          let mapped = await filterKeylessResultsForEmbedding(
            keyless.results.map(keylessResultToVideo)
          );
          if (type === 'alternatives') {
            mapped = rankAlternatives(mapped, body);
          }
          console.log(
            `[youtube-scraper] Keyless fallback served by ${keyless.provider}: ${mapped.length}/${keyless.results.length} playable result(s)`
          );
          return new Response(JSON.stringify({
            videos: mapped,
            count: mapped.length,
            provider: keyless.provider,
            keyless: true
          }), {
            status: 200,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json'
            }
          });
        }
        console.warn(`[youtube-scraper] Keyless fallback unavailable: ${keyless.failure}`);
        keylessNote = `; keyless fallback also failed: ${keyless.failure ?? 'unknown reason'}`;
      } else {
        console.log(`[youtube-scraper] Keyless fallback not used: ${decision.reason}`);
      }

      throw new Error(`All API keys exhausted: ${summary.message}${keylessNote}`);
    }

    return new Response(JSON.stringify({
      videos,
      count: videos.length
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('YouTube scraper error:', error);
    return new Response(JSON.stringify({
      error: errorMessage
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
}

// The runtime entry point. Tests import this module to call `handler` directly
// and set YOUTUBE_SCRAPER_NO_SERVE so repeated imports do not fight over the
// listen port; the flag is never set in a deployed Edge Function, so production
// behaviour is unchanged.
if (Deno.env.get('YOUTUBE_SCRAPER_NO_SERVE') !== '1') {
  Deno.serve(handler);
}

// Extract YouTube video ID from various URL formats
function extractVideoId(url: string): string | null {
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
    /^([a-zA-Z0-9_-]{11})$/
  ];
  for (const pattern of patterns){
    const match = url.match(pattern);
    if (match) return match[1];
  }
  return null;
}

// Extract YouTube playlist ID from URL
function extractPlaylistId(url: string): string | null {
  const patterns = [
    /[?&]list=([a-zA-Z0-9_-]+)/,
    /^PL[a-zA-Z0-9_-]+$/
  ];
  for (const pattern of patterns){
    const match = url.match(pattern);
    if (match) return match[1];
  }
  return null;
}

// Fetch single video metadata
async function fetchVideo(videoId: string, apiKey: string): Promise<Video | null> {
  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&id=${videoId}&key=${apiKey}`;
  const response = await fetch(url);
  await handleYouTubeApiError(response, apiKey);
  if (!response.ok) {
    throw new Error(`YouTube API error: ${response.status} ${response.statusText}`);
  }
  const data = await response.json();
  if (!data.items || data.items.length === 0) {
    return null;
  }
  const item = data.items[0];
  const [video] = await annotateVideosForEmbedding([parseVideoItem(item)]);
  return video || null;
}
// Fetch search results with embeddability filtering
async function fetchSearch(query: string, apiKey: string): Promise<Video[]> {
  const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&q=${encodeURIComponent(query)}&type=video&videoCategoryId=10&videoEmbeddable=true&maxResults=10&key=${apiKey}`;
  const response = await fetch(url);
  await handleYouTubeApiError(response, apiKey);
  if (!response.ok) {
    throw new Error(`YouTube API error: ${response.status} ${response.statusText}`);
  }
  const data = await response.json();

  // Extract video IDs from search results
  const videoIds = data.items.map((item: any) => item.id.videoId).join(',');

  if (!videoIds) {
    return [];
  }

  // Fetch embeddability status for all videos at once
  const videosWithStatus = await fetchVideosBatch(videoIds, apiKey);

  // Build a map of video ID to status/details for quick lookup
  const videoDetailsMap = new Map<string, Video>();
  videosWithStatus.forEach((video) => {
    videoDetailsMap.set(video.id, video);
  });

  // Map search results and filter out non-embeddable videos
  const videos = data.items
    .map((item: any) => {
      const snippet = item.snippet;
      const videoId = item.id.videoId;
      const videoDetails = videoDetailsMap.get(videoId);
      const isEmbeddable = videoDetails?.embeddable !== false;

      // Extract artist from title (common format: "Artist - Title")
      const titleParts = snippet.title.split(' - ');
      const artist = titleParts.length > 1 ? titleParts[0].trim() : snippet.channelTitle;
      const title = titleParts.length > 1 ? titleParts.slice(1).join(' - ').trim() : snippet.title;

      return {
        id: videoId,
        title,
        artist,
        duration: videoDetails?.duration || 0,
        thumbnail: snippet.thumbnails?.high?.url || snippet.thumbnails?.default?.url || '',
        thumbnailUrl: snippet.thumbnails?.high?.url || snippet.thumbnails?.default?.url || '',
        url: `https://www.youtube.com/watch?v=${videoId}`,
        embeddable: isEmbeddable
      };
    })
    .filter((video: Video) => video.embeddable !== false);

  return await filterSearchResultsForEmbedding(videos);
}
// Fetch playlist metadata (all videos)
async function fetchPlaylist(playlistId: string, apiKey: string): Promise<Video[]> {
  const videos: Video[] = [];
  let pageToken: string | null = null;
  const maxResults = 50; // Max per request
  do {
    const playlistUrl: string = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&playlistId=${playlistId}&maxResults=${maxResults}${pageToken ? `&pageToken=${pageToken}` : ''}&key=${apiKey}`;
    const response: Response = await fetch(playlistUrl);
    await handleYouTubeApiError(response, apiKey);
    if (!response.ok) {
      throw new Error(`YouTube API error: ${response.status} ${response.statusText}`);
    }
    const data: any = await response.json();
    // Fetch full video details for durations (playlistItems doesn't include duration)
    const videoIds = data.items.map((item: any)=>item.contentDetails.videoId).join(',');
    const videosData = await fetchVideosBatch(videoIds, apiKey);
    videos.push(...videosData);
    pageToken = data.nextPageToken || null;
  }while (pageToken)
  return await annotateVideosForEmbedding(videos);
}
// Fetch multiple videos in batch
async function fetchVideosBatch(videoIds: string, apiKey: string): Promise<Video[]> {
  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,status&id=${videoIds}&key=${apiKey}`;
  const response = await fetch(url);
  await handleYouTubeApiError(response, apiKey);
  if (!response.ok) {
    throw new Error(`YouTube API error: ${response.status} ${response.statusText}`);
  }
  const data = await response.json();
  return data.items.map((item: unknown) => parseVideoItem(item));
}

// Parse YouTube API video item into our format
function parseVideoItem(item: unknown): Video {
  const typedItem = item as {
    id: string;
    snippet: { title: string; channelTitle: string; thumbnails?: Record<string, { url: string }> };
    contentDetails?: { duration: string };
    status?: { embeddable?: boolean };
  };
  const snippet = typedItem.snippet;
  const contentDetails = typedItem.contentDetails;
  const status = typedItem.status;
  // Parse ISO 8601 duration (PT4M13S -> 253 seconds)
  const duration = contentDetails?.duration ? parseDuration(contentDetails.duration) : 0;
  // Extract artist from title (common format: "Artist - Title")
  const titleParts = snippet.title.split(' - ');
  const artist = titleParts.length > 1 ? titleParts[0].trim() : snippet.channelTitle;
  const title = titleParts.length > 1 ? titleParts.slice(1).join(' - ').trim() : snippet.title;
  return {
    id: typedItem.id,
    title,
    artist,
    duration,
    thumbnail: snippet.thumbnails?.high?.url || snippet.thumbnails?.default?.url || '',
    url: `https://www.youtube.com/watch?v=${typedItem.id}`,
    embeddable: status?.embeddable ?? true,  // Default to true if not specified
    oembedOk: null,
    playabilityStatus: status?.embeddable === false ? 'embed_blocked' : 'unknown',
    playabilityReason: status?.embeddable === false ? 'youtube_status_not_embeddable' : null
  };
}
// Parse ISO 8601 duration to seconds
function parseDuration(duration: string): number {
  const match = duration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return 0;
  const hours = parseInt(match[1] || '0', 10);
  const minutes = parseInt(match[2] || '0', 10);
  const seconds = parseInt(match[3] || '0', 10);
  return hours * 3600 + minutes * 60 + seconds;
}

async function filterSearchResultsForEmbedding(videos: Video[]): Promise<Video[]> {
  if (videos.length === 0) return videos;

  const checked = await annotateVideosForEmbedding(videos);
  const validated = checked.filter((video) => video.playabilityStatus === 'playable');

  console.log(`[youtube-scraper] Search embeddability filter kept ${validated.length}/${videos.length} playable results`);
  return validated;
}

/**
 * YouTube titles are usually "Artist - Song"; split them the same way the Data
 * API path does so every provider's rows render identically. Anything without a
 * separator keeps its full title and falls back to the channel name.
 */
function splitArtistAndTitle(rawTitle: string, channelTitle: string): { title: string; artist: string } {
  const text = String(rawTitle ?? '');
  const parts = text.split(' - ');
  if (parts.length > 1) {
    return { title: parts.slice(1).join(' - ').trim(), artist: parts[0].trim() };
  }
  return { title: text, artist: channelTitle };
}

/** Map a normalised keyless result onto the scraper's native `Video` shape. */
function keylessResultToVideo(result: NormalisedSearchResult): Video {
  const { title, artist } = splitArtistAndTitle(result.title, result.channelTitle);
  return {
    id: result.videoId,
    title,
    artist,
    duration: result.duration,
    thumbnail: result.thumbnailUrl,
    thumbnailUrl: result.thumbnailUrl,
    // Playback always goes through the official YouTube player.
    url: result.videoUrl,
    // Keyless providers do not report an `embeddable` flag, so this is "not
    // known to be blocked" rather than a claim.
    embeddable: true,
    provider: result.provider,
  };
}

/**
 * Embeddability filter for keyless results.
 *
 * The Data API reports an `embeddable` flag, which is why its results can be
 * filtered strictly down to confirmed-playable items. Invidious and Piped do
 * not, so an inconclusive oEmbed probe (`unknown`, `check_failed`) is not
 * evidence that a video is unplayable — dropping those would throw away most of
 * the fallback's results for no benefit. Only a confirmed negative is removed.
 */
async function filterKeylessResultsForEmbedding(videos: Video[]): Promise<Video[]> {
  if (videos.length === 0) return videos;

  const checked = await annotateVideosForEmbedding(videos);
  return checked.filter(
    (video) => video.playabilityStatus !== 'embed_blocked' && video.playabilityStatus !== 'unavailable'
  );
}

async function annotateVideosForEmbedding(videos: Video[]): Promise<Video[]> {
  if (videos.length === 0) return videos;

  const annotated: Video[] = [];

  for (let i = 0; i < videos.length; i += SEARCH_EMBED_CHECK_CONCURRENCY) {
    const batch = videos.slice(i, i + SEARCH_EMBED_CHECK_CONCURRENCY);
    const batchResults = await Promise.all(batch.map((video) => verifyEmbeddable(video)));

    annotated.push(...batchResults);
  }

  return annotated;
}

async function verifyEmbeddable(video: Video): Promise<Video> {
  if (video.embeddable === false) {
    return {
      ...video,
      oembedOk: false,
      playabilityStatus: 'embed_blocked',
      playabilityReason: 'youtube_status_not_embeddable',
    };
  }

  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(video.url)}&format=json`;
    const response = await fetch(oembedUrl, {
      method: 'GET',
      redirect: 'follow',
    });

    if (response.ok) {
      return {
        ...video,
        oembedOk: true,
        playabilityStatus: 'playable',
        playabilityReason: 'youtube_status_and_oembed_ok',
      };
    }

    if (response.status === 401 || response.status === 403 || response.status === 404) {
      console.log(`[youtube-scraper] Excluding non-embeddable result ${video.id} (oEmbed ${response.status})`);
      return {
        ...video,
        oembedOk: false,
        playabilityStatus: response.status === 404 ? 'unavailable' : 'embed_blocked',
        playabilityReason: `youtube_oembed_${response.status}`,
      };
    }

    console.warn(`[youtube-scraper] Unexpected oEmbed status ${response.status} for ${video.id}; keeping result`);
    return {
      ...video,
      oembedOk: null,
      playabilityStatus: 'unknown',
      playabilityReason: `youtube_oembed_unexpected_${response.status}`,
    };
  } catch (error) {
    console.warn(`[youtube-scraper] oEmbed check failed for ${video.id}; keeping result`, error);
    return {
      ...video,
      oembedOk: null,
      playabilityStatus: 'check_failed',
      playabilityReason: 'youtube_oembed_check_failed',
    };
  }
}

/**
 * The search query an `alternatives` request implies: an explicit `query`, else
 * the target's artist and title. Shared with the keyless fallback so both
 * providers search for the same thing.
 */
function alternativesQuery(body: any): string {
  const title = String(body.title || '').trim();
  const artist = String(body.artist || '').trim();
  return String(body.query || [artist, title].filter(Boolean).join(' ')).trim();
}

/**
 * Score and trim a candidate set for an `alternatives` request. Shared with the
 * keyless fallback so results from every provider are ranked identically.
 */
function rankAlternatives(videos: Video[], body: any): Video[] {
  const title = String(body.title || '').trim();
  const artist = String(body.artist || '').trim();
  const excludedId = String(body.exclude_video_id || body.youtube_id || '').trim();
  const targetDuration = Number(body.duration || 0);
  const maxResults = Math.max(1, Math.min(Number(body.max_results || 5), 10));

  return videos
    .filter((video) => video.id !== excludedId)
    .map((video) => ({
      ...video,
      alternativeScore: scoreAlternative(video, { title, artist, duration: targetDuration }),
    }))
    .sort((a, b) => (b.alternativeScore || 0) - (a.alternativeScore || 0))
    .slice(0, maxResults);
}

async function fetchAlternatives(body: any, apiKey: string): Promise<Video[]> {
  return rankAlternatives(await fetchSearch(alternativesQuery(body), apiKey), body);
}

function normalizeForScore(value: string): string {
  return value
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(official|video|audio|lyrics?|remaster(?:ed)?|hd|hq|vevo)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokenSet(value: string): Set<string> {
  return new Set(normalizeForScore(value).split(/\s+/).filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  return intersection / (a.size + b.size - intersection);
}

function scoreAlternative(video: Video, target: { title: string; artist: string; duration: number }): number {
  const candidateText = `${video.artist || ''} ${video.title || ''}`;
  const targetText = `${target.artist || ''} ${target.title || ''}`;
  let score = jaccard(tokenSet(candidateText), tokenSet(targetText)) * 70;

  if (target.duration > 0 && video.duration > 0) {
    const delta = Math.abs(video.duration - target.duration);
    const tolerance = Math.max(20, target.duration * 0.12);
    score += Math.max(0, 20 - (delta / tolerance) * 20);
  }

  if (/official|vevo|topic/i.test(candidateText)) score += 8;
  if (/karaoke|cover|tribute|reaction/i.test(candidateText)) score -= 18;
  if (/live/i.test(candidateText) && !/live/i.test(targetText)) score -= 8;
  if (video.playabilityStatus === 'playable') score += 10;

  return Math.round(Math.max(0, Math.min(100, score)));
}
