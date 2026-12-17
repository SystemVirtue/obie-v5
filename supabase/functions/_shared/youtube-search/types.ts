// Shared contract for keyless YouTube search providers.
//
// Every provider — the official YouTube Data API v3 and the unofficial keyless
// instances (Invidious, Piped) — normalises its own response into
// `NormalisedSearchResult`, so nothing downstream has to know which provider
// answered a query.
//
// The shape is deliberately a superset of the fields the existing DJAMMS
// search consumers already read (`id`/`videoId`, `title`, `thumbnailUrl`,
// `duration`, `url`), and `videoUrl` always points at the official YouTube
// watch page so the existing player and queue paths keep working unchanged.

export type SearchProviderName = 'youtube_data_api' | 'invidious' | 'piped';

/** The keyless providers a venue may select. */
export type KeylessProviderId = 'invidious' | 'piped';

/** Why a provider attempt failed. Drives the fallback policy. */
export type SearchFailureKind =
  | 'quota'
  | 'key'
  | 'timeout'
  | 'network'
  | 'server'
  | 'rate_limited'
  | 'malformed'
  | 'unavailable'
  | 'other';

export interface NormalisedSearchResult {
  videoId: string;
  title: string;
  channelTitle: string;
  thumbnailUrl: string;
  /** Seconds; 0 when the provider did not report one. */
  duration: number;
  publishedAt: string | null;
  description: string;
  provider: SearchProviderName;
  videoUrl: string;
}

export interface ProviderSearchOptions {
  /** Upper bound on returned rows. Defaults to `DEFAULT_PROVIDER_LIMIT`. */
  limit?: number;
  /** Abort signal used to bound the whole provider attempt. */
  signal?: AbortSignal;
}

export interface ProviderHealth {
  ok: boolean;
  provider: SearchProviderName;
  /** Human-readable reason when `ok` is false. Never contains credentials. */
  reason: string | null;
}

export interface YouTubeSearchProvider {
  readonly name: SearchProviderName;
  search(query: string, options?: ProviderSearchOptions): Promise<NormalisedSearchResult[]>;
  healthCheck(): Promise<ProviderHealth>;
}

export const DEFAULT_PROVIDER_LIMIT = 15;

/**
 * A provider failure that carries enough information for the fallback policy to
 * decide whether it is worth trying somewhere else.
 */
export class YouTubeSearchError extends Error {
  readonly kind: SearchFailureKind;
  /** Which instance/provider produced the failure, when known. */
  readonly provider: SearchProviderName | null;

  constructor(kind: SearchFailureKind, message: string, provider: SearchProviderName | null = null) {
    super(message);
    this.name = 'YouTubeSearchError';
    this.kind = kind;
    this.provider = provider;
  }
}

export function isSearchError(error: unknown): error is YouTubeSearchError {
  return error instanceof YouTubeSearchError;
}

/** Build the canonical watch URL. Playback always goes through YouTube itself. */
export function youTubeWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}
