import { assertEquals } from 'jsr:@std/assert@1';
import {
  classifyYouTubeFailure,
  isQuotaExhaustion,
  isWellFormedYouTubeApiKey,
  partitionApiKeys,
  shouldRotateApiKey,
  summariseKeyFailures,
} from './youtube-api-key-rotation.ts';

// The real key shape: `AIza` + 35 URL-safe characters (39 total).
const VALID_KEY = `AIzaSy${'A'.repeat(33)}`;

Deno.test('rotates on HTTP 429 even without a key-specific error reason', () => {
  assertEquals(shouldRotateApiKey(429, null, 'Too Many Requests'), true);
});

Deno.test('preserves rotation for recognized key errors and rejects unrelated errors', () => {
  assertEquals(shouldRotateApiKey(403, 'quotaExceeded', 'Quota exceeded'), true);
  assertEquals(shouldRotateApiKey(400, 'badRequest', 'Invalid search query'), false);
  assertEquals(shouldRotateApiKey(500, null, 'Internal server error'), false);
});

Deno.test('isQuotaExhaustion recognises quota signals only', () => {
  assertEquals(isQuotaExhaustion(403, 'quotaExceeded', 'Quota exceeded'), true);
  assertEquals(isQuotaExhaustion(403, 'dailyLimitExceeded', 'Daily Limit Exceeded'), true);
  assertEquals(isQuotaExhaustion(429, null, 'Too Many Requests'), true);
  assertEquals(isQuotaExhaustion(400, null, 'The request quota has been reached'), true);
  assertEquals(isQuotaExhaustion(403, null, 'User Rate Limit Exceeded'), true);

  // Not quota: an invalid/blocked key or a disabled API must not be masked by a
  // keyless fallback, because switching provider would not fix the real problem.
  assertEquals(isQuotaExhaustion(403, 'forbidden', 'Forbidden'), false);
  assertEquals(isQuotaExhaustion(400, 'keyInvalid', 'API key not valid'), false);
  assertEquals(isQuotaExhaustion(403, 'SERVICE_DISABLED', 'YouTube Data API is disabled'), false);
  assertEquals(isQuotaExhaustion(500, null, 'Internal Server Error'), false);
});

Deno.test('classifyYouTubeFailure separates quota, key and other failures', () => {
  assertEquals(classifyYouTubeFailure(403, 'quotaExceeded', 'Quota exceeded'), 'quota');
  assertEquals(classifyYouTubeFailure(429, null, 'Too Many Requests'), 'quota');
  assertEquals(classifyYouTubeFailure(400, 'API_KEY_INVALID', 'API key not valid'), 'key');
  assertEquals(classifyYouTubeFailure(403, 'forbidden', 'Forbidden'), 'key');
  assertEquals(classifyYouTubeFailure(500, null, 'Internal Server Error'), 'other');
  assertEquals(classifyYouTubeFailure(400, 'badRequest', 'Invalid search query'), 'other');
});

Deno.test('isWellFormedYouTubeApiKey accepts real keys and rejects pasted-literal junk', () => {
  assertEquals(isWellFormedYouTubeApiKey(VALID_KEY), true);
  // Surrounding whitespace is tolerated: secrets are trimmed on read.
  assertEquals(isWellFormedYouTubeApiKey(`  ${VALID_KEY}  `), true);

  // Observed production secret: 41 characters containing a space.
  assertEquals(isWellFormedYouTubeApiKey(`${VALID_KEY} x`), false);
  // Fragments a pasted JS array literal explodes into.
  for (const junk of ['const', '=', '[', 'key:', '"AIzaSy', '1"', '];', 'API_KEY']) {
    assertEquals(isWellFormedYouTubeApiKey(junk), false, `expected ${junk} to be rejected`);
  }
});

Deno.test('partitionApiKeys removes pasted-literal junk but keeps real keys', () => {
  // Faithful reproduction of the production pool: a valid numbered key plus the
  // ~85 junk tokens a pasted JS array literal explodes into via /[,\s]+/.
  const junk = `const API_KEY = { key: "${VALID_KEY}", name: "1" };`.split(/[,\s]+/);
  const candidates = [
    { key: VALID_KEY, name: 'YOUTUBE_API_KEY_1' },
    ...junk.map((key) => ({ key, name: 'YOUTUBE_API_KEYS' })),
  ];

  const { usable, rejected } = partitionApiKeys(candidates);

  assertEquals(usable.map((entry) => entry.key), [VALID_KEY]);
  assertEquals(rejected.length, junk.length);
  assertEquals(rejected.some((entry) => entry.key === VALID_KEY), false);
});

Deno.test('partitionApiKeys never empties an unrecognised pool', () => {
  // If YouTube ever changes the key format, degrading to the previous behaviour
  // is safer than refusing to try any key at all.
  const candidates = [{ key: 'not-a-key', name: 'legacy' }];
  const { usable, rejected } = partitionApiKeys(candidates);
  assertEquals(usable, candidates);
  assertEquals(rejected, []);
});

Deno.test('summariseKeyFailures surfaces quota exhaustion instead of the last junk-key error', () => {
  // Regression: rotation walks the whole pool, so the final error was a junk
  // key's badRequest and the actionable 429 quota cause was masked.
  const failures = [
    { message: 'YouTube API key failed (rateLimitExceeded): Quota exceeded', kind: 'quota' as const },
    { message: 'YouTube API key failed (badRequest): API key not valid', kind: 'key' as const },
  ];
  const summary = summariseKeyFailures(failures);
  assertEquals(summary?.kind, 'quota');
  assertEquals(summary?.message.includes('Quota exceeded'), true);
});

Deno.test('summariseKeyFailures falls back sensibly without a quota failure', () => {
  assertEquals(summariseKeyFailures([]), null);
  assertEquals(
    summariseKeyFailures([{ message: 'API key not valid', kind: 'key' }])?.message,
    'API key not valid'
  );
  assertEquals(
    summariseKeyFailures([{ message: 'Something odd', kind: 'other' }])?.message,
    'Something odd'
  );
});

