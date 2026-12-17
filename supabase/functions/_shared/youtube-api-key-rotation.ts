const KEY_FAILURE_REASONS = [
  'quotaExceeded',
  'dailyLimitExceeded',
  'dailyLimitExceededUnreg',
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'ipRefererBlocked',
  'forbidden',
  'accessNotConfigured',
  'youtubeSignupRequired',
  'keyInvalid',
  'keyExpired',
  'API_KEY_INVALID',
  'API_KEY_EXPIRED',
  'API_KEY_SERVICE_BLOCKED',
  'API_KEY_HTTP_REFERRER_BLOCKED',
  'API_KEY_IP_ADDRESS_BLOCKED',
  'PERMISSION_DENIED',
  'SERVICE_DISABLED',
];

const KEY_FAILURE_MESSAGE_PATTERNS = [
  'api key not valid',
  'api key is invalid',
  'api key expired',
  'api key is expired',
  'not a valid api key',
  'keyinvalid',
  'api_key_invalid',
  'api_key_expired',
  'are blocked',
  'has not been used in project',
  'api key restriction',
  'service is disabled',
  'billing',
];

/**
 * Reasons that mean "this key has no quota left", as opposed to a key that is
 * invalid, blocked or pointed at a disabled API. Kept separate from
 * `shouldRotateApiKey` because both need rotation but only quota exhaustion
 * justifies switching to a keyless search provider.
 *
 * `forbidden` is deliberately absent: Google returns it for a missing/malformed
 * key and for permission problems, which a keyless fallback would only mask.
 */
const QUOTA_FAILURE_REASONS = new Set([
  'quotaExceeded',
  'dailyLimitExceeded',
  'dailyLimitExceededUnreg',
  'rateLimitExceeded',
  'userRateLimitExceeded',
]);

export type YouTubeFailureKind = 'quota' | 'key' | 'other';

/** True only when the API reliably reports the key's quota as exhausted. */
export function isQuotaExhaustion(status: number, reason: string | null, message: string | null): boolean {
  if (status === 429) return true;
  if (reason && QUOTA_FAILURE_REASONS.has(reason)) return true;
  const text = (message || '').toLowerCase();
  return text.includes('quota') || text.includes('rate limit');
}

/**
 * Classify an API failure into the three buckets the search pipeline cares
 * about: quota (fall back to keyless), key (rotate, stay on YTV3), other
 * (surface the error).
 */
export function classifyYouTubeFailure(
  status: number,
  reason: string | null,
  message: string | null
): YouTubeFailureKind {
  if (isQuotaExhaustion(status, reason, message)) return 'quota';
  if (shouldRotateApiKey(status, reason, message)) return 'key';
  return 'other';
}

export function shouldRotateApiKey(status: number, reason: string | null, message: string | null): boolean {
  if (status === 429) return true;
  if (status !== 400 && status !== 403) return false;
  if (reason && KEY_FAILURE_REASONS.includes(reason)) return true;
  const text = (message || '').toLowerCase();
  return KEY_FAILURE_MESSAGE_PATTERNS.some((pattern) => text.includes(pattern));
}

/**
 * Google API keys are `AIza` followed by 35 URL-safe characters. Checking the
 * shape keeps obviously-not-a-key junk (quotes, `key:`, `];`, prose) out of the
 * rotation pool, where it would otherwise burn a request per entry per search
 * and bury the real failure behind "API key not valid".
 */
const YOUTUBE_API_KEY_SHAPE = /^AIza[0-9A-Za-z_-]{35}$/;

export function isWellFormedYouTubeApiKey(raw: string | null | undefined): boolean {
  return YOUTUBE_API_KEY_SHAPE.test((raw ?? '').trim());
}

/**
 * Split configured candidates into usable keys and junk. If nothing looks
 * well-formed the candidates are returned untouched, so an unexpected future
 * key format degrades to the old behaviour instead of an empty pool.
 */
export function partitionApiKeys<T extends { key: string }>(
  candidates: T[]
): { usable: T[]; rejected: T[] } {
  const usable = candidates.filter((candidate) => isWellFormedYouTubeApiKey(candidate.key));
  if (usable.length === 0) return { usable: candidates, rejected: [] };
  return { usable, rejected: candidates.filter((candidate) => !isWellFormedYouTubeApiKey(candidate.key)) };
}

export interface KeyAttemptFailure {
  message: string;
  kind: YouTubeFailureKind;
}

/**
 * Choose the failure that best explains why the pool was unusable.
 *
 * Rotation walks every key, so the *last* error is frequently a junk key's
 * "API key not valid" arriving after every real key already reported quota
 * exhaustion. Surfacing the last error hides the actionable cause; prefer the
 * first quota failure, then the first key failure, then the last resort.
 */
export function summariseKeyFailures(failures: KeyAttemptFailure[]): KeyAttemptFailure | null {
  if (failures.length === 0) return null;
  return (
    failures.find((failure) => failure.kind === 'quota') ??
    failures.find((failure) => failure.kind === 'key') ??
    failures[failures.length - 1]
  );
}
