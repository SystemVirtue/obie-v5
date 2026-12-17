import { assert, assertEquals } from 'jsr:@std/assert@1';
import type { KeylessConfig } from './config.ts';
import {
  buildProviders,
  clearHealthCache,
  decideKeylessFallback,
  getProviderHealth,
  providerOrder,
  runKeylessSearch,
  type ProviderRegistry,
} from './router.ts';
import {
  YouTubeSearchError,
  type NormalisedSearchResult,
  type SearchFailureKind,
  type SearchProviderName,
  type YouTubeSearchProvider,
} from './types.ts';

function config(overrides: Partial<KeylessConfig> = {}): KeylessConfig {
  return {
    enabled: true,
    primary: 'invidious',
    secondary: null,
    timeoutMs: 8000,
    instances: { invidious: ['https://inv.example.com'], piped: [] },
    ...overrides,
  };
}

function result(provider: SearchProviderName): NormalisedSearchResult {
  return {
    videoId: 'dQw4w9WgXcQ',
    title: 't',
    channelTitle: 'c',
    thumbnailUrl: '',
    duration: 1,
    publishedAt: null,
    description: '',
    provider,
    videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  };
}

function succeeding(name: SearchProviderName, results: NormalisedSearchResult[]): YouTubeSearchProvider {
  return {
    name,
    search: () => Promise.resolve(results),
    healthCheck: () => Promise.resolve({ ok: true, provider: name, reason: null }),
  };
}

function failing(name: SearchProviderName, kind: SearchFailureKind): YouTubeSearchProvider {
  return {
    name,
    search: () => Promise.reject(new YouTubeSearchError(kind, `${name} down`, name)),
    healthCheck: () => Promise.resolve({ ok: false, provider: name, reason: 'down' }),
  };
}

// ---------------------------------------------------------------------------
// Fallback policy
// ---------------------------------------------------------------------------

Deno.test('recovery: a working YouTube Data API key never triggers a fallback', () => {
  const decision = decideKeylessFallback({ failureKind: null, keylessAllowed: true, config: config() });
  assertEquals(decision, { shouldFallback: false, reason: 'youtube_data_api_succeeded' });
});

Deno.test('quota exhaustion with the setting ON falls back to keyless', () => {
  const decision = decideKeylessFallback({ failureKind: 'quota', keylessAllowed: true, config: config() });
  assertEquals(decision, { shouldFallback: true, reason: 'youtube_quota_exhausted' });
});

Deno.test('quota exhaustion with the setting OFF does not fall back', () => {
  const decision = decideKeylessFallback({ failureKind: 'quota', keylessAllowed: false, config: config() });
  assertEquals(decision.shouldFallback, false);
  assertEquals(decision.reason, 'keyless_disabled_by_admin');
});

Deno.test('the environment kill switch disables fallback even when the setting is ON', () => {
  const decision = decideKeylessFallback({
    failureKind: 'quota',
    keylessAllowed: true,
    config: config({ enabled: false }),
  });
  assertEquals(decision.shouldFallback, false);
  assertEquals(decision.reason, 'keyless_disabled_by_environment');
});

Deno.test('fallback is skipped when no keyless provider is configured', () => {
  const decision = decideKeylessFallback({
    failureKind: 'quota',
    keylessAllowed: true,
    config: config({ primary: null, secondary: null, instances: { invidious: [], piped: [] } }),
  });
  assertEquals(decision.shouldFallback, false);
  assertEquals(decision.reason, 'no_keyless_provider_configured');
});

Deno.test('every non-quota YouTube failure is left for the existing paths to handle', () => {
  for (const kind of ['key', 'network', 'timeout', 'server', 'unavailable', 'other'] as const) {
    const decision = decideKeylessFallback({ failureKind: kind, keylessAllowed: true, config: config() });
    assertEquals(decision.shouldFallback, false, `expected no keyless fallback for a ${kind} failure`);
    assertEquals(decision.reason, `youtube_failure_not_quota:${kind}`);
  }
});

// ---------------------------------------------------------------------------
// Provider ordering and construction
// ---------------------------------------------------------------------------

Deno.test('provider order is primary then secondary, without repeats', () => {
  assertEquals(providerOrder(config({ primary: 'invidious', secondary: 'piped' })), ['invidious', 'piped']);
  assertEquals(providerOrder(config({ primary: 'piped', secondary: 'piped' })), ['piped']);
  assertEquals(providerOrder(config({ primary: null, secondary: null })), []);
});

Deno.test('buildProviders only instantiates providers that have instances', () => {
  const providers = buildProviders(config({ instances: { invidious: ['https://inv.example.com'], piped: [] } }));
  assert(providers.invidious);
  assertEquals(providers.piped, undefined);
});

// ---------------------------------------------------------------------------
// Keyless search execution
// ---------------------------------------------------------------------------

function registry(entries: ProviderRegistry): ProviderRegistry {
  return entries;
}

Deno.test('a successful Invidious search is returned without consulting Piped', async () => {
  let pipedCalls = 0;
  const piped = succeeding('piped', [result('piped')]);
  const watchedPiped: YouTubeSearchProvider = {
    ...piped,
    search: () => {
      pipedCalls += 1;
      return piped.search('');
    },
  };

  const outcome = await runKeylessSearch('q', config({ primary: 'invidious', secondary: 'piped' }), registry({
    invidious: succeeding('invidious', [result('invidious')]),
    piped: watchedPiped,
  }));

  assertEquals(outcome.provider, 'invidious');
  assertEquals(outcome.results.length, 1);
  assertEquals(outcome.results[0].provider, 'invidious');
  assertEquals(outcome.attempted, ['invidious']);
  assertEquals(outcome.failure, null);
  assertEquals(pipedCalls, 0);
});

Deno.test('a successful Piped search works when Piped is the primary provider', async () => {
  const outcome = await runKeylessSearch('q', config({ primary: 'piped', secondary: null }), registry({
    piped: succeeding('piped', [result('piped')]),
  }));
  assertEquals(outcome.provider, 'piped');
  assertEquals(outcome.results[0].provider, 'piped');
  assertEquals(outcome.attempted, ['piped']);
});

Deno.test('Invidious unavailable falls through to Piped', async () => {
  const outcome = await runKeylessSearch('q', config({ primary: 'invidious', secondary: 'piped' }), registry({
    invidious: failing('invidious', 'unavailable'),
    piped: succeeding('piped', [result('piped')]),
  }));
  assertEquals(outcome.provider, 'piped');
  assertEquals(outcome.results[0].provider, 'piped');
  assertEquals(outcome.attempted, ['invidious', 'piped']);
});

Deno.test('both keyless providers unavailable yields a failure with no results', async () => {
  const outcome = await runKeylessSearch('q', config({ primary: 'invidious', secondary: 'piped' }), registry({
    invidious: failing('invidious', 'unavailable'),
    piped: failing('piped', 'server'),
  }));
  assertEquals(outcome.provider, null);
  assertEquals(outcome.results, []);
  assertEquals(outcome.attempted, ['invidious', 'piped']);
  assert(outcome.failure !== null);
  assert(outcome.failure.includes('invidious down'));
  assert(outcome.failure.includes('piped down'));
});

Deno.test('an empty result set is a success and does not consult the secondary', async () => {
  let pipedCalls = 0;
  const piped: YouTubeSearchProvider = {
    name: 'piped',
    search: () => {
      pipedCalls += 1;
      return Promise.resolve([result('piped')]);
    },
    healthCheck: () => Promise.resolve({ ok: true, provider: 'piped', reason: null }),
  };

  const outcome = await runKeylessSearch('q', config({ primary: 'invidious', secondary: 'piped' }), registry({
    invidious: succeeding('invidious', []),
    piped,
  }));

  assertEquals(outcome.provider, 'invidious');
  assertEquals(outcome.results, []);
  assertEquals(pipedCalls, 0);
});

// ---------------------------------------------------------------------------
// Health memoisation
// ---------------------------------------------------------------------------

Deno.test('provider health is memoised, forceable and clearable', async () => {
  clearHealthCache();
  let calls = 0;
  const provider: YouTubeSearchProvider = {
    name: 'invidious',
    search: () => Promise.resolve([]),
    healthCheck: () => {
      calls += 1;
      return Promise.resolve({ ok: true, provider: 'invidious', reason: null });
    },
  };

  await getProviderHealth(provider, { now: 0 });
  await getProviderHealth(provider, { now: 1_000 });
  assertEquals(calls, 1, 'a second call inside the TTL must reuse the cached health');

  await getProviderHealth(provider, { now: 70_000 });
  assertEquals(calls, 2, 'a call beyond the TTL must re-check');

  await getProviderHealth(provider, { now: 71_000, force: true });
  assertEquals(calls, 3, 'force must bypass the cache');

  clearHealthCache();
  await getProviderHealth(provider, { now: 72_000 });
  assertEquals(calls, 4, 'clearing the cache must force a fresh check');
});
