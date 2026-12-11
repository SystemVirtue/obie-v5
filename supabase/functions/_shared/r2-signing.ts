const encoder = new TextEncoder();
const DEFAULT_MEDIA_TTL_SECONDS = 6 * 60 * 60;
const DEFAULT_THUMBNAIL_TTL_SECONDS = 15 * 60;
const MAX_TTL_SECONDS = 12 * 60 * 60;

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const normalised = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalised + '='.repeat((4 - normalised.length % 4) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function validateObjectKey(key: string): void {
  if (
    !key ||
    key.startsWith('/') ||
    key.includes('\0') ||
    key.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error('Invalid R2 object key');
  }
}

function encodeObjectKey(key: string): string {
  validateObjectKey(key);
  return key.split('/').map(encodeURIComponent).join('/');
}

async function importPrivateKey(encodedKey: string): Promise<CryptoKey> {
  if (!encodedKey) throw new Error('R2 URL signing private key is not configured');
  return crypto.subtle.importKey(
    'pkcs8',
    decodeBase64(encodedKey),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
}

export async function createSignedR2Url(
  objectKey: string,
  baseUrl: string,
  privateKey: string,
  ttlSeconds = DEFAULT_MEDIA_TTL_SECONDS,
  nowMs = Date.now(),
): Promise<string> {
  const encodedKey = encodeObjectKey(objectKey);
  const base = new URL(baseUrl);
  if (
    base.protocol !== 'https:' ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.pathname !== '/' && base.pathname !== '')
  ) {
    throw new Error('R2 media base URL must be an HTTPS origin without credentials or query');
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new Error(`R2 URL lifetime must be between 1 and ${MAX_TTL_SECONDS} seconds`);
  }

  const expires = Math.floor(nowMs / 1000) + ttlSeconds;
  const payload = `${expires}\n${base.origin}\n${objectKey}`;
  const key = await importPrivateKey(privateKey);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      encoder.encode(payload),
    ),
  );

  const url = new URL(encodedKey, `${base.origin}/`);
  url.searchParams.set('expires', String(expires));
  url.searchParams.set('signature', encodeBase64Url(signature));
  return url.toString();
}

export function getR2ObjectKeyFromUrl(value: string, baseUrl: string): string | null {
  const rawPath = value.match(/^https:\/\/[^/?#]+(\/[^?#]*)?/i)?.[1] ?? '/';
  try {
    if (rawPath.split('/').some((segment) => {
      const decoded = decodeURIComponent(segment);
      return decoded === '.' || decoded === '..';
    })) return null;
  } catch {
    return null;
  }

  let url: URL;
  let base: URL;
  try {
    url = new URL(value);
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    base.protocol !== 'https:' ||
    url.username ||
    url.password ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.pathname !== '/' && base.pathname !== '') ||
    url.origin !== base.origin ||
    url.search ||
    url.hash
  ) return null;

  let key: string;
  try {
    key = decodeURIComponent(url.pathname.slice(1));
    validateObjectKey(key);
  } catch {
    return null;
  }
  return key;
}

export const R2_URL_TTL = {
  media: DEFAULT_MEDIA_TTL_SECONDS,
  thumbnail: DEFAULT_THUMBNAIL_TTL_SECONDS,
} as const;
