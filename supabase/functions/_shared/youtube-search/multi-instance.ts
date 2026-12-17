// Instance failover shared by the keyless providers.
//
// A provider may be configured with several instances. One is preferred at a
// time; when it fails the next is tried, and the first success becomes the new
// preference. The preference is a single integer of module state, so concurrent
// searches cannot thrash the configuration — the worst case is that two
// requests both observe the same stale index and both fail over identically.

import { isSearchError, YouTubeSearchError, type SearchProviderName } from './types.ts';

export interface PreferenceState {
  preferredIndex: number;
}

export function createPreferenceState(): PreferenceState {
  return { preferredIndex: 0 };
}

/**
 * Try each instance in preference order, returning the first success.
 *
 * Re-throws a typed error when every instance fails, carrying the most
 * informative reason available. A failure never escalates into retrying the
 * same instance within one search.
 */
export async function tryInstances<T>(
  provider: SearchProviderName,
  instances: string[],
  state: PreferenceState,
  attempt: (instance: string, index: number) => Promise<T>
): Promise<T> {
  if (instances.length === 0) {
    throw new YouTubeSearchError('unavailable', `${provider} is not configured`, provider);
  }

  const start = state.preferredIndex % instances.length;
  const failures: YouTubeSearchError[] = [];

  for (let offset = 0; offset < instances.length; offset += 1) {
    const index = (start + offset) % instances.length;
    const instance = instances[index];
    try {
      const result = await attempt(instance, index);
      state.preferredIndex = index;
      return result;
    } catch (error) {
      failures.push(
        isSearchError(error)
          ? error
          : new YouTubeSearchError(
              'network',
              error instanceof Error ? error.message : 'unknown provider error',
              provider
            )
      );
    }
  }

  // Every instance failed. Timeout-only is worth distinguishing, because the
  // router logs it differently from a hard rejection.
  const allTimedOut = failures.every((failure) => failure.kind === 'timeout');
  const kind = allTimedOut ? 'timeout' : 'unavailable';
  const detail = failures.map((failure) => failure.message).join('; ');
  throw new YouTubeSearchError(
    kind,
    `all ${instances.length} ${provider} instance(s) failed: ${detail}`,
    provider
  );
}
