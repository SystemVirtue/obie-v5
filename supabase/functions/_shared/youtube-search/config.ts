// Configuration for the keyless YouTube search fallback.
//
// Everything here comes from server-side environment variables. The frontend
// never receives an instance URL or any other keyless configuration: it only
// ever sees the provider name that answered a search.
//
// Instance URLs are treated as untrusted input. They are validated against the
// SSRF rules in `normaliseInstanceUrl` before any fetch is attempted, so a
// compromised or mistyped variable cannot make the Edge Function call an
// internal address.

import type { KeylessProviderId } from './types.ts';

export const DEFAULT_TIMEOUT_MS = 8000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 30000;

export interface KeylessConfig {
  /** Global kill switch. `false` disables keyless search everywhere. */
  enabled: boolean;
  /** Provider tried first. `null` when nothing is configured/valid. */
  primary: KeylessProviderId | null;
  /** Provider tried when the primary fails. `null` when not configured. */
  secondary: KeylessProviderId | null;
  timeoutMs: number;
  /** Validated base URLs per provider, in preference order. */
  instances: Record<KeylessProviderId, string[]>;
}

const PROVIDER_IDS: KeylessProviderId[] = ['invidious', 'piped'];

/** Hostnames that must never be reachable through instance configuration. */
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'metadata.goog',
]);

function parseBoolean(raw: string, fallback: boolean): boolean {
  if (!raw) return fallback;
  const value = raw.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return fallback;
}

function parseProviderId(raw: string): KeylessProviderId | null {
  const value = raw.trim().toLowerCase();
  return (PROVIDER_IDS as string[]).includes(value) ? (value as KeylessProviderId) : null;
}

function parseTimeout(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(parsed, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

/** True for a private, loopback or link-local IPv4 address. */
function isBlockedIpv4(octets: number[]): boolean {
  if (octets.length !== 4 || octets.some((o) => o > 255)) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  return false;
}

/**
 * Decode an IPv4-mapped IPv6 literal into its four octets.
 *
 * The WHATWG URL parser normalises `::ffff:127.0.0.1` into the hexadecimal
 * `::ffff:7f00:1`, so the dotted form alone is not enough to catch this.
 */
function parseIpv4Mapped(host: string): number[] | null {
  const dotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (dotted) return dotted.slice(1).map((part) => Number.parseInt(part, 10));

  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!hex) return null;
  const high = Number.parseInt(hex[1], 16);
  const low = Number.parseInt(hex[2], 16);
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
}

/** True for an IPv6 literal that resolves inside a private or local range. */
function isBlockedIpv6(host: string): boolean {
  // Anything written with a leading "::" is either unspecified/loopback or an
  // IPv4-mapped/compatible address; a global address never starts that way.
  if (host.startsWith('::')) {
    const mapped = parseIpv4Mapped(host);
    return mapped ? isBlockedIpv4(mapped) : true;
  }

  const firstHextet = host.split(':')[0];
  const value = firstHextet ? Number.parseInt(firstHextet, 16) : Number.NaN;
  if (!Number.isFinite(value)) return true;
  if ((value & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((value & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((value & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  return false;
}

/** True for IPv4 / IPv6 literals that must not be dialled (SSRF guard). */
function isBlockedIpLiteral(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();

  // Only a literal address is inspected here; a hostname such as
  // "fc2.example.com" must not be mistaken for one.
  if (host.includes(':')) return isBlockedIpv6(host);
  if (host === '0.0.0.0') return true;

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  return isBlockedIpv4(v4.slice(1).map((part) => Number.parseInt(part, 10)));
}

/**
 * Validate and canonicalise a configured instance URL.
 *
 * Returns the origin (plus any deployment sub-path) or `null` when the URL is
 * unusable or unsafe: non-HTTPS, carrying credentials, pointing at a literal
 * private/loopback/link-local address, or containing a query/fragment.
 */
export function normaliseInstanceUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;

  const hostname = url.hostname.toLowerCase();
  if (!hostname) return null;
  if (BLOCKED_HOSTNAMES.has(hostname)) return null;
  if (hostname.endsWith('.localhost') || hostname.endsWith('.local')) return null;
  if (isBlockedIpLiteral(hostname)) return null;

  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

function parseInstances(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,\s]+/)) {
    const normalised = normaliseInstanceUrl(part);
    if (!normalised || seen.has(normalised)) continue;
    seen.add(normalised);
    out.push(normalised);
  }
  return out;
}

export function instancesEnvName(provider: KeylessProviderId): string {
  return provider === 'invidious' ? 'KEYLESS_INVIDIOUS_INSTANCES' : 'KEYLESS_PIPED_INSTANCES';
}

/**
 * Read the keyless configuration from the environment.
 *
 * `KEYLESS_YOUTUBE_ENABLED` defaults to `true` so the administrator-facing
 * setting is the real control; the variable exists as a deployment kill switch
 * (set it to `false` to disable keyless search regardless of the setting).
 */
export function loadKeylessConfig(envLike: (name: string) => string | undefined = Deno.env.get): KeylessConfig {
  const read = (name: string) => (envLike(name) ?? '').trim();

  const instances: Record<KeylessProviderId, string[]> = {
    invidious: parseInstances(read(instancesEnvName('invidious'))),
    piped: parseInstances(read(instancesEnvName('piped'))),
  };

  const requestedPrimary = parseProviderId(read('KEYLESS_YOUTUBE_PROVIDER'));
  const requestedSecondary = parseProviderId(read('KEYLESS_YOUTUBE_SECONDARY_PROVIDER'));

  // A provider without a usable instance is not a candidate.
  const usable = (id: KeylessProviderId | null): KeylessProviderId | null =>
    id && instances[id].length > 0 ? id : null;

  let primary = usable(requestedPrimary);
  let secondary = usable(requestedSecondary);

  // Naming the same provider twice is a configuration mistake, not a retry.
  if (secondary === primary) secondary = null;
  // A secondary without a primary is just a primary.
  if (!primary && secondary) {
    primary = secondary;
    secondary = null;
  }
  // Fall back to whichever provider actually has instances, so a single
  // configured instance is enough to enable the feature.
  if (!primary) primary = usable('invidious') ?? usable('piped');

  return {
    enabled: parseBoolean(read('KEYLESS_YOUTUBE_ENABLED'), true),
    primary,
    secondary,
    timeoutMs: parseTimeout(read('KEYLESS_YOUTUBE_TIMEOUT')),
    instances,
  };
}

/** True when at least one provider could actually serve a search. */
export function hasUsableProvider(config: KeylessConfig): boolean {
  return Boolean(config.primary || config.secondary);
}
