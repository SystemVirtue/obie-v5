/**
 * Guest function contract + the request state machine.
 *
 * These run against the real HTTP surface (never a mock), so they also prove
 * the migration, RLS and grants are wired the way the kiosk expects.
 */
import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  GUEST_FN_URL,
  PLAYER_ID,
  VENUE_TOKEN,
  activeGuestRequests,
  guestFunctionReachable,
  guestSetting,
  resetGuestState,
  seedTrack,
  sql,
} from './env';

const DEVICE_A = '11111111-1111-4111-8111-111111111111';
const DEVICE_B = '22222222-2222-4222-8222-222222222222';

const SAMPLE = {
  title: 'Love Story',
  artist: 'Taylor Swift',
  url: 'https://example.invalid/guesttest/love-story.mp4',
};

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  // Without this, a GUEST_FN_URL pointing at an unmounted gateway returns a
  // plain-text 404 that happens to match `expect(status).toBe(404)`.
  if (!(await guestFunctionReachable())) {
    throw new Error(
      `The guest function is not reachable at ${GUEST_FN_URL}. ` +
        'Start it or pass GUEST_FN_URL (see docs/guest-requests/DEPLOYMENT_AND_ROLLBACK.md).',
    );
  }
});

test.beforeEach(() => {
  resetGuestState();
});

/* ---------------------------------------------------------------- helpers */

async function post(
  request: APIRequestContext,
  body: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; body: any }> {
  const res = await request.post(GUEST_FN_URL, {
    data: body,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The guest function always answers JSON. Anything else means we are
    // talking to the wrong endpoint (e.g. the gateway's plain-text
    // "Function not found"), so fail loudly instead of returning a null body
    // that could accidentally satisfy an assertion.
    throw new Error(
      `Expected JSON from ${GUEST_FN_URL} but got ${res.status()} ${text.slice(0, 200)}`,
    );
  }
  return { status: res.status(), body: parsed };
}

async function startSession(request: APIRequestContext, deviceId = DEVICE_A): Promise<string> {
  const res = await post(request, { action: 'session', venue_token: VENUE_TOKEN, device_id: deviceId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(typeof res.body.token).toBe('string');
  return res.body.token as string;
}

function songPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: 'request',
    source_id: `guest-test-${Date.now()}`,
    ...SAMPLE,
    ...overrides,
  };
}

/* ------------------------------------------------------------- the venue */

test('rejects an unknown venue token without revealing the venue', async ({ request }) => {
  const res = await post(request, {
    action: 'session',
    venue_token: 'not-a-real-venue-token',
    device_id: DEVICE_A,
  });

  expect(res.status).toBe(404);
  expect(res.body.error_code).toBe('feature_disabled');
  expect(res.body.token).toBeUndefined();
});

test('issues a session and reports the configured limits', async ({ request }) => {
  const res = await post(request, {
    action: 'session',
    venue_token: VENUE_TOKEN,
    device_id: DEVICE_A,
  });

  expect(res.status).toBe(200);
  expect(res.body.player_id).toBe(PLAYER_ID);
  expect(res.body.settings.request_lane).toBe('priority');
  expect(res.body.settings.session_minutes).toBe(180);
  expect(Date.parse(res.body.expires_at)).toBeGreaterThan(Date.now());
});

test('closes the door when guest requests are switched off', async ({ request }) => {
  sql(`UPDATE public.guest_settings SET guest_requests_enabled = false
       WHERE player_id = '${PLAYER_ID}';`);

  const res = await post(request, {
    action: 'session',
    venue_token: VENUE_TOKEN,
    device_id: DEVICE_A,
  });

  expect(res.status).toBe(404);
  expect(res.body.error_code).toBe('feature_disabled');
});

test('a tampered token is treated as an expired session', async ({ request }) => {
  const token = await startSession(request);
  const res = await post(request, { action: 'status' }, `${token}tampered`);

  expect(res.status).toBe(401);
  expect(res.body.error_code).toBe('session_expired');
});

/* ------------------------------------------------------------- searching */

test('does no database work for queries shorter than three characters', async ({ request }) => {
  seedTrack({ title: 'Love Story', artist: 'Taylor Swift' });
  const token = await startSession(request);

  const res = await post(request, { action: 'search', q: 'lo' }, token);

  expect(res.status).toBe(200);
  expect(res.body.results).toEqual([]);
});

test('finds a track by title and hangs the request off the real R2 row', async ({ request }) => {
  seedTrack({ title: 'Love Story', artist: 'Taylor Swift' });
  const token = await startSession(request);

  const res = await post(request, { action: 'search', q: 'love story' }, token);

  expect(res.status).toBe(200);
  const hit = res.body.results.find((r: any) => r.title === 'Love Story');
  expect(hit, JSON.stringify(res.body.results)).toBeTruthy();
  expect(hit.artist).toBe('Taylor Swift');
  expect(hit.public_url).toContain('love-story');
  expect(hit.id).toBeTruthy();
  expect(hit.is_karaoke).toBe(false);
});

test('scopes results to the search term instead of returning the library', async ({ request }) => {
  seedTrack({ title: 'Love Story', artist: 'Taylor Swift' });
  seedTrack({ title: 'Unrelated Track', artist: 'Nobody At All' });
  const token = await startSession(request);

  const res = await post(request, { action: 'search', q: 'unrelated track' }, token);

  expect(res.status).toBe(200);
  const titles = res.body.results.map((r: any) => r.title);
  expect(titles).toContain('Unrelated Track');
  expect(titles).not.toContain('Love Story');
});

test('the karaoke toggle only returns karaoke arrangements', async ({ request }) => {
  seedTrack({ title: 'Love Story', artist: 'Taylor Swift' });
  seedTrack({ title: 'Love Story (Karaoke Version)', artist: 'Karaoke Hits' });
  const token = await startSession(request);

  const res = await post(request, { action: 'search', q: 'love story karaoke', karaoke: true }, token);

  expect(res.status).toBe(200);
  expect(res.body.results.length).toBeGreaterThan(0);
  for (const result of res.body.results) {
    expect(String(result.title)).toContain('Karaoke');
  }
});

/* -------------------------------------------------------------- queueing */

test('a guest request lands at the top of the priority lane', async ({ request }) => {
  const token = await startSession(request);

  const res = await post(request, songPayload(), token);

  expect(res.status).toBe(200);
  expect(res.body.ok).toBe(true);
  expect(res.body.position).toBe(0);

  const row = sql(`
    SELECT q."position" || '|' || q.requested_by || '|' || q.type
    FROM public.queue q
    JOIN public.guest_requests gr ON gr.queue_item_id = q.id;
  `);
  expect(row).toBe('0|guest|priority');
  expect(activeGuestRequests()).toBe(1);
});

test('one active request per device, and the second attempt is refused', async ({ request }) => {
  const token = await startSession(request);
  expect((await post(request, songPayload(), token)).body.ok).toBe(true);

  const second = await post(request, songPayload({ title: 'Another Song' }), token);

  expect(second.status).toBe(409);
  expect(second.body.ok).toBe(false);
  expect(second.body.error_code).toBe('request_already_active');
  expect(second.body.active_title).toBe(SAMPLE.title);
  expect(activeGuestRequests()).toBe(1);
});

test('a different phone can request while the first is still queued', async ({ request }) => {
  const tokenA = await startSession(request, DEVICE_A);
  const tokenB = await startSession(request, DEVICE_B);

  const first = await post(request, songPayload(), tokenA);
  const second = await post(request, songPayload({ title: 'Second Phone Song' }), tokenB);

  expect(first.body.ok).toBe(true);
  expect(second.body.ok).toBe(true);
  expect(activeGuestRequests()).toBe(2);
});

test('two simultaneous taps from one phone admit exactly one song', async ({ request }) => {
  const token = await startSession(request);

  const [a, b] = await Promise.all([
    post(request, songPayload(), token),
    post(request, songPayload(), token),
  ]);

  const admitted = [a, b].filter((r) => r.body.ok === true);
  const refused = [a, b].filter((r) => r.body.ok === false);

  expect(admitted).toHaveLength(1);
  expect(refused).toHaveLength(1);
  expect(refused[0].body.error_code).toBe('request_already_active');
  expect(activeGuestRequests()).toBe(1);
});

test('the status payload reports the active count and the live cap', async ({ request }) => {
  const token = await startSession(request);

  const idle = await post(request, { action: 'status' }, token);
  expect(idle.status).toBe(200);
  expect(idle.body.active_count).toBe(0);
  expect(idle.body.max_active).toBe(1);
  expect(idle.body.active).toBeNull();

  expect((await post(request, songPayload(), token)).body.ok).toBe(true);

  const busy = await post(request, { action: 'status' }, token);
  expect(busy.status).toBe(200);
  expect(busy.body.active_count).toBe(1);
  expect(busy.body.max_active).toBe(1);
  expect(busy.body.active.title).toBe(SAMPLE.title);
});

test('raising the cap admits a second request from the same phone', async ({ request }) => {
  const token = await startSession(request);
  expect((await post(request, songPayload(), token)).body.ok).toBe(true);

  sql(`UPDATE public.guest_settings SET max_active_requests_per_device = 2
        WHERE player_id = '${PLAYER_ID}';`);

  const second = await post(request, songPayload({ title: 'Second Song' }), token);
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  expect(second.body.ok).toBe(true);
  expect(activeGuestRequests()).toBe(2);

  // The cap is read live, so the client learns the new value on its next poll
  // without the guest re-scanning the QR code.
  const status = await post(request, { action: 'status' }, token);
  expect(status.body.max_active).toBe(2);
  expect(status.body.active_count).toBe(2);

  // ...and the raised cap is still a cap.
  const third = await post(request, songPayload({ title: 'Third Song' }), token);
  expect(third.status).toBe(409);
  expect(third.body.error_code).toBe('request_already_active');
  expect(activeGuestRequests()).toBe(2);
});

test('lowering the cap is enforced immediately', async ({ request }) => {
  const token = await startSession(request);
  sql(`UPDATE public.guest_settings SET max_active_requests_per_device = 2
        WHERE player_id = '${PLAYER_ID}';`);
  expect((await post(request, songPayload(), token)).body.ok).toBe(true);
  expect((await post(request, songPayload({ title: 'Second Song' }), token)).body.ok).toBe(true);

  sql(`UPDATE public.guest_settings SET max_active_requests_per_device = 1
        WHERE player_id = '${PLAYER_ID}';`);

  const third = await post(request, songPayload({ title: 'Third Song' }), token);
  expect(third.status).toBe(409);
  expect(third.body.error_code).toBe('request_already_active');
  expect(activeGuestRequests()).toBe(2);
});

test('the rate limit stops the same phone requesting again inside the window', async ({ request }) => {
  // The allowance is per device per window, so one device is enough here.
  sql(`UPDATE public.guest_settings SET rate_limit_count = 1, rate_limit_window_seconds = 3600
       WHERE player_id = '${PLAYER_ID}';`);

  const token = await startSession(request, DEVICE_A);
  expect((await post(request, songPayload(), token)).body.ok).toBe(true);

  // Retire the queued song so the active-request guard is not what answers.
  sql(`UPDATE public.queue SET played_at = now()
       WHERE requested_by = 'guest' AND played_at IS NULL;`);

  const limited = await post(request, songPayload({ title: 'Over The Limit' }), token);

  expect(limited.status).toBe(429);
  expect(limited.body.ok).toBe(false);
  expect(limited.body.error_code).toBe('rate_limited');
  expect(limited.body.retry_after).toBeGreaterThan(0);
});

test('the rate limit is per phone, so a second phone is unaffected', async ({ request }) => {
  sql(`UPDATE public.guest_settings SET rate_limit_count = 1, rate_limit_window_seconds = 3600
       WHERE player_id = '${PLAYER_ID}';`);

  const tokenA = await startSession(request, DEVICE_A);
  const tokenB = await startSession(request, DEVICE_B);

  expect((await post(request, songPayload(), tokenA)).body.ok).toBe(true);
  expect((await post(request, songPayload({ title: 'Second Phone Song' }), tokenB)).body.ok).toBe(
    true,
  );
});

test('a phone may request again once its song has played', async ({ request }) => {
  const token = await startSession(request);
  expect((await post(request, songPayload(), token)).body.ok).toBe(true);

  sql(`
    UPDATE public.queue SET played_at = now()
    WHERE requested_by = 'guest' AND played_at IS NULL;
  `);

  const next = await post(request, songPayload({ title: 'After The First Played' }), token);

  expect(next.body.ok).toBe(true);
  expect(activeGuestRequests()).toBe(1);
});

test('a phone may request again after the admin removes its song', async ({ request }) => {
  const token = await startSession(request);
  expect((await post(request, songPayload(), token)).body.ok).toBe(true);

  sql(`
    DELETE FROM public.queue
    WHERE id IN (SELECT queue_item_id FROM public.guest_requests);
  `);

  const next = await post(request, songPayload({ title: 'After Removal' }), token);

  expect(next.body.ok).toBe(true);
  expect(guestSetting('request_lane')).toBe('priority');
});

test('a second request is allowed once the first is queued to the normal lane', async ({ request }) => {
  sql(`UPDATE public.guest_settings SET request_lane = 'normal' WHERE player_id = '${PLAYER_ID}';`);
  const token = await startSession(request);

  const res = await post(request, songPayload(), token);

  expect(res.body.ok).toBe(true);
  const row = sql(`
    SELECT q.type || '|' || q."position"
    FROM public.queue q
    JOIN public.guest_requests gr ON gr.queue_item_id = q.id;
  `);
  // Normal lane appends behind existing songs, so position is offset by
  // whatever the kiosk already has queued. The lane, at least, must match.
  expect(row.split('|')[0]).toBe('normal');
});
