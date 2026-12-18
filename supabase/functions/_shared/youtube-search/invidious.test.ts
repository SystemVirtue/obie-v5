import { assert, assertEquals, assertRejects, assertThrows } from 'jsr:@std/assert@1';
import { createInvidiousProvider, normaliseInvidiousResults } from './invidious.ts';
import { DEFAULT_MAX_ROUNDS } from './multi-instance.ts';
import { isSearchError, YouTubeSearchError } from './types.ts';

type FetchMock = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const videoRow = {
  type: 'video',
  videoId: 'dQw4w9WgXcQ',
  title: 'Rick Astley - Never Gonna Give You Up',
  author: 'Rick Astley',
  lengthSeconds: 213.0,
  published: 1_500_000_000,
  description: 'the description',
  videoThumbnails: [
    { quality: 'default', url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/default.jpg' },
    { quality: 'high', url: '/vi/dQw4w9WgXcQ/hqdefault.jpg' },
    { quality: 'medium', url: '//i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg' },
  ],
};

Deno.test('invidious normalisation maps a video onto the shared result shape', () => {
  const [result] = normaliseInvidiousResults([videoRow], 'https://inv.example.com');
  assertEquals(result.videoId, 'dQw4w9WgXcQ');
  assertEquals(result.title, 'Rick Astley - Never Gonna Give You Up');
  assertEquals(result.channelTitle, 'Rick Astley');
  assertEquals(result.duration, 213);
  assertEquals(result.provider, 'invidious');
  assertEquals(result.description, 'the description');
  // Playback always points at the official watch page, never a provider stream.
  assertEquals(result.videoUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  // Highest-quality available thumbnail, absolutised against the instance.
  assertEquals(result.thumbnailUrl, 'https://inv.example.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  assertEquals(result.publishedAt, new Date(1_500_000_000 * 1000).toISOString());
});

Deno.test('invidious normalisation keeps only video results', () => {
  const out = normaliseInvidiousResults([
    videoRow,
    { type: 'channel', videoId: 'UCabc', title: 'a channel' },
    { type: 'playlist', videoId: 'PLabc', title: 'a playlist' },
    { type: 'video', title: 'missing id' },
    null,
  ], 'https://inv.example.com');
  assertEquals(out.length, 1);
  assertEquals(out[0].videoId, 'dQw4w9WgXcQ');
});

Deno.test('invidious normalisation tolerates missing fields', () => {
  const [result] = normaliseInvidiousResults(
    [{ type: 'video', videoId: 'abc123' }],
    'https://inv.example.com'
  );
  assertEquals(result.title, '');
  assertEquals(result.channelTitle, '');
  assertEquals(result.duration, 0);
  assertEquals(result.publishedAt, null);
  assertEquals(result.thumbnailUrl, '');
});

Deno.test('invidious normalisation rejects a non-array response', () => {
  const error = assertThrows(
    () => normaliseInvidiousResults({ error: 'nope' }, 'https://inv.example.com'),
    YouTubeSearchError
  );
  assertEquals((error as YouTubeSearchError).kind, 'malformed');
});

Deno.test('invidious search hits the documented endpoint and returns results', async () => {
  let calledUrl = '';
  const fetchMock: FetchMock = (input) => {
    calledUrl = String(input);
    return Promise.resolve(jsonResponse([videoRow]));
  };
  const provider = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: fetchMock as unknown as typeof fetch,
  });

  const results = await provider.search('never gonna give you up');
  assertEquals(results.length, 1);
  assertEquals(results[0].videoId, 'dQw4w9WgXcQ');
  assertEquals(provider.name, 'invidious');
  assertEquals(
    calledUrl,
    'https://inv.example.com/api/v1/search?q=never%20gonna%20give%20you%20up&type=video'
  );
});

Deno.test('invidious search short-circuits an empty query without a request', async () => {
  let calls = 0;
  const provider = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => {
      calls += 1;
      return Promise.resolve(jsonResponse([]));
    }) as unknown as typeof fetch,
  });

  assertEquals(await provider.search('   '), []);
  assertEquals(calls, 0);
});

Deno.test('invidious search honours the requested limit', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ ...videoRow, videoId: `vid${i}` }));
  const provider = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => Promise.resolve(jsonResponse(many))) as unknown as typeof fetch,
  });

  assertEquals((await provider.search('x', { limit: 3 })).length, 3);
});

Deno.test('invidious search surfaces an HTTP failure as a search error', async () => {
  const provider = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => Promise.resolve(jsonResponse({ error: 'slow down' }, 429))) as unknown as typeof fetch,
  });

  const error = await assertRejects(() => provider.search('x'));
  assert(isSearchError(error));
  assert(error.message.includes('429'));
});

Deno.test('invidious search reports a malformed body', async () => {
  const provider = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => Promise.resolve(new Response('not json', { status: 200 }))) as unknown as typeof fetch,
  });

  const error = await assertRejects(() => provider.search('x'));
  assert(isSearchError(error));
  assert(error.message.includes('non-JSON'));
});

Deno.test('invidious search times out and reports a timeout', async () => {
  const hangingFetch: FetchMock = (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal ?? null;
      const abort = () => reject(new DOMException('Aborted', 'AbortError'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });

  const provider = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 20,
    fetchImpl: hangingFetch as unknown as typeof fetch,
  });

  const error = await assertRejects(() => provider.search('x'));
  assert(isSearchError(error));
  assertEquals(error.kind, 'timeout');
});

Deno.test('invidious fails over to the next instance when the first is down', async () => {
  const seen: string[] = [];
  const fetchMock: FetchMock = (input) => {
    const url = String(input);
    seen.push(url);
    if (url.startsWith('https://down.example.com')) return Promise.resolve(jsonResponse({}, 503));
    return Promise.resolve(jsonResponse([videoRow]));
  };
  const provider = createInvidiousProvider({
    instances: ['https://down.example.com', 'https://up.example.com'],
    timeoutMs: 1000,
    fetchImpl: fetchMock as unknown as typeof fetch,
  });

  const results = await provider.search('x');
  assertEquals(results.length, 1);
  assert(seen[0].startsWith('https://down.example.com'));
  assert(seen[1].startsWith('https://up.example.com'));
});

Deno.test('invidious health check reports ok and failure', async () => {
  const ok = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => Promise.resolve(jsonResponse({}))) as unknown as typeof fetch,
  });
  assertEquals(await ok.healthCheck(), { ok: true, provider: 'invidious', reason: null });

  const bad = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => Promise.resolve(jsonResponse({}, 502))) as unknown as typeof fetch,
  });
  const health = await bad.healthCheck();
  assertEquals(health.ok, false);
  assertEquals(health.provider, 'invidious');
  assert(health.reason !== null);
});

// ---------------------------------------------------------------------------
// Transient-failure retries.
//
// Public instances throttle concurrency with 429s and sporadically answer 403.
// Before this policy existed a single blip failed the whole search, which the
// guest/admin surfaces reported as "no results".
// ---------------------------------------------------------------------------

Deno.test('invidious retries a throttled instance instead of failing the search', async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const provider = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => {
      calls += 1;
      return Promise.resolve(
        calls === 1 ? jsonResponse({ error: 'slow down' }, 429) : jsonResponse([videoRow])
      );
    }) as unknown as typeof fetch,
    retry: {
      sleepImpl: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    },
  });

  const results = await provider.search('x');
  assertEquals(results.length, 1);
  assertEquals(calls, 2);
  // The retry waits — with jitter — rather than immediately hammering the instance.
  assertEquals(sleeps.length, 1);
  assert(sleeps[0] > 0);
});

Deno.test('invidious gives up after a bounded number of retries', async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const provider = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => {
      calls += 1;
      return Promise.resolve(jsonResponse({ error: 'slow down' }, 429));
    }) as unknown as typeof fetch,
    retry: {
      sleepImpl: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    },
  });

  const error = await assertRejects(() => provider.search('x'));
  assert(isSearchError(error));
  assertEquals(calls, DEFAULT_MAX_ROUNDS);
  assertEquals(sleeps.length, DEFAULT_MAX_ROUNDS - 1);
});

Deno.test('invidious does not retry a failure that will not heal', async () => {
  let malformedCalls = 0;
  const malformed = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 1000,
    fetchImpl: (() => {
      malformedCalls += 1;
      return Promise.resolve(new Response('not json', { status: 200 }));
    }) as unknown as typeof fetch,
    retry: { sleepImpl: () => Promise.resolve() },
  });
  await assertRejects(() => malformed.search('x'));
  // A malformed body describes the instance's software, not the moment.
  assertEquals(malformedCalls, 1);
});

Deno.test('invidious does not retry an instance that timed out', async () => {
  let calls = 0;
  const hangingFetch: FetchMock = (_input, init) => {
    calls += 1;
    return new Promise((_resolve, reject) => {
      const signal = init?.signal ?? null;
      const abort = () => reject(new DOMException('Aborted', 'AbortError'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  };
  const provider = createInvidiousProvider({
    instances: ['https://inv.example.com'],
    timeoutMs: 20,
    fetchImpl: hangingFetch as unknown as typeof fetch,
    retry: { sleepImpl: () => Promise.resolve() },
  });

  const error = await assertRejects(() => provider.search('x'));
  assert(isSearchError(error));
  assertEquals(error.kind, 'timeout');
  // A timeout already consumed the whole request budget; retrying would only
  // double the worst-case latency.
  assertEquals(calls, 1);
});

Deno.test('invidious fails over to every instance before it retries any of them', async () => {
  const sleeps: number[] = [];
  const seen: string[] = [];
  let firstCalls = 0;
  const provider = createInvidiousProvider({
    instances: ['https://a.example.com', 'https://b.example.com'],
    timeoutMs: 1000,
    fetchImpl: ((input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.startsWith('https://a.example.com')) {
        firstCalls += 1;
        // The throttled instance recovers only on the second pass.
        return Promise.resolve(
          firstCalls === 1 ? jsonResponse({ error: 'slow down' }, 429) : jsonResponse([videoRow])
        );
      }
      return Promise.resolve(jsonResponse({}, 503));
    }) as unknown as typeof fetch,
    retry: {
      sleepImpl: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    },
  });

  const results = await provider.search('x');
  assertEquals(results.length, 1);
  // A healthy secondary must never be made to wait on a backoff.
  assertEquals(seen.slice(0, 2), [
    'https://a.example.com/api/v1/search?q=x&type=video',
    'https://b.example.com/api/v1/search?q=x&type=video',
  ]);
  assertEquals(sleeps.length, 1);
});
