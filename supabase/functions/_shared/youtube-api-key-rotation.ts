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

export function shouldRotateApiKey(status: number, reason: string | null, message: string | null): boolean {
  if (status === 429) return true;
  if (status !== 400 && status !== 403) return false;
  if (reason && KEY_FAILURE_REASONS.includes(reason)) return true;
  const text = (message || '').toLowerCase();
  return KEY_FAILURE_MESSAGE_PATTERNS.some((pattern) => text.includes(pattern));
}
