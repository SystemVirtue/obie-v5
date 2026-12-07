# Guest song requests

A guest scans a QR code at the venue, lands on the kiosk URL with
`?mode=guest`, searches the Cloudflare R2 library with their own phone keyboard,
and puts a song into the live queue — without credits, without freeplay, and
without touching the physical kiosk.

This feature is **additive**. It is reachable only from its own URL, its own
tables, its own RPCs and its own edge function. With `?mode=guest` absent, the
kiosk renders exactly the code it rendered before.

## How a guest uses it

1. The venue prints a QR code (see [Venue setup](#venue-setup)) that encodes
   `https://djamms-kiosk.onrender.com/?mode=guest&v=<venue-token>`.
2. The guest scans it. The app exchanges the venue token for a short-lived
   session token (HMAC-signed, `GUEST_SESSION_SECRET`) and remembers a device id
   in `localStorage`.
3. The guest types a search. Results come from `r2_files` — the same index the
   admin app uses — through the existing GIN index, so searches stay in the
   millisecond range.
4. The guest taps **Add**. The song is enqueued in the configured lane
   (default `priority`, which is the front of the queue).
5. While the device is at its request limit (default: one live request) the Add
   buttons are disabled. At the default cap the app says *"You already have a
   request in the queue"*; above it, it says how many of the allowance are in
   use. When the song plays, or an admin removes it, the guest may request again.

## Safety properties

| Property | How it is enforced |
|---|---|
| Time limit | `guest_settings.session_minutes` (1–180), signed into the session token |
| Active requests per device | `guest_request_song()` counts the device's unplayed rows and refuses at `max_active_requests_per_device` (default `1`, adjustable). "Active" means the `queue` row still exists and `played_at IS NULL` |
| Per-device rate limit | `rate_limit_count` per `rate_limit_window_seconds` (`0` = unlimited) |
| Double-tap | `pg_advisory_xact_lock` in namespace `861421`, chosen so it can never collide with `queue_add`'s `hashtext('queue_'||id)` lock |
| Player offline | The request is refused unless `players.status = 'online'` and the heartbeat is under 30 s old |
| Turning it off | `guest_settings.guest_requests_enabled = false` is a kill switch; a missing row also means disabled |
| Token leakage | Unknown and disabled venue tokens both answer `404 feature_disabled`, so a probe cannot tell them apart |
| Rotation | Rotating keeps the previous token valid for one generation so already-printed codes keep working |

There is deliberately **no** client-side queue logic: the database is the only
source of truth, and the guest app only renders what the RPCs return.

## Venue setup

```bash
# Print the QR code for the current venue token
node scripts/guest-qr.mjs show

# Mint a new token (previous one stays valid until the next rotation)
node scripts/guest-qr.mjs rotate

# Adjust limits (rate_limit_count 0 = unlimited)
node scripts/guest-qr.mjs settings --rate-limit 5 --session-minutes 120

# Switch the feature off entirely
node scripts/guest-qr.mjs disable
```

The script talks to the **local** stack by default. Any non-loopback target is
refused unless you pass `--confirm-production`, which exists so pointing this at
a live venue is a deliberate act.

`guest-qr.png` / `guest-qr.svg` contain the venue token and are gitignored —
do not commit or paste them into an issue.

## Settings

`guest_settings`, one row per player:

| Column | Default | Meaning |
|---|---|---|
| `guest_requests_enabled` | `false` | Kill switch. Missing row = disabled. |
| `session_minutes` | `180` | Session lifetime, `CHECK (1..180)` |
| `rate_limit_count` | `3` | Requests per device per window, `0` = unlimited |
| `rate_limit_window_seconds` | `600` | Window length |
| `max_active_requests_per_device` | `1` | Enforced cap on unplayed requests per device, `CHECK (>= 1)` |
| `request_lane` | `priority` | `priority` or `normal` |
| `flood_limit_per_hour` | `120` | Venue-wide ceiling, `0` = unlimited |
| `venue_token` / `previous_venue_token` | — | Current and previous generation |

### The per-device request cap

`max_active_requests_per_device` is **enforced** inside `guest_request_song`: it
counts the device's rows in `guest_requests` whose `queue_item_id` is still
unplayed and refuses a new request with `request_already_active` once the count
reaches the cap. Raise it to let a guest line up more than one song; the cap
applies to new requests only, so lowering it never removes anything already
queued.

The value is read live, not cached in the session token:

- `guest_request_song` reads the current `guest_settings` row on every request.
- The `status` action re-reads it on every poll and returns it as `max_active`,
  so the guest's "N of M requests" line and the disabled Add button update on
  the next poll after an operator changes it — no re-scan, no re-login.
- A missing `guest_settings` row, or a missing column, falls back to `1`.

Set it with the QR tool, which validates `>= 1`:

```bash
node scripts/guest-qr.mjs settings --max-active 3
```

## Tests

```bash
npm run lint:migration            # additive-only lint over the migration
npm run lint:migration:self-test  # lint's own 15 negative cases
npm run test:guest                # RPC assertions + token unit tests
npm run test:guest-api            # HTTP contract and request state machine
npm run test:guest-ui             # phone-sized browser flows
```

The Playwright suites need the local stack and seed their own fixture data
(`tests/guest/env.ts`); they skip the browser flows rather than fail when the
guest function is not mounted. See
[DEPLOYMENT_AND_ROLLBACK.md](./DEPLOYMENT_AND_ROLLBACK.md) for running the
function standalone.

## Known limits

- There is no captcha and no phone verification. Abuse control is the per-device
  limit plus the venue-wide flood limit, so a determined guest can reset
  `localStorage` and request again.
- `previous_venue_token` has no TTL of its own: it stays valid until the *next*
  rotation retires it. Rotate twice to invalidate every previously printed code.
- Guest mode does not gate on time of day or venue hours.
