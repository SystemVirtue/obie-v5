// Instance failover shared by the keyless providers.
//
// A provider may be configured with several instances. One is preferred at a
// time; when it fails the next is tried, and the first success becomes the new
// preference. The preference is a single integer of module state, so concurrent
// searches cannot thrash the configuration — the worst case is that two
// requests both observe the same stale index and both fail over identically.
//
// Failover happens *before* any retry: the first pass tries every instance
// once, so a provider with a healthy secondary never waits on a backoff. Only
// once the whole set has failed does a later pass retry the instances whose
// failure was transient. Public Invidious instances throttle concurrent traffic
// with 429s and sporadically answer 403; without that second pass a single blip
// surfaced as "no results", even though the pipeline itself was healthy.

import {
  isSearchError,
  YouTubeSearchError,
  type SearchFailureKind,
  type SearchProviderName,
} from './types.ts';

export interface PreferenceState {
  preferredIndex: number;
}

export function createPreferenceState(): PreferenceState {
  return { preferredIndex: 0 };
}

/**
 * Failure kinds worth another pass: they are transient and fail fast.
 *
 * `timeout` is deliberately excluded — a timed-out attempt already consumed the
 * whole per-request budget, so retrying it would double the worst-case latency
 * of a dead instance for no realistic gain. `malformed` is a property of the
 * instance's software, not of the moment, so it is not retried either.
 */
const RETRYABLE_KINDS: ReadonlySet<SearchFailureKind> = new Set([
  'rate_limited',
  'unavailable',
  'network',
  'server',
]);

/** Passes over the instance set before giving up. */
export const DEFAULT_MAX_ROUNDS = 3;
const BASE_BACKOFF_MS = 400;
const MAX_BACKOFF_MS = 2_000;

export interface InstanceRetryOptions {
  /** Passes over the instances. `1` disables retrying. Defaults to `DEFAULT_MAX_ROUNDS`. */
  maxRounds?: number;
  /** Stops backoff early when the caller cancels the search. */
  signal?: AbortSignal;
  /** Injectable for tests. Defaults to a real timer. */
  sleepImpl?: (ms: number) => Promise<void>;
}

/** Provider-level retry configuration; the signal is supplied per search. */
export type InstanceRetryConfig = Omit<InstanceRetryOptions, 'signal'>;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with jitter, so parallel isolates do not resync. */
function backoffMs(round: number): number {
  const base = Math.min(BASE_BACKOFF_MS * 2 ** (round - 1), MAX_BACKOFF_MS);
  return Math.round(base * (0.5 + Math.random() * 0.5));
}

/** Backoff that resolves early when the search is cancelled. */
async function pause(
  ms: number,
  retry: InstanceRetryOptions,
  sleepImpl: (ms: number) => Promise<void>
): Promise<void> {
  const signal = retry.signal;
  if (!signal) {
    await sleepImpl(ms);
    return;
  }
  if (signal.aborted) return;

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([sleepImpl(ms), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Try each instance in preference order, returning the first success.
 *
 * Re-throws a typed error when every instance fails, carrying the most
 * informative reason available. Transient failures are retried on a later pass
 * with backoff; permanent ones are not revisited.
 */
export async function tryInstances<T>(
  provider: SearchProviderName,
  instances: string[],
  state: PreferenceState,
  attempt: (instance: string, index: number) => Promise<T>,
  retry: InstanceRetryOptions = {}
): Promise<T> {
  if (instances.length === 0) {
    throw new YouTubeSearchError('unavailable', `${provider} is not configured`, provider);
  }

  const maxRounds = Math.max(1, retry.maxRounds ?? DEFAULT_MAX_ROUNDS);
  const sleepImpl = retry.sleepImpl ?? defaultSleep;
  const start = state.preferredIndex % instances.length;
  const order = instances.map((_, offset) => (start + offset) % instances.length);

  const failures = new Map<number, YouTubeSearchError>();
  const permanent = new Set<number>();

  for (let round = 1; round <= maxRounds; round += 1) {
    const pending = order.filter((index) => !permanent.has(index));
    if (pending.length === 0) break;

    if (round > 1) {
      if (retry.signal?.aborted) break;
      await pause(backoffMs(round - 1), retry, sleepImpl);
      if (retry.signal?.aborted) break;
    }

    for (const index of pending) {
      const instance = instances[index];
      try {
        const result = await attempt(instance, index);
        state.preferredIndex = index;
        return result;
      } catch (error) {
        const failure = isSearchError(error)
          ? error
          : new YouTubeSearchError(
              'network',
              error instanceof Error ? error.message : 'unknown provider error',
              provider
            );
        failures.set(index, failure);
        if (!RETRYABLE_KINDS.has(failure.kind)) permanent.add(index);
      }
    }
  }

  // Every instance failed. Timeout-only is worth distinguishing, because the
  // router logs it differently from a hard rejection.
  const seen = order
    .map((index) => failures.get(index))
    .filter((failure): failure is YouTubeSearchError => Boolean(failure));
  const allTimedOut = seen.length > 0 && seen.every((failure) => failure.kind === 'timeout');
  const kind = allTimedOut ? 'timeout' : 'unavailable';
  const detail = seen.map((failure) => failure.message).join('; ');
  throw new YouTubeSearchError(
    kind,
    `all ${instances.length} ${provider} instance(s) failed: ${detail}`,
    provider
  );
}
