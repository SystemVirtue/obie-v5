import { assertEquals, assertRejects } from 'jsr:@std/assert@1';
import { createSignedR2Url, getR2ObjectKeyFromUrl, R2_URL_TTL } from './r2-signing.ts';

async function makeSigningKey(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const privateKey = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  let binary = '';
  for (const byte of privateKey) binary += String.fromCharCode(byte);
  return btoa(binary);
}

Deno.test('signed media URLs preserve key paths and encode special characters', async () => {
  const url = new URL(await createSignedR2Url(
    'DJ Sets/Artist & Song.mp4',
    'https://cloudflare.djamms.app',
    await makeSigningKey(),
    R2_URL_TTL.media,
    1_800_000_000_000,
  ));

  assertEquals(url.origin, 'https://cloudflare.djamms.app');
  assertEquals(url.pathname, '/DJ%20Sets/Artist%20%26%20Song.mp4');
  assertEquals(Number(url.searchParams.get('expires')), 1_800_000_000 + R2_URL_TTL.media);
  assertEquals(url.searchParams.has('signature'), true);
});

Deno.test('URL signing rejects unsafe keys, insecure origins, and excessive lifetimes', async () => {
  const privateKey = await makeSigningKey();
  await assertRejects(() => createSignedR2Url('../private.mp4', 'https://cloudflare.djamms.app', privateKey));
  await assertRejects(() => createSignedR2Url('video.mp4', 'http://cloudflare.djamms.app', privateKey));
  await assertRejects(() => createSignedR2Url('video.mp4', 'https://cloudflare.djamms.app', privateKey, 12 * 60 * 60 + 1));
});

Deno.test('R2 URL parser accepts only canonical URLs from the configured origin', () => {
  const baseUrl = 'https://cloudflare.djamms.app';
  assertEquals(
    getR2ObjectKeyFromUrl('https://cloudflare.djamms.app/tracks/song%20one.mp3', baseUrl),
    'tracks/song one.mp3',
  );
  assertEquals(getR2ObjectKeyFromUrl('https://example.com/tracks/song.mp3', baseUrl), null);
  assertEquals(getR2ObjectKeyFromUrl('https://cloudflare.djamms.app/tracks/song.mp3?token=x', baseUrl), null);
  assertEquals(getR2ObjectKeyFromUrl('https://cloudflare.djamms.app/%2e%2e/private.mp3', baseUrl), null);
});
