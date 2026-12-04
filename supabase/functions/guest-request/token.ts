// HMAC-SHA256 session tokens for guest kiosk mode.
//
// Deliberately self-contained (no Deno.serve, no Supabase client) so it can be
// unit-tested directly. Token format: base64url(payload).base64url(signature)

export interface GuestClaims {
  /** guest_sessions.id */
  sid: string;
  /** player_id */
  pid: string;
  /** device_id */
  did: string;
  /** unix seconds */
  exp: number;
}

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const keyCache = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let cached = keyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    );
    keyCache.set(secret, cached);
  }
  return cached;
}

export async function signToken(claims: GuestClaims, secret: string): Promise<string> {
  const payload = b64urlEncode(new TextEncoder().encode(JSON.stringify(claims)));
  const key = await hmacKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return `${payload}.${b64urlEncode(new Uint8Array(signature))}`;
}

/** Returns the claims, or null when the token is malformed, forged, or expired. */
export async function verifyToken(
  token: string,
  secret: string,
  nowMs: number = Date.now()
): Promise<GuestClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature) return null;

  let provided: Uint8Array<ArrayBuffer>;
  try {
    provided = b64urlDecode(signature);
  } catch {
    return null;
  }

  const key = await hmacKey(secret);
  let valid = false;
  try {
    // crypto.subtle.verify is constant-time with respect to the signature bytes.
    valid = await crypto.subtle.verify('HMAC', key, provided, new TextEncoder().encode(payload));
  } catch {
    return null;
  }
  if (!valid) return null;

  let claims: GuestClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
  } catch {
    return null;
  }
  if (
    typeof claims?.sid !== 'string' ||
    typeof claims?.pid !== 'string' ||
    typeof claims?.did !== 'string' ||
    typeof claims?.exp !== 'number'
  ) {
    return null;
  }
  if (claims.exp * 1000 <= nowMs) return null;
  return claims;
}

/** Constant-time string comparison, used for venue tokens. */
export function timingSafeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  // Compare a fixed number of bytes so length alone does not decide timing,
  // then require the true lengths to match.
  let diff = left.length ^ right.length;
  const max = Math.max(left.length, right.length);
  for (let i = 0; i < max; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}
