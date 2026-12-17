import { assert, assertEquals } from 'jsr:@std/assert@1';
import {
  hasUsableProvider,
  instancesEnvName,
  loadKeylessConfig,
  normaliseInstanceUrl,
} from './config.ts';

function envFrom(map: Record<string, string>): (name: string) => string | undefined {
  return (name) => map[name];
}

const BOTH = {
  KEYLESS_INVIDIOUS_INSTANCES: 'https://inv.example.com',
  KEYLESS_PIPED_INSTANCES: 'https://piped.example.com',
};

Deno.test('normaliseInstanceUrl accepts canonical HTTPS instance URLs', () => {
  assertEquals(normaliseInstanceUrl('https://inv.example.com/'), 'https://inv.example.com');
  assertEquals(normaliseInstanceUrl('https://inv.example.com'), 'https://inv.example.com');
  assertEquals(normaliseInstanceUrl('  https://tube.example.com/sub/  '), 'https://tube.example.com/sub');
  assertEquals(normaliseInstanceUrl('https://inv.example.com:8443'), 'https://inv.example.com:8443');
});

Deno.test('normaliseInstanceUrl rejects non-HTTPS, credentials, query and fragment', () => {
  assertEquals(normaliseInstanceUrl('http://inv.example.com'), null);
  assertEquals(normaliseInstanceUrl('ftp://inv.example.com'), null);
  assertEquals(normaliseInstanceUrl('https://user:pass@inv.example.com'), null);
  assertEquals(normaliseInstanceUrl('https://inv.example.com/?x=1'), null);
  assertEquals(normaliseInstanceUrl('https://inv.example.com/#frag'), null);
  assertEquals(normaliseInstanceUrl(''), null);
  assertEquals(normaliseInstanceUrl('not a url'), null);
});

Deno.test('normaliseInstanceUrl blocks SSRF targets', () => {
  for (const host of [
    'localhost',
    'foo.localhost',
    'foo.local',
    'metadata.google.internal',
    '169.254.169.254',
    '127.0.0.1',
    '0.0.0.0',
    '10.0.0.5',
    '172.16.4.4',
    '172.31.9.9',
    '192.168.1.1',
    '100.64.0.1',
    '[::1]',
    '[fe80::1]',
    '[fd00::1]',
    '[::ffff:127.0.0.1]',
  ]) {
    assertEquals(normaliseInstanceUrl(`https://${host}`), null, `expected ${host} to be blocked`);
  }

  // Neighbouring public ranges and ordinary hosts stay usable.
  assert(normaliseInstanceUrl('https://93.184.216.34'));
  assert(normaliseInstanceUrl('https://172.15.0.1'));
  assert(normaliseInstanceUrl('https://172.32.0.1'));
  assert(normaliseInstanceUrl('https://100.63.0.1'));
  assert(normaliseInstanceUrl('https://100.128.0.1'));
  // A hostname that merely starts like a hex IPv6 prefix is not an address.
  assert(normaliseInstanceUrl('https://fc2.example.com'));
  assert(normaliseInstanceUrl('https://fd.example.com'));
  // A global IPv6 literal is allowed; only local ranges are refused.
  assertEquals(normaliseInstanceUrl('https://[2001:db8::1]'), 'https://[2001:db8::1]');
});

Deno.test('keyless config defaults to enabled with an 8s timeout and no provider', () => {
  const cfg = loadKeylessConfig(envFrom({}));
  assertEquals(cfg.enabled, true);
  assertEquals(cfg.timeoutMs, 8000);
  assertEquals(cfg.primary, null);
  assertEquals(cfg.secondary, null);
  assertEquals(hasUsableProvider(cfg), false);
});

Deno.test('keyless timeout is clamped and invalid values fall back to the default', () => {
  assertEquals(loadKeylessConfig(envFrom({ KEYLESS_YOUTUBE_TIMEOUT: '250' })).timeoutMs, 500);
  assertEquals(loadKeylessConfig(envFrom({ KEYLESS_YOUTUBE_TIMEOUT: '99000' })).timeoutMs, 30000);
  assertEquals(loadKeylessConfig(envFrom({ KEYLESS_YOUTUBE_TIMEOUT: 'abc' })).timeoutMs, 8000);
  assertEquals(loadKeylessConfig(envFrom({ KEYLESS_YOUTUBE_TIMEOUT: '12000' })).timeoutMs, 12000);
});

Deno.test('KEYLESS_YOUTUBE_ENABLED acts as a deployment kill switch', () => {
  assertEquals(loadKeylessConfig(envFrom({ KEYLESS_YOUTUBE_ENABLED: 'false' })).enabled, false);
  assertEquals(loadKeylessConfig(envFrom({ KEYLESS_YOUTUBE_ENABLED: 'off' })).enabled, false);
  assertEquals(loadKeylessConfig(envFrom({ KEYLESS_YOUTUBE_ENABLED: 'yes' })).enabled, true);
});

Deno.test('provider config prefers the explicit primary then secondary', () => {
  const cfg = loadKeylessConfig(envFrom({
    ...BOTH,
    KEYLESS_YOUTUBE_PROVIDER: 'invidious',
    KEYLESS_YOUTUBE_SECONDARY_PROVIDER: 'piped',
  }));
  assertEquals(cfg.primary, 'invidious');
  assertEquals(cfg.secondary, 'piped');
});

Deno.test('a provider with no usable instance is not a candidate', () => {
  const cfg = loadKeylessConfig(envFrom({
    KEYLESS_INVIDIOUS_INSTANCES: 'https://inv.example.com',
    KEYLESS_YOUTUBE_PROVIDER: 'piped',
  }));
  assertEquals(cfg.primary, 'invidious');
  assertEquals(cfg.secondary, null);
});

Deno.test('a duplicate secondary is discarded and a lone secondary is promoted', () => {
  const duplicate = loadKeylessConfig(envFrom({
    ...BOTH,
    KEYLESS_YOUTUBE_PROVIDER: 'piped',
    KEYLESS_YOUTUBE_SECONDARY_PROVIDER: 'piped',
  }));
  assertEquals(duplicate.primary, 'piped');
  assertEquals(duplicate.secondary, null);

  const promoted = loadKeylessConfig(envFrom({ ...BOTH, KEYLESS_YOUTUBE_SECONDARY_PROVIDER: 'piped' }));
  assertEquals(promoted.primary, 'piped');
  assertEquals(promoted.secondary, null);
});

Deno.test('instance lists are split, deduped and SSRF-filtered', () => {
  const cfg = loadKeylessConfig(envFrom({
    KEYLESS_INVIDIOUS_INSTANCES:
      'https://a.example.com, https://b.example.com https://a.example.com http://insecure.example.com https://127.0.0.1',
  }));
  assertEquals(cfg.instances.invidious, ['https://a.example.com', 'https://b.example.com']);
});

Deno.test('instancesEnvName maps each provider to its variable', () => {
  assertEquals(instancesEnvName('invidious'), 'KEYLESS_INVIDIOUS_INSTANCES');
  assertEquals(instancesEnvName('piped'), 'KEYLESS_PIPED_INSTANCES');
});
