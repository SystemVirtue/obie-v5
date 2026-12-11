const MAX_TTL_SECONDS = 12 * 60 * 60;

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, If-Range, If-None-Match',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range, ETag, Last-Modified',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Origin',
  };
}

function response(body, status, extraHeaders = {}) {
  const headers = new Headers(corsHeaders());
  for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
  return new Response(body, { status, headers });
}

function decodeBase64Url(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const normalised = value.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const binary = atob(normalised + '='.repeat((4 - normalised.length % 4) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function decodeObjectKey(pathname) {
  let key;
  try {
    key = decodeURIComponent(pathname.slice(1));
  } catch {
    return null;
  }
  if (
    !key ||
    key.includes('\0') ||
    key.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    return null;
  }
  return key;
}

async function verifyUrl(requestUrl, key, publicKey, expectedOrigin) {
  const url = new URL(requestUrl);
  let configuredOrigin;
  try {
    configuredOrigin = new URL(expectedOrigin).origin;
  } catch {
    throw new Error('R2 URL signing origin is not configured');
  }
  if (url.origin !== configuredOrigin) return false;

  const expiresValues = url.searchParams.getAll('expires');
  const signatureValues = url.searchParams.getAll('signature');
  if (
    expiresValues.length !== 1 ||
    signatureValues.length !== 1 ||
    [...url.searchParams.keys()].some((name) => name !== 'expires' && name !== 'signature')
  ) {
    return false;
  }

  const expires = Number(expiresValues[0]);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expires) || expires <= now || expires > now + MAX_TTL_SECONDS) {
    return false;
  }

  const signature = decodeBase64Url(signatureValues[0]);
  if (!signature) return false;

  try {
    const cryptoKey = await crypto.subtle.importKey(
      'spki',
      Uint8Array.from(atob(publicKey), (char) => char.charCodeAt(0)),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      cryptoKey,
      signature,
      new TextEncoder().encode(`${expires}\n${configuredOrigin}\n${key}`),
    );
  } catch (error) {
    console.error('R2 URL signature verification failed', error);
    throw new Error('R2 URL signing configuration is invalid');
  }
}

function metadataHeaders(object) {
  const headers = new Headers(corsHeaders());
  object.writeHttpMetadata(headers);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('ETag', object.httpEtag);
  headers.set('Last-Modified', object.uploaded.toUTCString());
  headers.set('Cache-Control', 'private, max-age=60, no-transform');
  return headers;
}

async function serve(request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return response('Method not allowed', 405, { Allow: 'GET, HEAD, OPTIONS' });
  }

  const key = decodeObjectKey(new URL(request.url).pathname);
  if (!key) return response('Not found', 404);

  let authorized;
  try {
    authorized = await verifyUrl(
      request.url,
      key,
      env.R2_URL_SIGNING_PUBLIC_KEY,
      env.R2_URL_SIGNING_ORIGIN,
    );
  } catch {
    return response('Gateway configuration error', 500);
  }
  if (!authorized) return response('Forbidden', 403, { 'Cache-Control': 'no-store' });

  const range = request.headers.get('Range');
  let object;
  try {
    if (request.method === 'HEAD') {
      object = await env.BUCKET.head(key);
    } else {
      object = await env.BUCKET.get(
        key,
        range ? { range: request.headers } : undefined,
      );
    }
  } catch (error) {
    console.error('R2 object read failed', error);
    return response('Object read failed', 502);
  }

  if (!object) return response('Not found', 404);

  const headers = metadataHeaders(object);
  if (request.method === 'HEAD') {
    headers.set('Content-Length', String(object.size));
    return new Response(null, { status: 200, headers });
  }

  if (range && object.range) {
    const start = object.range.offset;
    const end = start + object.range.length - 1;
    headers.set('Content-Range', `bytes ${start}-${end}/${object.size}`);
    headers.set('Content-Length', String(object.range.length));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set('Content-Length', String(object.size));
  return new Response(object.body, { status: 200, headers });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return response(null, 204, { 'Access-Control-Max-Age': '86400' });
    }
    return serve(request, env);
  },
};
