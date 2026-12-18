/**
 * Guest mode in a real phone-sized browser.
 *
 * Every request the guest app makes to the Supabase function endpoint is
 * forwarded to whichever URL the function is actually answering on, so the app
 * itself is exercised unmodified (no stubbed responses).
 */
import { test, expect, type Page } from '@playwright/test';
import {
  PLAYER_ID,
  VENUE_TOKEN,
  activeGuestRequests,
  guestFunctionReachable,
  guestSetting,
  guestUrl,
  resetGuestState,
  seedTrack,
  sql,
} from './env';

const GUEST_ENTRY = `/?mode=guest&v=${VENUE_TOKEN}`;
const FN_PATTERN = '**/functions/v1/guest-request';

test.beforeEach(async () => {
  resetGuestState();
});

// The guest app polls in the background; drop the forwarder before the context
// closes so a request in flight cannot fail the run at teardown.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/**
 * Send the app's function calls to the URL the function actually answers on,
 * counting the search actions along the way. A search is the expensive unit
 * here: it spends the shared, daily-capped YouTube quota.
 */
async function forwardFunctionCalls(page: Page): Promise<{ searchCalls: () => number }> {
  let searchCalls = 0;
  await page.route(FN_PATTERN, async (route) => {
    try {
      const body = route.request().postDataJSON() as { action?: string } | null;
      if (body?.action === 'search') searchCalls += 1;
    } catch {
      // A request without a JSON body is not a search.
    }
    const response = await route.fetch({ url: guestUrl() });
    await route.fulfill({ response });
  });
  return { searchCalls: () => searchCalls };
}

/* ------------------------------------------------- production safety gate */

test('the physical kiosk is untouched by guest mode', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByPlaceholder('Enter song or artist...')).toBeVisible();
  await expect(page.getByText(/search for music/i).first()).toBeVisible();

  // Nothing from the guest flow may appear on the kiosk route.
  await expect(page.getByRole('heading', { name: 'Request a song', exact: true })).toHaveCount(0);
  await expect(page.getByPlaceholder('Search for a song or artist')).toHaveCount(0);
  await expect(page.getByText('Scan to request a song')).toHaveCount(0);
});

test('guest mode needs the opt-in route', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByPlaceholder('Search for a song or artist')).toHaveCount(0);
  await expect(page.getByPlaceholder('Enter song or artist...')).toBeVisible();
});

test('the guest route asks for a scan when there is no venue token', async ({ page }) => {
  await page.goto('/?mode=guest');

  await expect(page.getByText('Scan to request a song')).toBeVisible();
  await expect(page.getByPlaceholder('Search for a song or artist')).toHaveCount(0);
});

test('an unknown venue token closes the door instead of failing loudly', async ({ page }) => {
  test.skip(!(await guestFunctionReachable()), 'guest function is not reachable');
  await forwardFunctionCalls(page);
  await page.goto('/?mode=guest&v=not-a-real-venue-token');

  await expect(page.getByRole('heading', { name: 'Song requests are closed' })).toBeVisible();
  await expect(page.getByPlaceholder('Search for a song or artist')).toHaveCount(0);
});

/* ------------------------------------------------------- the phone itself */

test('the search box hands typing to the phone keyboard', async ({ page }) => {
  test.skip(!(await guestFunctionReachable()), 'guest function is not reachable');
  await forwardFunctionCalls(page);
  await page.goto(GUEST_ENTRY);

  const input = page.getByPlaceholder('Search for a song or artist');
  await expect(input).toBeVisible();

  // type=search + enterKeyHint=search is what puts a "search" key on iOS/Android.
  await expect(input).toHaveAttribute('type', 'search');
  await expect(input).toHaveAttribute('inputmode', 'search');
  await expect(input).toHaveAttribute('enterkeyhint', 'search');
  await expect(input).toHaveAttribute('autocomplete', 'off');
  await expect(input).toHaveAttribute('autocorrect', 'off');
  await expect(input).toHaveAttribute('autocapitalize', 'none');

  // Below 16px iOS Safari zooms the page on focus and breaks the layout.
  const fontSize = await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(fontSize).toBeGreaterThanOrEqual(16);

  await input.fill('love');
  await expect(page.getByLabel('Clear search')).toBeVisible();
  // The explicit submit is a real, tappable control on the same screen.
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toBeVisible();
});

test('searching is an explicit action, never a side effect of typing', async ({ page }) => {
  test.skip(!(await guestFunctionReachable()), 'guest function is not reachable');
  seedTrack({ title: 'Love Story', artist: 'Taylor Swift' });
  const search = await forwardFunctionCalls(page);
  await page.goto(GUEST_ENTRY);

  const input = page.getByPlaceholder('Search for a song or artist');
  await input.fill('love story');

  // Well past the 350ms debounce this flow used to have: typing alone must not
  // spend a search, and must not paint results.
  await page.waitForTimeout(1_500);
  expect(search.searchCalls()).toBe(0);
  await expect(page.getByText('Love Story')).toHaveCount(0);

  await page.getByRole('button', { name: 'Search', exact: true }).click();

  await expect(page.getByText('Love Story').first()).toBeVisible({ timeout: 10_000 });
  expect(search.searchCalls()).toBe(1);

  // Re-pressing the same text searches again (the input is the source of truth
  // for what the guest sees, not a "did the query change" comparison).
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.waitForTimeout(1_000);
  expect(search.searchCalls()).toBe(2);
});

test('a guest can find a song and request it', async ({ page }) => {
  test.skip(!(await guestFunctionReachable()), 'guest function is not reachable');
  seedTrack({ title: 'Love Story', artist: 'Taylor Swift' });
  await forwardFunctionCalls(page);
  await page.goto(GUEST_ENTRY);

  const input = page.getByPlaceholder('Search for a song or artist');
  await input.fill('love story');
  await page.getByRole('button', { name: 'Search', exact: true }).click();

  const row = page.getByText('Love Story').first();
  await expect(row).toBeVisible({ timeout: 10_000 });

  await page.getByRole('button', { name: 'Add', exact: true }).first().click();

  // Adding is a two-step decision: nothing is requested until the guest has
  // seen the song that will actually play.
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText('Confirm your request')).toBeVisible();
  await expect(sheet.getByRole('heading', { name: 'Love Story' })).toBeVisible();
  expect(activeGuestRequests()).toBe(0);

  await sheet.getByRole('button', { name: 'Add to queue' }).click();

  // The sheet closes and the first request earns the guest a name prompt. That
  // is the app's own signal the request landed, so the reads below are ordered
  // after the write rather than racing it.
  await expect(page.getByRole('heading', { name: 'What should we call you?' })).toBeVisible({
    timeout: 10_000,
  });

  // The database is the source of truth for what the guest just did.
  expect(activeGuestRequests()).toBe(1);
  const queueRow = sql(`
    SELECT q.requested_by || '|' || q.type || '|' || q."position"
    FROM public.queue q
    JOIN public.guest_requests gr ON gr.queue_item_id = q.id;
  `);
  expect(queueRow).toBe('guest|priority|0');
  expect(guestSetting('request_lane')).toBe('priority');
});

test('a refresh does not hand the guest a second request', async ({ page }) => {
  test.skip(!(await guestFunctionReachable()), 'guest function is not reachable');
  await forwardFunctionCalls(page);
  await page.goto(GUEST_ENTRY);

  // Wait for the session handshake to finish before reading storage.
  await expect(page.getByPlaceholder('Search for a song or artist')).toBeVisible();
  const token = await page.evaluate(() => localStorage.getItem('obie_guest_token'));
  expect(token).toBeTruthy();

  await page.reload();

  // The session survives the reload, so the guest is recognised immediately.
  await expect(page.getByPlaceholder('Search for a song or artist')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('obie_guest_token'))).toBe(token);
});
