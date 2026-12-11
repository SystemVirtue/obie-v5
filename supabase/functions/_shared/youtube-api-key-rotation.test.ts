import { assertEquals } from 'jsr:@std/assert@1';
import { shouldRotateApiKey } from './youtube-api-key-rotation.ts';

Deno.test('rotates on HTTP 429 even without a key-specific error reason', () => {
  assertEquals(shouldRotateApiKey(429, null, 'Too Many Requests'), true);
});

Deno.test('preserves rotation for recognized key errors and rejects unrelated errors', () => {
  assertEquals(shouldRotateApiKey(403, 'quotaExceeded', 'Quota exceeded'), true);
  assertEquals(shouldRotateApiKey(400, 'badRequest', 'Invalid search query'), false);
  assertEquals(shouldRotateApiKey(500, null, 'Internal server error'), false);
});
