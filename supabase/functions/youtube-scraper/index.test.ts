// Behaviour tests for the youtube-scraper Edge Function's search pipeline.
//
// These exercise the request handler directly (`handler` is exported for this,
// and YOUTUBE_SCRAPER_NO_SERVE stops the module binding a port). Everything
// external is stubbed: the YouTube Data API, the oEmbed probe and the keyless
// providers all go through the injected global `fetch`, so no test touches a
// real API or a public Invidious/Piped instance.
//
// The module reads its API-key pool and keyless configuration from the
// environment at import time, so each case sets the environment, installs its
// stub and then imports a *fresh* copy of the module.

import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1';

type Handler = (req: Request) => Promise<Response>;

/** `AIza` followed by 35 URL-safe characters, the documented key shape. */
function validKey(letter: string): string {
  return `AIza${letter.repeat(35)}`;
}

const KEY_A = validKey('A');
const KEY_B = validKey('B');
const PIPED_INSTANCE = 'https://piped.example.com';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** What Google returns when the separate "Search Queries per day" limit is spent. */
function quotaExceeded(): Response {
  return json(
    {
      error: {
        code: 429,
        message:
          'Quota exceeded for quota metric \'Search Queries\' and limit \'Search Queries per day\' of service \'youtube.googleapis.com\' for consumer \'project_number:1\'.',
        errors: [{ domain: 'youtube.quota', reason: 'rateLimitExceeded' }],
      },
    },
    429
  );
}

/** What Google returns for a key that does not exist / is restricted. */
function keyInvalid(): Response {
  return json(
    {
      error: {
        code: 400,
        message: 'API key not valid. Please pass a valid API key.',
        errors: [{ domain: 'global', reason: 'badRequest' }],
      },
    },
    400
  );
}

function page(items: unknown[]): Response {
  return json({ items, kind: 'youtube#searchListResponse' });
}

function videoResource(id: string, embeddable = true): unknown {
  return {
    id,
    snippet: {
      title: `Artist ${id} - Song ${id}`,
      channelTitle: `Channel ${id}`,
      thumbnails: { high: { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` } },
    },
    contentDetails: { duration: 'PT3M30S' },
    status: { embeddable },
  };
}

function searchPageFor(ids: string[]): Response {
  return page(
    ids.map((id) => ({
      id: { kind: 'youtube#video', videoId: id },
      snippet: {
        title: `Artist ${id} - Song ${id}`,
        channelTitle: `Channel ${id}`,
        thumbnails: { high: { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` } },
      },
    }))
  );
}

function pipedSearchPage(ids: string[]): Response {
  return json({
    items: ids.map((id) => ({
      type: 'stream',
      url: `/watch?v=${id}`,
      title: `Artist ${id} - Song ${id}`,
      uploaderName: `Channel ${id}`,
      duration: 210,
      uploaded: 1700000000000,
      thumbnail: `https://pipedproxy.example.com/vi/${id}/hqdefault.jpg`,
      shortDescription: '',
    })),
  });
}

interface StubBehaviour {
  search: () => Response;
  videos: (ids: string[]) => Response;
  piped?: () => Response;
}

interface FetchStub {
  /** Every key the Data API was asked for, in order. */
  keysTried: string[];
  /** Every URL fetched, in order. */
  urls: string[];
  restore: () => void;
}

function installFetchStub(behaviour: StubBehaviour): FetchStub {
  const original = globalThis.fetch;
  const keysTried: string[] = [];
  const urls: string[] = [];

  const stub = (input: string | URL | Request): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    urls.push(href);

    if (url.hostname === 'www.googleapis.com') {
      const key = url.searchParams.get('key') ?? '';
      keysTried.push(key);
      if (url.pathname.endsWith('/search')) return Promise.resolve(behaviour.search());
      if (url.pathname.endsWith('/videos')) {
        const ids = (url.searchParams.get('id') ?? '').split(',').filter(Boolean);
        return Promise.resolve(behaviour.videos(ids));
      }
      return Promise.resolve(json({ items: [] }));
    }

    // The oEmbed embeddability probe: everything is playable in these tests.
    if (url.hostname === 'www.youtube.com') return Promise.resolve(json({ title: 'ok' }));

    // The venue-setting read, when a request omits the explicit flag. An empty
    // result set means "no single venue row", i.e. the setting is unresolved and
    // correctly fails closed.
    if (url.hostname === 'test.supabase.co') return Promise.resolve(json([]));

    if (url.hostname === new URL(PIPED_INSTANCE).hostname && behaviour.piped) {
      return Promise.resolve(behaviour.piped());
    }

    return Promise.reject(new Error(`unexpected fetch: ${href}`));
  };

  globalThis.fetch = stub as typeof fetch;
  return { keysTried, urls, restore: () => { globalThis.fetch = original; } };
}

/** Replace the API-key pool and keyless configuration for the next import. */
function useEnvironment(keys: string[], options: { piped?: boolean; rawKeys?: string[] } = {}) {
  Deno.env.set('YOUTUBE_SCRAPER_NO_SERVE', '1');
  // A deployed function always has these; the resolver builds a client lazily
  // and the stub answers its read, so no test reaches the network.
  Deno.env.set('SUPABASE_URL', 'https://test.supabase.co');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
  for (let i = 1; i <= 11; i++) Deno.env.delete(`YOUTUBE_API_KEY_${i}`);
  Deno.env.delete('YOUTUBE_API_KEY');
  Deno.env.delete('YOUTUBE_API_KEYS');
  Deno.env.delete('KEYLESS_INVIDIOUS_INSTANCES');
  Deno.env.delete('KEYLESS_PIPED_INSTANCES');
  Deno.env.delete('KEYLESS_YOUTUBE_PROVIDER');
  Deno.env.delete('KEYLESS_YOUTUBE_SECONDARY_PROVIDER');

  (options.rawKeys ?? keys).forEach((key, index) => Deno.env.set(`YOUTUBE_API_KEY_${index + 1}`, key));
  if (options.piped) {
    Deno.env.set('KEYLESS_YOUTUBE_PROVIDER', 'piped');
    Deno.env.set('KEYLESS_PIPED_INSTANCES', PIPED_INSTANCE);
  }
}

let importCounter = 0;

/** A fresh module instance, so per-case module state never leaks. */
async function loadScraper(): Promise<Handler> {
  importCounter++;
  const module = await import(`./index.ts?case=${importCounter}`) as { handler: Handler };
  return module.handler;
}

function searchRequest(body: Record<string, unknown> = {}): Request {
  return new Request('http://localhost/youtube-scraper', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'search', query: 'daft punk', ...body }),
  });
}

/** A healthy Data API: search hits, metadata hits, everything playable. */
function healthyDataApi(ids: string[] = ['dQw4w9WgXcQ']): StubBehaviour {
  return {
    search: () => searchPageFor(ids),
    videos: (videoIds) => page(videoIds.map((id) => videoResource(id))),
  };
}

Deno.test('search with one working key returns Data API results', async () => {
  useEnvironment([KEY_A]);
  const stub = installFetchStub(healthyDataApi());
  try {
    const handler = await loadScraper();
    const response = await handler(searchRequest({ keyless_allowed: false }));
    const body = await response.json();

    assertEquals(response.status, 200);
    assertEquals(body.count, 1);
    assertEquals(body.videos[0].id, 'dQw4w9WgXcQ');
    // A Data API result carries no provider tag, so the kiosk renders no badge.
    assertEquals(body.provider, undefined);
    assertEquals(body.keyless, undefined);
  } finally {
    stub.restore();
  }
});

Deno.test('an exhausted key rotates to the next configured key', async () => {
  useEnvironment([KEY_A, KEY_B]);
  // Only the second key has quota left.
  const stub = installFetchStub({
    search: () => (stub.keysTried.at(-1) === KEY_A ? quotaExceeded() : searchPageFor(['dQw4w9WgXcQ'])),
    videos: (ids) => page(ids.map((id) => videoResource(id))),
  });
  try {
    const handler = await loadScraper();
    const response = await handler(searchRequest({ keyless_allowed: false }));
    const body = await response.json();

    assertEquals(response.status, 200);
    assertEquals(body.videos[0].id, 'dQw4w9WgXcQ');
    assert(stub.keysTried.includes(KEY_A), 'the exhausted key should have been tried');
    assert(stub.keysTried.includes(KEY_B), 'rotation should have reached the working key');
  } finally {
    stub.restore();
  }
});

Deno.test('all keys exhausted with the setting off reports the quota cause, not the last junk error', async () => {
  useEnvironment([KEY_A, KEY_B]);
  const stub = installFetchStub({
    search: () => quotaExceeded(),
    videos: (ids) => page(ids.map((id) => videoResource(id))),
  });
  try {
    const handler = await loadScraper();
    const response = await handler(searchRequest({ keyless_allowed: false }));
    const body = await response.json();

    assertEquals(response.status, 500);
    // The regression: rotation ended on a key error that masked the real cause.
    assertStringIncludes(String(body.error), 'All API keys exhausted');
    assertStringIncludes(String(body.error), 'Quota exceeded');
    assertEquals(
      stub.urls.some((url) => url.includes(new URL(PIPED_INSTANCE).hostname)),
      false,
      'no keyless provider may be contacted while the setting is off'
    );
  } finally {
    stub.restore();
  }
});

Deno.test('all keys exhausted with the setting on falls back to the keyless provider', async () => {
  useEnvironment([KEY_A, KEY_B], { piped: true });
  const stub = installFetchStub({
    search: () => quotaExceeded(),
    videos: (ids) => page(ids.map((id) => videoResource(id))),
    piped: () => pipedSearchPage(['dQw4w9WgXcQ']),
  });
  try {
    const handler = await loadScraper();
    const response = await handler(searchRequest({ keyless_allowed: true }));
    const body = await response.json();

    assertEquals(response.status, 200);
    assertEquals(body.keyless, true);
    assertEquals(body.provider, 'piped');
    assertEquals(body.count, 1);
    // Rendered through the same normalised `Video` shape as Data API results.
    assertEquals(body.videos[0].id, 'dQw4w9WgXcQ');
    assertEquals(body.videos[0].title, 'Song dQw4w9WgXcQ');
    assertEquals(body.videos[0].artist, 'Artist dQw4w9WgXcQ');
    assertEquals(body.videos[0].url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assertEquals(body.videos[0].provider, 'piped');
  } finally {
    stub.restore();
  }
});

Deno.test('an admin alternatives search honours the same toggle', async () => {
  useEnvironment([KEY_A], { piped: true });
  const stub = installFetchStub({
    search: () => quotaExceeded(),
    videos: (ids) => page(ids.map((id) => videoResource(id))),
    piped: () => pipedSearchPage(['abc12345678', 'dQw4w9WgXcQ']),
  });
  try {
    const handler = await loadScraper();
    // No player id and an explicit flag: the origin-independence contract.
    const response = await handler(
      new Request('http://localhost/youtube-scraper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'alternatives', title: 'Song', artist: 'Artist', keyless_allowed: true }),
      })
    );
    const body = await response.json();

    assertEquals(response.status, 200);
    assertEquals(body.provider, 'piped');
    // `alternatives` still ranks and trims its candidates on the fallback path.
    assert(body.count <= 5, `expected at most 5 alternatives, got ${body.count}`);
    for (const video of body.videos) {
      assert(typeof video.alternativeScore === 'number', 'alternatives results must be scored');
    }
  } finally {
    stub.restore();
  }
});

Deno.test('an invalid key is not treated as quota exhaustion and never triggers keyless', async () => {
  useEnvironment([KEY_A, KEY_B], { piped: true });
  const stub = installFetchStub({
    search: () => keyInvalid(),
    videos: () => keyInvalid(),
    piped: () => pipedSearchPage(['dQw4w9WgXcQ']),
  });
  try {
    const handler = await loadScraper();
    const response = await handler(searchRequest({ keyless_allowed: true }));
    const body = await response.json();

    assertEquals(response.status, 500);
    assertStringIncludes(String(body.error), 'API key not valid');
    assertEquals(
      stub.urls.some((url) => url.includes(new URL(PIPED_INSTANCE).hostname)),
      false,
      'a bad key must not be hidden behind the keyless fallback'
    );
  } finally {
    stub.restore();
  }
});

Deno.test('a network failure is surfaced and does not trigger keyless', async () => {
  useEnvironment([KEY_A], { piped: true });
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    urls.push(href);
    return Promise.reject(new TypeError('network request failed'));
  }) as typeof fetch;

  try {
    const handler = await loadScraper();
    const response = await handler(searchRequest({ keyless_allowed: true }));

    assertEquals(response.status, 500);
    assertEquals(
      urls.some((url) => url.includes(new URL(PIPED_INSTANCE).hostname)),
      false,
      'a transport failure is not a quota exhaustion'
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test('a malformed keyless response leaves search unavailable rather than half-broken', async () => {
  useEnvironment([KEY_A], { piped: true });
  const stub = installFetchStub({
    search: () => quotaExceeded(),
    videos: (ids) => page(ids.map((id) => videoResource(id))),
    piped: () => json({ nonsense: true }),
  });
  try {
    const handler = await loadScraper();
    const response = await handler(searchRequest({ keyless_allowed: true }));
    const body = await response.json();

    assertEquals(response.status, 500);
    assertStringIncludes(String(body.error), 'All API keys exhausted');
  } finally {
    stub.restore();
  }
});

Deno.test('search returns to the Data API as soon as a key has quota again', async () => {
  useEnvironment([KEY_A]);
  let exhausted = true;
  const stub = installFetchStub({
    search: () => (exhausted ? quotaExceeded() : searchPageFor(['dQw4w9WgXcQ'])),
    videos: (ids) => page(ids.map((id) => videoResource(id))),
  });
  try {
    const handler = await loadScraper();

    const first = await handler(searchRequest({ keyless_allowed: false }));
    assertEquals(first.status, 500);

    // Quota resets: the same warm isolate must not stay stuck on keyless.
    exhausted = false;
    const second = await handler(searchRequest({ keyless_allowed: true }));
    const body = await second.json();

    assertEquals(second.status, 200);
    assertEquals(body.videos[0].id, 'dQw4w9WgXcQ');
    assertEquals(body.provider, undefined, 'recovery must not be served by a keyless provider');
    assertEquals(body.keyless, undefined);
  } finally {
    stub.restore();
  }
});

Deno.test('malformed key entries are dropped instead of burning a request each', async () => {
  // A pasted JS array and a truncated key are exactly what production had.
  useEnvironment([], { rawKeys: ['["AIzaSyFake",', 'AIza-short', KEY_B] });
  const stub = installFetchStub({
    search: () => searchPageFor(['dQw4w9WgXcQ']),
    videos: (ids) => page(ids.map((id) => videoResource(id))),
  });
  try {
    const handler = await loadScraper();
    const response = await handler(searchRequest({ keyless_allowed: false }));

    assertEquals(response.status, 200);
    // Both the /search and /videos legs should carry only the well-formed key.
    assertEquals([...new Set(stub.keysTried)], [KEY_B], 'only the well-formed key may reach the API');
  } finally {
    stub.restore();
  }
});
