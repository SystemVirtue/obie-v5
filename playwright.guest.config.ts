/**
 * Playwright config for guest mode only.
 *
 * Kept separate from playwright.config.ts so the existing admin/player/kiosk
 * suites are untouched by this feature. Run it with:
 *
 *   npx playwright test -c playwright.guest.config.ts
 *
 * Requires the local stack (npx supabase start) plus the kiosk dev server,
 * which this config starts for you. See tests/guest/env.ts for how to point
 * the suite at a standalone guest function.
 */
import { defineConfig, devices } from '@playwright/test';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.resolve(__dirname, '.env') });

const KIOSK_URL = process.env.GUEST_KIOSK_URL || 'http://localhost:5175';

/**
 * A narrow phone profile. Only Chromium is installed in this repo, so iPhone
 * device presets (which require WebKit) are emulated by overriding the
 * viewport on a Chromium mobile profile instead.
 */
const phoneNarrow = {
  ...devices['Pixel 7'],
  viewport: { width: 390, height: 844 },
};

export default defineConfig({
  testDir: './tests/guest',

  // The suite drives a single shared local database.
  fullyParallel: false,
  workers: 1,

  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 30_000,

  reporter: [['list']],

  use: {
    headless: true,
    ignoreHTTPSErrors: true,
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      name: 'guest-api',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /api\.spec\.ts$/,
    },
    {
      name: 'guest-ui-pixel7',
      use: { ...devices['Pixel 7'], baseURL: KIOSK_URL },
      testMatch: /ui\.spec\.ts$/,
    },
    {
      name: 'guest-ui-narrow',
      use: { ...phoneNarrow, baseURL: KIOSK_URL },
      testMatch: /ui\.spec\.ts$/,
    },
  ],

  webServer: [
    {
      command: 'npm run dev:kiosk',
      url: KIOSK_URL,
      reuseExistingServer: true,
      timeout: 60_000,
    },
  ],
});
