// Unit tests for guest session tokens. Run with: deno test supabase/functions/guest-request/
import { assertEquals, assertNotEquals } from 'jsr:@std/assert@1';
import { signToken, timingSafeEqual, verifyToken, type GuestClaims } from './token.ts';

const SECRET = 'test-secret-that-is-at-least-32-chars-long';
const OTHER_SECRET = 'a-completely-different-secret-of-32-chars';

const claims: GuestClaims = {
  sid: '11111111-1111-1111-1111-111111111111',
  pid: '00000000-0000-0000-0000-000000000001',
  did: '22222222-2222-2222-2222-222222222222',
  exp: Math.floor(Date.now() / 1000) + 3600,
};

Deno.test('a freshly signed token verifies and round-trips its claims', async () => {
  const token = await signToken(claims, SECRET);
  const decoded = await verifyToken(token, SECRET);
  assertEquals(decoded, claims);
});

Deno.test('token is compact and URL-safe', async () => {
  const token = await signToken(claims, SECRET);
  assertEquals(token.includes(' '), false);
  assertEquals(token.includes('+'), false);
  assertEquals(token.includes('/'), false);
  assertEquals(token.split('.').length, 2);
});

Deno.test('a token signed with a different secret is rejected', async () => {
  const token = await signToken(claims, OTHER_SECRET);
  assertEquals(await verifyToken(token, SECRET), null);
});

Deno.test('a tampered payload is rejected', async () => {
  const token = await signToken(claims, SECRET);
  const [, signature] = token.split('.');
  const forged = btoa(JSON.stringify({ ...claims, did: '33333333-3333-3333-3333-333333333333' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  assertEquals(await verifyToken(`${forged}.${signature}`, SECRET), null);
});

Deno.test('a tampered signature is rejected', async () => {
  const token = await signToken(claims, SECRET);
  const [payload, signature] = token.split('.');
  const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
  assertEquals(await verifyToken(`${payload}.${flipped}`, SECRET), null);
});

Deno.test('malformed tokens are rejected without throwing', async () => {
  for (const bad of ['', '.', 'abc', 'a.b.c', '!!!.???', 'onlyonepart']) {
    assertEquals(await verifyToken(bad, SECRET), null, `expected null for "${bad}"`);
  }
});

Deno.test('an expired token is rejected at and after its expiry instant', async () => {
  const expSeconds = Math.floor(Date.now() / 1000) + 60;
  const token = await signToken({ ...claims, exp: expSeconds }, SECRET);

  // One second before expiry it is still valid.
  assertEquals((await verifyToken(token, SECRET, expSeconds * 1000 - 1000)) !== null, true);
  // Exactly at expiry it is no longer valid.
  assertEquals(await verifyToken(token, SECRET, expSeconds * 1000), null);
  // Well past expiry it is no longer valid.
  assertEquals(await verifyToken(token, SECRET, expSeconds * 1000 + 1), null);
});

Deno.test('a session may be up to 180 minutes but not longer', async () => {
  const now = Math.floor(Date.now() / 1000);
  const allowed = await signToken({ ...claims, exp: now + 180 * 60 }, SECRET);
  assertEquals((await verifyToken(allowed, SECRET)) !== null, true);

  const expired = await signToken({ ...claims, exp: now - 1 }, SECRET);
  assertEquals(await verifyToken(expired, SECRET), null);
});

Deno.test('claims with missing or wrong-typed fields are rejected', async () => {
  for (const bad of [
    { ...claims, sid: undefined },
    { ...claims, pid: 123 },
    { ...claims, did: null },
    { ...claims, exp: '9999999999' },
  ]) {
    const token = await signToken(bad as unknown as GuestClaims, SECRET);
    assertEquals(await verifyToken(token, SECRET), null);
  }
});

Deno.test('tokens are deterministic for identical claims', async () => {
  const a = await signToken(claims, SECRET);
  const b = await signToken(claims, SECRET);
  assertEquals(a, b);
  assertNotEquals(a, await signToken({ ...claims, exp: claims.exp + 1 }, SECRET));
});

Deno.test('timingSafeEqual matches string equality', () => {
  assertEquals(timingSafeEqual('abc', 'abc'), true);
  assertEquals(timingSafeEqual('abc', 'abd'), false);
  assertEquals(timingSafeEqual('abc', 'ab'), false);
  assertEquals(timingSafeEqual('', ''), true);
  assertEquals(timingSafeEqual('abc', ''), false);
  assertEquals(timingSafeEqual('a'.repeat(200), 'a'.repeat(200)), true);
  assertEquals(timingSafeEqual('a'.repeat(200), 'a'.repeat(199) + 'b'), false);
});
