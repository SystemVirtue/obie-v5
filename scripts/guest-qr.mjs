#!/usr/bin/env node
/**
 * Venue QR + guest settings tool.
 *
 * Prints the QR code a guest scans to enter guest mode, and manages the
 * venue token behind it. The token is the only thing standing between the
 * public internet and the guest arcade, so rotation is a one-command job.
 *
 * Usage:
 *   node scripts/guest-qr.mjs show                 # current settings + QR
 *   node scripts/guest-qr.mjs rotate               # mint a new venue token
 *   node scripts/guest-qr.mjs enable | disable     # open/close guest requests
 *   node scripts/guest-qr.mjs settings --session-minutes 120 --rate-limit 2
 *   node scripts/guest-qr.mjs url                  # print the guest URL only
 *
 * Options:
 *   --player <uuid>     Target player (default: the default kiosk player)
 *   --base-url <url>    Guest app base URL (default: GUEST_APP_BASE_URL)
 *   --out <file>        PNG output path (default: guest-qr.png)
 *   --no-png            Skip writing the PNG
 *   --confirm-production  Required when the target is not loopback
 *
 * Safety:
 *   Local by default. Any non-loopback target is refused unless
 *   --confirm-production is passed explicitly.
 */

import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import 'dotenv/config';
import QRCode from 'qrcode';

const DEFAULT_PLAYER = '00000000-0000-0000-0000-000000000001';
const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

const args = process.argv.slice(2);
const command = args[0] ?? 'show';

function flag(name) {
  return args.includes(`--${name}`);
}

function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  if (index === -1 || index === args.length - 1) return fallback;
  return args[index + 1];
}

const targetUrl = (option('url') ?? process.env.SUPABASE_URL ?? '').replace(/\/+$/, '');
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const playerId = option('player', DEFAULT_PLAYER);
const baseUrl = (option('base-url') ?? process.env.GUEST_APP_BASE_URL ?? '').replace(/\/+$/, '');
const outPath = option('out', 'guest-qr.png');

function fail(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

if (!targetUrl) fail('SUPABASE_URL is not set. Add it to .env or pass --url.');
if (!serviceKey) fail('SUPABASE_SERVICE_ROLE_KEY is not set. Add it to .env.');

// ----------------------------------------------------------------- safety

const isLoopback = LOOPBACK.test(targetUrl);
if (!isLoopback && !flag('confirm-production')) {
  fail(
    `Refusing to modify a non-local target (${targetUrl}).\n` +
      '  Re-run with --confirm-production if this is intentional.'
  );
}

console.log(`\n  target : ${targetUrl}${isLoopback ? '  (local)' : '  (PRODUCTION)'}`);

const supabase = createClient(targetUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// ---------------------------------------------------------------- helpers

async function readSettings() {
  const { data, error } = await supabase
    .from('guest_settings')
    .select('*')
    .eq('player_id', playerId)
    .maybeSingle();

  if (error) fail(`Could not read guest_settings: ${error.message}`);
  return data;
}

function guestUrl(token) {
  return `${baseUrl}?mode=guest&v=${encodeURIComponent(token)}`;
}

function newVenueToken() {
  // 24 random bytes -> 32 url-safe characters. Short enough for a sparse,
  // easily-scanned QR, long enough to be unguessable.
  return crypto.randomBytes(24).toString('base64url');
}

async function printSettings(settings) {
  if (!settings) {
    console.log('  settings: none — guest mode is not configured for this player.\n');
    return;
  }

  const rows = [
    ['enabled', settings.guest_requests_enabled ? 'yes' : 'no'],
    ['session', `${settings.session_minutes} min`],
    ['max active per device', settings.max_active_requests_per_device],
    ['request lane', settings.request_lane],
    [
      'rate limit',
      settings.rate_limit_count === 0
        ? `unlimited / ${settings.rate_limit_window_seconds}s`
        : `${settings.rate_limit_count} per ${settings.rate_limit_window_seconds}s`,
    ],
    ['flood limit', settings.flood_limit_per_hour === 0 ? 'unlimited' : `${settings.flood_limit_per_hour}/hour`],
    ['venue token', settings.venue_token ? 'set' : 'MISSING'],
    ['rotated', settings.venue_token_rotated_at ?? 'never'],
  ];

  for (const [key, value] of rows) {
    console.log(`  ${String(key).padEnd(22)} ${value}`);
  }
  console.log('');
}

async function printQr(url) {
  console.log(`  url: ${url}\n`);
  if (baseUrl) {
    process.stdout.write(
      (await QRCode.toString(url, { type: 'utf8', margin: 2, errorCorrectionLevel: 'M' }))
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n') + '\n'
    );
  }

  if (!flag('no-png')) {
    await QRCode.toFile(outPath, url, { width: 900, margin: 2, errorCorrectionLevel: 'M' });
    const svgPath = outPath.replace(/\.png$/i, '') + '.svg';
    fs.writeFileSync(svgPath, await QRCode.toString(url, { type: 'svg', margin: 2 }));
    console.log(`  wrote ${outPath} and ${svgPath}`);
    console.log('  Do not commit these files — the URL contains the venue token.\n');
  }
}

// ---------------------------------------------------------------- commands

const COMMANDS = ['show', 'rotate', 'enable', 'disable', 'settings', 'url'];
if (!COMMANDS.includes(command)) {
  fail(`Unknown command: ${command}\n  Try: ${COMMANDS.join(' | ')}`);
}

if (!baseUrl && command !== 'settings' && command !== 'enable' && command !== 'disable') {
  fail(
    'Guest app base URL is not set.\n' +
      '  Pass --base-url https://kiosk.example.com  or set GUEST_APP_BASE_URL in .env.\n' +
      '  The QR must point at the deployed kiosk so phones can reach it.'
  );
}

switch (command) {
  case 'show': {
    const settings = await readSettings();
    await printSettings(settings);
    if (!settings?.venue_token) {
      fail('No venue token yet. Run: node scripts/guest-qr.mjs rotate');
    }
    if (!settings.guest_requests_enabled) {
      console.log('  Note: guest requests are currently DISABLED for this player.\n');
    }
    await printQr(guestUrl(settings.venue_token));
    break;
  }

  case 'url': {
    const settings = await readSettings();
    if (!settings?.venue_token) fail('No venue token yet. Run: node scripts/guest-qr.mjs rotate');
    console.log(guestUrl(settings.venue_token));
    break;
  }

  case 'rotate': {
    const settings = await readSettings();
    const token = newVenueToken();

    const { error } = await supabase
      .from('guest_settings')
      .upsert(
        {
          player_id: playerId,
          venue_token: token,
          // Kept valid so already-printed codes survive one rotation. A second
          // rotation retires the generation before it.
          previous_venue_token: settings?.venue_token ?? null,
          venue_token_rotated_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'player_id' }
      );

    if (error) fail(`Could not rotate the venue token: ${error.message}`);

    console.log(`  rotated. previous token ${settings?.venue_token ? 'still valid' : 'not set'}.\n`);
    await printSettings(await readSettings());
    await printQr(guestUrl(token));
    break;
  }

  case 'enable':
  case 'disable': {
    const enabled = command === 'enable';
    const { error } = await supabase
      .from('guest_settings')
      .upsert(
        { player_id: playerId, guest_requests_enabled: enabled, updated_at: new Date().toISOString() },
        { onConflict: 'player_id' }
      );

    if (error) fail(`Could not update guest_settings: ${error.message}`);
    console.log(`  guest requests ${enabled ? 'ENABLED' : 'DISABLED'} for ${playerId}.\n`);
    await printSettings(await readSettings());
    break;
  }

  case 'settings': {
    const patch = { player_id: playerId, updated_at: new Date().toISOString() };
    const numeric = [
      ['session-minutes', 'session_minutes', 1, 180],
      ['rate-limit', 'rate_limit_count', 0, null],
      ['rate-window', 'rate_limit_window_seconds', 0, null],
      ['flood-limit', 'flood_limit_per_hour', 0, null],
      ['max-active', 'max_active_requests_per_device', 1, null],
    ];

    let changed = false;
    for (const [flagName, column, min, max] of numeric) {
      const raw = option(flagName);
      if (raw === null) continue;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < min || (max !== null && value > max)) {
        fail(
          `--${flagName} must be an integer >= ${min}` + (max !== null ? ` and <= ${max}` : '')
        );
      }
      patch[column] = value;
      changed = true;
    }

    const lane = option('lane');
    if (lane !== null) {
      if (!['priority', 'normal'].includes(lane)) fail('--lane must be priority or normal');
      patch.request_lane = lane;
      changed = true;
    }

    if (!changed) {
      await printSettings(await readSettings());
      break;
    }

    const { error } = await supabase
      .from('guest_settings')
      .upsert(patch, { onConflict: 'player_id' });
    if (error) fail(`Could not update guest_settings: ${error.message}`);

    console.log('  settings updated.\n');
    await printSettings(await readSettings());
    break;
  }

  default:
    fail(`Unknown command: ${command}\n  Try: show | rotate | enable | disable | settings | url`);
}
