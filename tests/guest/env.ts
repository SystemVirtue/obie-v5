/**
 * Shared plumbing for the guest-mode suite.
 *
 * The guest function is normally served by the local Supabase stack at
 * `<VITE_SUPABASE_URL>/functions/v1/guest-request`. The pinned CLI (v1.226.4)
 * cannot re-mount functions once the stack is running, so this suite also
 * supports running the function standalone:
 *
 *   GUEST_FN_URL=http://127.0.0.1:8000/functions/v1/guest-request \
 *     npx playwright test -c playwright.guest.config.ts
 *
 * See docs/guest-requests/DEPLOYMENT_AND_ROLLBACK.md for the full recipe.
 */
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export const PLAYER_ID = '00000000-0000-0000-0000-000000000001';
export const GUEST_BUCKET = 'guesttest';

/** Fixed fixture token, re-seeded before every test. */
export const VENUE_TOKEN = 'venue-e2e-token-123456';

/**
 * Test-only HMAC secret. Obvious by construction so it can never be mistaken
 * for a real credential; production supplies its own via `supabase secrets`.
 */
export const SESSION_SECRET =
  process.env.GUEST_SESSION_SECRET || 'guest-tests-only-secret-0123456789abcdef';

export const SUPABASE_URL = process.env.VITE_SUPABASE_URL || 'http://127.0.0.1:54321';

export const GUEST_FN_PATH = '/functions/v1/guest-request';
export const GUEST_FN_URL = process.env.GUEST_FN_URL || `${SUPABASE_URL}${GUEST_FN_PATH}`;

const DB_URL =
  process.env.GUEST_DB_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

/* ------------------------------------------------------------------- psql */

/**
 * Run SQL against the LOCAL database only. Guests are manipulated directly
 * here because their tables are service_role-only by design.
 */
export function sql(statement: string): string {
  const res = spawnSync('psql', [DB_URL, '-q', '-X', '-tA', '-v', 'ON_ERROR_STOP=1'], {
    input: statement,
    encoding: 'utf8',
  });

  if (res.error) {
    throw new Error(
      `psql could not run (${res.error.message}). Is the local stack up? Try: npx supabase start`,
    );
  }
  if (res.status !== 0) {
    throw new Error(`psql failed:\n${res.stderr || res.stdout}`);
  }
  // Warnings (e.g. the collation-version notice) arrive on stderr and are
  // expected; only a non-zero exit is a failure.
  return res.stdout.trim();
}

/* --------------------------------------------------------------- fixtures */

export interface SeedTrack {
  title: string;
  artist: string;
}

let seedCounter = 0;

/** Insert a track into the R2 index so search can find it. */
export function seedTrack(track: SeedTrack): string {
  seedCounter += 1;
  const slug = `guest-test-${Date.now()}-${seedCounter}`;
  const objectKey = `${slug}.mp4`;
  const quoted = (value: string) => `'${value.replace(/'/g, "''")}'`;

  return sql(`
    INSERT INTO public.r2_files
      (bucket_name, object_key, file_name, public_url, title, artist, duration, thumbnail)
    VALUES
      (${quoted(GUEST_BUCKET)}, ${quoted(objectKey)}, ${quoted(objectKey)},
       ${quoted(`https://example.invalid/${GUEST_BUCKET}/${objectKey}`)},
       ${quoted(track.title)}, ${quoted(track.artist)}, 214,
       ${quoted(`https://example.invalid/${GUEST_BUCKET}/thumb.jpg`)})
    RETURNING id;
  `);
}

/**
 * Return every guest-relevant table to a known state and make the player look
 * online. Runs before each test so cases cannot leak into each other.
 */
export function resetGuestState(): void {
  sql(`
    DELETE FROM public.queue WHERE requested_by = 'guest';
    DELETE FROM public.guest_requests;
    DELETE FROM public.guest_sessions;
    DELETE FROM public.r2_files
      WHERE bucket_name = '${GUEST_BUCKET}'
        AND object_key LIKE 'guest-test-%';

    INSERT INTO public.guest_settings
      (player_id, guest_requests_enabled, session_minutes, rate_limit_count,
       rate_limit_window_seconds, max_active_requests_per_device,
       request_lane, flood_limit_per_hour, venue_token, previous_venue_token)
    VALUES
      ('${PLAYER_ID}', true, 180, 3, 3600, 1, 'priority', 0,
       '${VENUE_TOKEN}', NULL)
    ON CONFLICT (player_id) DO UPDATE SET
      guest_requests_enabled         = true,
      session_minutes                = 180,
      rate_limit_count               = 3,
      rate_limit_window_seconds      = 3600,
      max_active_requests_per_device = 1,
      request_lane                   = 'priority',
      flood_limit_per_hour           = 0,
      venue_token                    = '${VENUE_TOKEN}',
      previous_venue_token           = NULL,
      updated_at                     = now();

    SELECT public.player_heartbeat(p_player_id => '${PLAYER_ID}'::uuid);
  `);
}

/* -------------------------------------------------------------- transport */

export function guestUrl(): string {
  return GUEST_FN_URL;
}

let fnReachable: boolean | null = null;

/**
 * True when the function answers at GUEST_FN_URL. Used to skip (rather than
 * fail) the UI suite on a stack where the function is not mounted.
 */
export async function guestFunctionReachable(): Promise<boolean> {
  if (fnReachable !== null) return fnReachable;
  try {
    const res = await fetch(guestUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'status' }),
      signal: AbortSignal.timeout(5000),
    });
    // 401 (no token) and 400 (unknown action) both prove the function is up;
    // the gateway returns 404 "Function not found" when it is not mounted.
    fnReachable = res.status !== 404;
  } catch {
    fnReachable = false;
  }
  return fnReachable;
}

/** Count the guest requests that are still live (queued and not yet played). */
export function activeGuestRequests(): number {
  return Number(
    sql(`
      SELECT count(*)
      FROM public.guest_requests gr
      JOIN public.queue q ON q.id = gr.queue_item_id
      WHERE q.played_at IS NULL;
    `),
  );
}

/** Read a single scalar from guest_settings. */
export function guestSetting(column: string): string {
  return sql(`SELECT ${column} FROM public.guest_settings WHERE player_id = '${PLAYER_ID}';`);
}
