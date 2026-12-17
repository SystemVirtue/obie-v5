// Provider-independent search routing and the quota-fallback policy.
//
// Two separate concerns live here:
//
//   1. `decideKeylessFallback` — the *policy*. It answers one question: given
//      how the YouTube Data API attempt ended, should we now try a keyless
//      provider? Only a confirmed quota exhaustion qualifies. An invalid key, a
//      disabled API, a permission error or a network blip is a different
//      problem that a keyless provider would only paper over, so those never
//      trigger a fallback.
//
//   2. `runKeylessSearch` — the *mechanism*. It walks the configured keyless
//      providers in order (primary, then secondary) and returns the first
//      provider that answered. Every attempt is bounded; there is no retry
//      within a provider beyond its own instance failover.
//
// Recovery needs no code: YouTube Data API v3 is attempted first on every
// single search, so the moment a key works again the keyless path is simply
// never reached. `failedKeys` in the scraper is what stops us re-probing an
// exhausted key on every keystroke.

import { createInvidiousProvider } from './invidious.ts';
import { createPipedProvider } from './piped.ts';
import type { KeylessConfig } from './config.ts';
import { hasUsableProvider } from './config.ts';
import {
  isSearchError,
  type KeylessProviderId,
  type NormalisedSearchResult,
  type ProviderHealth,
  type SearchFailureKind,
  type YouTubeSearchProvider,
} from './types.ts';

export type ProviderRegistry = Partial<Record<KeylessProviderId, YouTubeSearchProvider>>;

export interface KeylessSearchOutcome {
  results: NormalisedSearchResult[];
  /** The provider that answered, or null when every attempt failed. */
  provider: KeylessProviderId | null;
  /** Providers actually attempted, in order. */
  attempted: KeylessProviderId[];
  /** Operator-facing summary of the last failure; null on success. */
  failure: string | null;
}

export interface FallbackDecision {
  shouldFallback: boolean;
  /** Stable, log-friendly explanation. */
  reason: string;
}

/**
 * Should this search fall back to a keyless provider?
 *
 * `failureKind` is `null` when the YouTube Data API call succeeded, and the
 * typed failure kind otherwise.
 */
export function decideKeylessFallback(input: {
  failureKind: SearchFailureKind | null;
  keylessAllowed: boolean;
  config: KeylessConfig;
}): FallbackDecision {
  if (input.failureKind === null) {
    return { shouldFallback: false, reason: 'youtube_data_api_succeeded' };
  }
  if (!input.keylessAllowed) {
    return { shouldFallback: false, reason: 'keyless_disabled_by_admin' };
  }
  if (!input.config.enabled) {
    return { shouldFallback: false, reason: 'keyless_disabled_by_environment' };
  }
  if (!hasUsableProvider(input.config)) {
    return { shouldFallback: false, reason: 'no_keyless_provider_configured' };
  }
  if (input.failureKind !== 'quota') {
    return { shouldFallback: false, reason: `youtube_failure_not_quota:${input.failureKind}` };
  }
  return { shouldFallback: true, reason: 'youtube_quota_exhausted' };
}

/** Instantiate the providers a config actually has instances for. */
export function buildProviders(
  config: KeylessConfig,
  fetchImpl?: typeof fetch
): ProviderRegistry {
  const providers: ProviderRegistry = {};
  if (config.instances.invidious.length > 0) {
    providers.invidious = createInvidiousProvider({
      instances: config.instances.invidious,
      timeoutMs: config.timeoutMs,
      fetchImpl,
    });
  }
  if (config.instances.piped.length > 0) {
    providers.piped = createPipedProvider({
      instances: config.instances.piped,
      timeoutMs: config.timeoutMs,
      fetchImpl,
    });
  }
  return providers;
}

/** Provider order for a config: primary first, then secondary. */
export function providerOrder(config: KeylessConfig): KeylessProviderId[] {
  const order: KeylessProviderId[] = [];
  if (config.primary) order.push(config.primary);
  if (config.secondary && config.secondary !== config.primary) order.push(config.secondary);
  return order;
}

/**
 * Try each provider in order and return the first that answers.
 *
 * A provider that answers with zero rows is a *success* — the query genuinely
 * had no matches there — so the secondary is only consulted when the primary
 * could not be reached at all.
 */
export async function runKeylessSearch(
  query: string,
  config: KeylessConfig,
  providers: ProviderRegistry,
  options: { limit?: number; signal?: AbortSignal } = {}
): Promise<KeylessSearchOutcome> {
  const attempted: KeylessProviderId[] = [];
  const failures: string[] = [];

  for (const id of providerOrder(config)) {
    const provider = providers[id];
    if (!provider) continue;
    attempted.push(id);

    try {
      const results = await provider.search(query, { limit: options.limit, signal: options.signal });
      return { results, provider: id, attempted, failure: null };
    } catch (error) {
      const message = isSearchError(error) ? error.message : error instanceof Error ? error.message : 'unknown error';
      failures.push(`${id}: ${message}`);
    }
  }

  return {
    results: [],
    provider: null,
    attempted,
    failure: failures.length ? failures.join('; ') : 'no_keyless_provider_configured',
  };
}

// ---------------------------------------------------------------------------
// Health reporting for the admin surface.
//
// Health checks hit a public instance, so they are memoised: an admin page that
// polls status must not turn into a steady stream of outbound requests.
// ---------------------------------------------------------------------------

const HEALTH_TTL_MS = 60_000;
const healthCache = new Map<string, { checkedAt: number; health: ProviderHealth }>();

export async function getProviderHealth(
  provider: YouTubeSearchProvider,
  options: { now?: number; force?: boolean } = {}
): Promise<ProviderHealth> {
  const now = options.now ?? Date.now();
  const key = provider.name;
  const cached = healthCache.get(key);
  if (!options.force && cached && now - cached.checkedAt < HEALTH_TTL_MS) {
    return cached.health;
  }

  const health = await provider.healthCheck();
  healthCache.set(key, { checkedAt: now, health });
  return health;
}

/** Test/administrative helper so a stale cache never survives a config change. */
export function clearHealthCache(): void {
  healthCache.clear();
}
