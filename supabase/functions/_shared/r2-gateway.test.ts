import { assertEquals } from 'jsr:@std/assert@1';
import worker from '../../../cloudflare/djamms-r2-gateway/src/index.js';
import { createSignedR2Url, R2_URL_TTL } from './r2-signing.ts';

async function makeSigningKeys(): Promise<{ privateKey: string; publicKey: string }> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const encode = (bytes: ArrayBuffer) => {
    let binary = '';
    for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
    return btoa(binary);
  };
  return {
    privateKey: encode(await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
    publicKey: encode(await crypto.subtle.exportKey('spki', pair.publicKey)),
  };
}

function makeObject(body: string, range?: { offset: number; length: number }) {
  const bytes = new TextEncoder().encode(body);
  const selected = range ? bytes.slice(range.offset, range.offset + range.length) : bytes;
  return {
    body: new Blob([selected]).stream(),
    size: bytes.length,
    range,
    httpEtag: '"test-etag"',
    uploaded: new Date('2026-01-01T00:00:00Z'),
    httpMetadata: { contentType: 'audio/mpeg' },
    writeHttpMetadata(headers: Headers) {
      headers.set('Content-Type', 'audio/mpeg');
    },
  };
}

Deno.test('R2 gateway denies unsigned requests before reading the bucket', async () => {
  let reads = 0;
  const response = await worker.fetch(
    new Request('https://cloudflare.djamms.app/tracks/song.mp3'),
    {
      R2_URL_SIGNING_PUBLIC_KEY: 'unused',
      R2_URL_SIGNING_ORIGIN: 'https://cloudflare.djamms.app',
      BUCKET: {
        get: () => { reads += 1; return null; },
        head: () => { reads += 1; return null; },
      },
    },
  );

  assertEquals(response.status, 403);
  assertEquals(reads, 0);
});

Deno.test('R2 gateway serves signed objects and byte ranges', async () => {
  const keys = await makeSigningKeys();
  const bucket = {
    async get(_key: string, options?: { range: Headers }) {
      const range = options?.range.get('Range');
      if (range === 'bytes=1-3') return makeObject('hello', { offset: 1, length: 3 });
      return makeObject('hello');
    },
    async head() {
      return makeObject('hello');
    },
  };
  const env = {
    R2_URL_SIGNING_PUBLIC_KEY: keys.publicKey,
    R2_URL_SIGNING_ORIGIN: 'https://cloudflare.djamms.app',
    BUCKET: bucket,
  };
  const signedUrl = await createSignedR2Url(
    'tracks/song.mp3',
    'https://cloudflare.djamms.app',
    keys.privateKey,
    R2_URL_TTL.media,
  );

  const fullResponse = await worker.fetch(new Request(signedUrl), env);
  assertEquals(fullResponse.status, 200);
  assertEquals(await fullResponse.text(), 'hello');

  const workersDevUrl = new URL(signedUrl);
  workersDevUrl.host = 'djamms-r2-gateway.example.workers.dev';
  const workersDevResponse = await worker.fetch(new Request(workersDevUrl), env);
  assertEquals(workersDevResponse.status, 403);

  const rangeResponse = await worker.fetch(
    new Request(signedUrl, { headers: { Range: 'bytes=1-3' } }),
    env,
  );
  assertEquals(rangeResponse.status, 206);
  assertEquals(rangeResponse.headers.get('Content-Range'), 'bytes 1-3/5');
  assertEquals(await rangeResponse.text(), 'ell');
});
