// Piped keyless search adapter.
//
// Piped exposes an unauthenticated JSON search endpoint:
//   GET {base}/search?q={query}&filter=videos
// (https://docs.piped.video/docs/api-documentation/)
//
// The response is `{ items: [...] }`, where each item carries a `type`. Only
// `stream` items are videos, so channels and playlists are dropped before they
// reach the search surface. Like the Invidious adapter, this never attempts to
// circumvent an instance's rate limiting or bot protection.

import { fetchWithTimeout, readJson, readOk } from './http.ts';
import {
  createPreferenceState,
  tryInstances,
  type InstanceRetryConfig,
  type PreferenceState,
} from './multi-instance.ts';
import {
  DEFAULT_PROVIDER_LIMIT,
  YouTubeSearchError,
  youTubeWatchUrl,
  type NormalisedSearchResult,
  type ProviderHealth,
  type ProviderSearchOptions,
  type YouTubeSearchProvider,
} from './types.ts';

interface PipedItem {
  type?: string;
  url?: string;
  title?: string;
  uploaderName?: string;
  duration?: number;
  uploaded?: number;
  uploadedDate?: string;
  shortDescription?: string;
  thumbnail?: string;
}

/** Pull the video id out of Piped's `/watch?v=<id>` item URL. */
export function videoIdFromPipedUrl(url: string): string | null {
  const match = /[?&]v=([A-Za-z0-9_-]{6,})/.exec(url);
  return match ? match[1] : null;
}

function absolutise(url: string, instance: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('//')) return `https:${url}`;
  if (url.startsWith('/')) return `${instance}${url}`;
  return url;
}

export function normalisePipedResults(payload: unknown, instance: string): NormalisedSearchResult[] {
  const items = (payload as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) {
    throw new YouTubeSearchError('malformed', 'piped did not return an items array', 'piped');
  }

  const results: NormalisedSearchResult[] = [];
  for (const raw of items as PipedItem[]) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.type !== 'stream') continue;
    const videoId = videoIdFromPipedUrl(String(raw.url ?? ''));
    if (!videoId) continue;

    const duration = Number(raw.duration);
    results.push({
      videoId,
      title: String(raw.title ?? '').trim(),
      channelTitle: String(raw.uploaderName ?? '').trim(),
      thumbnailUrl: raw.thumbnail ? absolutise(String(raw.thumbnail), instance) : '',
      duration: Number.isFinite(duration) && duration > 0 ? Math.trunc(duration) : 0,
      publishedAt: toIsoDate(raw.uploaded),
      description: String(raw.shortDescription ?? ''),
      provider: 'piped',
      videoUrl: youTubeWatchUrl(videoId),
    });
  }
  return results;
}

function toIsoDate(uploaded: unknown): string | null {
  const milliseconds = Number(uploaded);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return null;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export interface PipedProviderOptions {
  instances: string[];
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  state?: PreferenceState;
  /** Retry policy for transient instance failures. Defaults to the shared policy. */
  retry?: InstanceRetryConfig;
}

export function createPipedProvider(options: PipedProviderOptions): YouTubeSearchProvider {
  const state = options.state ?? createPreferenceState();
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    name: 'piped',

    async search(query: string, searchOptions: ProviderSearchOptions = {}) {
      const trimmed = query.trim();
      if (!trimmed) return [];
      const limit = Math.max(1, Math.min(searchOptions.limit ?? DEFAULT_PROVIDER_LIMIT, 50));

      return await tryInstances(
        'piped',
        options.instances,
        state,
        async (instance) => {
          const url = `${instance}/search?q=${encodeURIComponent(trimmed)}&filter=videos`;
          const response = await fetchWithTimeout(url, {
            timeoutMs: options.timeoutMs,
            provider: 'piped',
            instance,
            signal: searchOptions.signal,
            headers: { Accept: 'application/json' },
            fetchImpl,
          });
          const payload = await readJson(response, 'piped', instance);
          return normalisePipedResults(payload, instance).slice(0, limit);
        },
        { ...options.retry, signal: searchOptions.signal }
      );
    },

    async healthCheck(): Promise<ProviderHealth> {
      try {
        await tryInstances(
          'piped',
          options.instances,
          state,
          async (instance) => {
            // `/healthcheck` is Piped's documented lightweight liveness
            // endpoint; it answers `text/plain`, so the body is not parsed.
            const response = await fetchWithTimeout(`${instance}/healthcheck`, {
              timeoutMs: options.timeoutMs,
              provider: 'piped',
              instance,
              headers: { Accept: 'application/json' },
              fetchImpl,
            });
            readOk(response, 'piped', instance);
            return true;
          },
          options.retry
        );
        return { ok: true, provider: 'piped', reason: null };
      } catch (error) {
        return {
          ok: false,
          provider: 'piped',
          reason: error instanceof Error ? error.message : 'unknown error',
        };
      }
    },
  };
}
