import { assert, assertEquals, assertRejects, assertThrows } from 'jsr:@std/assert@1';
import { createPipedProvider, normalisePipedResults, videoIdFromPipedUrl } from './piped.ts';
import { isSearchError, YouTubeSearchError } from './types.ts';

type FetchMock = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const streamItem = {
  type: 'stream',
  url: '/watch?v=dQw4w9WgXcQ',
  title: 'Rick Astley - Never Gonna Give You Up',
  uploaderName: 'Rick Astley',
  duration: 213,
  uploaded: 1_500_000_000_000,
  shortDescription: 'the description',
  thumbnail: '/img/thumb.jpg',
};

Deno.test('videoIdFromPipedUrl extracts the id from a Piped watch URL', () => {
  assertEquals(videoIdFromPipedUrl('/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assertEquals(videoIdFromPipedUrl('https://piped.example.com/watch?v=dQw4w9WgXcQ&t=1'), 'dQw4w9WgXcQ');
  assertEquals(videoIdFromPipedUrl('/channel/UCabc'), null);
  assertEquals(videoIdFromPipedUrl(''), null);
});

Deno.test('piped normalisation maps a stream onto the shared result shape', () => {
  const [result] = normalisePipedResults({ items: [streamItem] }, 'https://piped.example.com');
  assertEquals(result.videoId, 'dQw4w9WgXcQ');
  assertEquals(result.title, 'Rick Astley - Never Gonna Give You Up');
  assertEquals(result.channelTitle, 'Rick Astley');
  assertEquals(result.duration, 213);
  assertEquals(result.provider, 'piped');
  assertEquals(result.description, 'the description');
  // Playback always points at the official watch page, never a provider stream.
  assertEquals(result.videoUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assertEquals(result.thumbnailUrl, 'https://piped.example.com/img/thumb.jpg');
  assertEquals(result.publishedAt, new Date(1_500_000_000_000).toISOString());
});

Deno.test('piped normalisation keeps only stream items', () => {
  const out = normalisePipedResults({
    items: [
      streamItem,
      { type: 'channel', url: '/channel/UCabc', title: 'a channel' },
      { type: 'playlist', url: '/playlist?list=PLabc', title: 'a playlist' },
      { type: 'stream', url: '/channel/UCabc', title: 'no video id' },
      null,
    ],
  }, 'https://piped.example.com');
  assertEquals(out.length, 1);
  assertEquals(out[0].videoId, 'dQw4w9WgXcQ');
});

Deno.test('piped normalisation rejects a response without an items array', () => {
  for (const payload of [{}, { items: {} }, null]) {
    const error = assertThrows(
      () => normalisePipedResults(payload, 'https://piped.example.com'),
      YouTubeSearchError
    );
    assertEquals((error as YouTubeSearchError).kind, 'malformed');
  }
});

Deno.test('piped search hits the documented endpoint and returns results', async () => {
  let calledUrl = '';
  const fetchMock: FetchMock = (input) => {
    calledUrl = String(input);
    return Promise.resolve(jsonResponse({ items: [streamItem] }));
  };
  const provider = createPipedProvider({
    instances: ['https://piped.example.com'],
    timeoutMs: 1000,
    fetchImpl: fetchMock as unknown as typeof fetch,
  });

  const results = await provider.search('never gonna give you up');
  assertEquals(results.length, 1);
  assertEquals(results[0].videoId, 'dQw4w9WgXcQ');
  assertEquals(provider.name, 'piped');
  assertEquals(
    calledUrl,
    'https://piped.example.com/search?q=never%20gonna%20give%20you%20up&filter=videos'
  );
});

Deno.test('piped search short-circuits an empty query without a request', async () => {
  let calls = 0;
  const provider = createPipedProvider({
    instances: ['https://piped.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => {
      calls += 1;
      return Promise.resolve(jsonResponse({ items: [] }));
    }) as unknown as typeof fetch,
  });

  assertEquals(await provider.search('   '), []);
  assertEquals(calls, 0);
});

Deno.test('piped search surfaces a server failure as a search error', async () => {
  const provider = createPipedProvider({
    instances: ['https://piped.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => Promise.resolve(jsonResponse({ error: 'boom' }, 500))) as unknown as typeof fetch,
  });

  const error = await assertRejects(() => provider.search('x'));
  assert(isSearchError(error));
  assert(error.message.includes('500'));
});

Deno.test('piped search reports a malformed body', async () => {
  const provider = createPipedProvider({
    instances: ['https://piped.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => Promise.resolve(new Response('<html>', { status: 200 }))) as unknown as typeof fetch,
  });

  const error = await assertRejects(() => provider.search('x'));
  assert(isSearchError(error));
  assert(error.message.includes('non-JSON'));
});

Deno.test('piped search times out and reports a timeout', async () => {
  const hangingFetch: FetchMock = (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal ?? null;
      const abort = () => reject(new DOMException('Aborted', 'AbortError'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });

  const provider = createPipedProvider({
    instances: ['https://piped.example.com'],
    timeoutMs: 20,
    fetchImpl: hangingFetch as unknown as typeof fetch,
  });

  const error = await assertRejects(() => provider.search('x'));
  assert(isSearchError(error));
  assertEquals(error.kind, 'timeout');
});

Deno.test('piped health check reports ok and failure', async () => {
  const ok = createPipedProvider({
    instances: ['https://piped.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => Promise.resolve(jsonResponse({}))) as unknown as typeof fetch,
  });
  assertEquals(await ok.healthCheck(), { ok: true, provider: 'piped', reason: null });

  const bad = createPipedProvider({
    instances: ['https://piped.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => Promise.resolve(jsonResponse({}, 503))) as unknown as typeof fetch,
  });
  const health = await bad.healthCheck();
  assertEquals(health.ok, false);
  assertEquals(health.provider, 'piped');
  assert(health.reason !== null);
});

Deno.test('piped health check accepts the plain-text body the endpoint really sends', async () => {
  // Piped answers `/healthcheck` with `text/plain`, so parsing it as JSON used
  // to report a working instance as malformed.
  const ok = createPipedProvider({
    instances: ['https://piped.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() =>
      Promise.resolve(
        new Response('OK', { status: 200, headers: { 'content-type': 'text/plain' } })
      )) as unknown as typeof fetch,
  });
  assertEquals(await ok.healthCheck(), { ok: true, provider: 'piped', reason: null });
});
