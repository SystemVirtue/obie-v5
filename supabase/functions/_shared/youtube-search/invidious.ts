// Invidious keyless search adapter.
//
// Invidious exposes an unauthenticated JSON search endpoint:
//   GET {base}/api/v1/search?q={query}&type=video
// (https://docs.invidious.io/api/)
//
// Only `type: video` rows are accepted, because the DJAMMS search surface shows
// songs and videos — never channels or playlists. The adapter never attempts to
// solve a CAPTCHA or otherwise sidestep an instance's access controls: an
// instance that refuses a request is simply an unavailable instance, and the
// next configured instance (or the fallback provider) is tried.

import { readJson, fetchWithTimeout } from './http.ts';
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

/** Quality preference for Invidious thumbnails, best first. */
const THUMBNAIL_QUALITY_ORDER = ['high', 'medium', 'maxres', 'standard', 'default', 'start', 'middle', 'end'];

interface InvidiousThumbnail {
  quality?: string;
  url?: string;
}

interface InvidiousVideo {
  type?: string;
  videoId?: string;
  title?: string;
  author?: string;
  lengthSeconds?: number;
  published?: number;
  publishedText?: string;
  description?: string;
  videoThumbnails?: InvidiousThumbnail[];
}

function pickThumbnail(video: InvidiousVideo, instance: string): string {
  const thumbnails = Array.isArray(video.videoThumbnails) ? video.videoThumbnails : [];
  for (const quality of THUMBNAIL_QUALITY_ORDER) {
    const match = thumbnails.find((thumb) => thumb?.quality === quality && thumb?.url);
    if (match?.url) return absolutise(String(match.url), instance);
  }
  const first = thumbnails.find((thumb) => thumb?.url);
  return first?.url ? absolutise(String(first.url), instance) : '';
}

/** Invidious often proxies thumbnails through a root-relative path. */
function absolutise(url: string, instance: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('//')) return `https:${url}`;
  if (url.startsWith('/')) return `${instance}${url}`;
  return url;
}

export function normaliseInvidiousResults(payload: unknown, instance: string): NormalisedSearchResult[] {
  if (!Array.isArray(payload)) {
    throw new YouTubeSearchError('malformed', 'invidious did not return a result array', 'invidious');
  }

  const results: NormalisedSearchResult[] = [];
  for (const raw of payload as InvidiousVideo[]) {
    if (!raw || typeof raw !== 'object') continue;
    // Channels and playlists are not part of the DJAMMS search surface.
    if (raw.type !== 'video') continue;
    const videoId = typeof raw.videoId === 'string' ? raw.videoId.trim() : '';
    if (!videoId) continue;

    const duration = Number(raw.lengthSeconds);
    results.push({
      videoId,
      title: String(raw.title ?? '').trim(),
      channelTitle: String(raw.author ?? '').trim(),
      thumbnailUrl: pickThumbnail(raw, instance),
      duration: Number.isFinite(duration) && duration > 0 ? Math.trunc(duration) : 0,
      publishedAt: toIsoDate(raw.published),
      description: String(raw.description ?? ''),
      provider: 'invidious',
      videoUrl: youTubeWatchUrl(videoId),
    });
  }
  return results;
}

function toIsoDate(published: unknown): string | null {
  const seconds = Number(published);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export interface InvidiousProviderOptions {
  instances: string[];
  timeoutMs: number;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Shared across calls so failover sticks to a healthy instance. */
  state?: PreferenceState;
  /** Retry policy for transient instance failures. Defaults to the shared policy. */
  retry?: InstanceRetryConfig;
}

export function createInvidiousProvider(options: InvidiousProviderOptions): YouTubeSearchProvider {
  const state = options.state ?? createPreferenceState();
  const fetchImpl = options.fetchImpl ?? fetch;

  async function searchInstance(
    instance: string,
    query: string,
    limit: number,
    signal?: AbortSignal
  ): Promise<NormalisedSearchResult[]> {
    const url = `${instance}/api/v1/search?q=${encodeURIComponent(query)}&type=video`;
    const response = await fetchWithTimeout(url, {
      timeoutMs: options.timeoutMs,
      provider: 'invidious',
      instance,
      signal,
      headers: { Accept: 'application/json' },
      fetchImpl,
    });

    const payload = await readJson(response, 'invidious', instance);
    return normaliseInvidiousResults(payload, instance).slice(0, limit);
  }

  return {
    name: 'invidious',

    async search(query: string, searchOptions: ProviderSearchOptions = {}) {
      const trimmed = query.trim();
      if (!trimmed) return [];
      const limit = Math.max(1, Math.min(searchOptions.limit ?? DEFAULT_PROVIDER_LIMIT, 50));
      return await tryInstances(
        'invidious',
        options.instances,
        state,
        (instance) => searchInstance(instance, trimmed, limit, searchOptions.signal),
        { ...options.retry, signal: searchOptions.signal }
      );
    },

    async healthCheck(): Promise<ProviderHealth> {
      try {
        await tryInstances(
          'invidious',
          options.instances,
          state,
          async (instance) => {
            const response = await fetchWithTimeout(`${instance}/api/v1/stats`, {
              timeoutMs: options.timeoutMs,
              provider: 'invidious',
              instance,
              headers: { Accept: 'application/json' },
              fetchImpl,
            });
            await readJson(response, 'invidious', instance);
            return true;
          },
          options.retry
        );
        return { ok: true, provider: 'invidious', reason: null };
      } catch (error) {
        return {
          ok: false,
          provider: 'invidious',
          reason: error instanceof Error ? error.message : 'unknown error',
        };
      }
    },
  };
}
