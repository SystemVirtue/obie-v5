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
   `https://djamms-kiosk.onrender.com/?mode=guest&v=outsideobie`.
2. The guest scans it. The app exchanges the venue token for a short-lived
   session token (HMAC-signed, `GUEST_SESSION_SECRET`) and remembers a device id
   in `localStorage`.
3. The guest types a search. Results come from two sources, **venue first**:
   the Cloudflare R2 library (the same `r2_files` index the admin app uses,
   reached through the existing GIN index so searches stay in the millisecond
   range), then YouTube. A YouTube hit that duplicates a track the venue already
   owns is dropped, so the same song is never listed twice.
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
| Turning it off | `guest_settings.guest_requests_enabled = false` is a kill switch, toggled from **Admin → Settings → Kiosk → Guest QR Mode**; a missing row also means disabled. Re-checked on every request, so it also stops guests who already hold a live session |
| Token leakage | Unknown and disabled venue tokens both answer `404 feature_disabled`, so a probe cannot tell them apart |
| Rotation | Rotating keeps the previous token valid for one generation so already-printed codes keep working |

There is deliberately **no** client-side queue logic: the database is the only
source of truth, and the guest app only renders what the RPCs return.

## Venue setup

### Turning guest requests on and off

The switch an operator reaches for is **Admin → Settings → Kiosk → Guest QR
Mode → “Allow QR-Code Scan / Requests”**. It reads and writes
`guest_settings.guest_requests_enabled` through the admin-gated `guest-admin`
edge function, and it applies **immediately** — no Save button, no redeploy, and
no re-scan for guests.

It is a true kill switch: `guest_request_song` re-checks the flag on every
request, so switching it off also stops new requests from guests who already
hold a live session. Songs already in the queue keep playing.

`guest_settings` is `service_role`-only (RLS enabled, no policies, all
privileges revoked from `anon` and `authenticated`) because the row holds the
venue token. The admin app therefore cannot read the table directly, and
`guest-admin` is the only privileged path to it; the function requires a
signed-in user who owns the player, and it never returns `venue_token`.

If the panel warns *“No venue token is configured”*, the switch is on but no QR
will work until a token exists — see below.

### Choosing which sources guests can search

Two more switches sit directly under the kill switch in **Admin → Settings →
Kiosk → Guest QR Mode**:

| Switch | Column | Default | Effect when **on** |
|---|---|---|---|
| Show Karaoke / Lyrics Media | `karaoke_enabled` | `true` | Karaoke tracks appear alongside regular songs |
| Show YouTube Results | `youtube_enabled` | `true` | YouTube results are appended after the venue catalogue |

Both are **server-enforced**. The guest page renders its source chips from the
`sources` object the server reports on every search, and `guest-request` clamps
each request against the venue flags before it queries anything — a guest can
only ever *narrow* what the venue allows, never widen it. Flipping a switch
therefore applies to the very next keystroke, with no redeploy and no re-scan.

Karaoke filtering is **inclusive**, which is worth stating plainly because the
older `guest_search_media` flag meant the opposite: **on** = karaoke *alongside*
everything else, **off** = hide karaoke and show everything else.

These switches live in their own table, `guest_search_settings`, rather than in
`guest_settings`. Two reasons: it keeps the new columns out of the table that
holds the venue token, and it makes the absence semantics honest — **no row
means both sources on**, because a venue that has never opened this panel should
get the full search experience. That is deliberately the *opposite* of
`guest_settings`, where a missing row means disabled; the guest-mode kill switch
remains `guest_settings.guest_requests_enabled`.

The admin panel surfaces a failed read of `guest_search_settings` as an explicit
error and hides the switches, rather than showing them in a state where flipping
them would do nothing.

### Command line

```bash
# Print the QR code for the current venue token
node scripts/guest-qr.mjs show

# Print just the URL a guest would land on
node scripts/guest-qr.mjs url

# Mint a new token (previous one stays valid until the next rotation)
node scripts/guest-qr.mjs rotate

# Adjust limits (rate_limit_count 0 = unlimited)
node scripts/guest-qr.mjs settings --rate-limit 5 --session-minutes 120

# Switch the feature off from a terminal (the admin toggle is usually easier)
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
| `guest_requests_enabled` | `false` | Kill switch, toggled from the admin Kiosk settings. Missing row = disabled. |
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

### Search source switches

`guest_search_settings`, one row per player. **No row means both sources on** —
see [Choosing which sources guests can search](#choosing-which-sources-guests-can-search).

| Column | Default | Meaning |
|---|---|---|
| `karaoke_enabled` | `true` | Include karaoke alongside regular songs |
| `youtube_enabled` | `true` | Append YouTube results after the venue catalogue |

Like `guest_settings`, this table is `service_role`-only and is reached only
through `guest-admin` (the `set_search_source` action).

## Tests

```bash
npm run lint:migration            # additive-only lint over the migration
npm run lint:migration:self-test  # lint's own 15 negative cases
npm run test:guest                # RPC assertions + token and search-merge unit tests
npm run test:guest-api            # HTTP contract and request state machine
npm run test:guest-ui             # phone-sized browser flows
```

`test:guest` covers the inclusive-karaoke contract of `guest_search_library`
(`false` hides karaoke, `true` adds it alongside everything else) and the
Cloudflare-wins dedup rules in `supabase/functions/_shared/search-merge.test.ts`.

The Playwright suites need the local stack and seed their own fixture data
(`tests/guest/env.ts`); they skip the browser flows rather than fail when the
guest function is not mounted. See
[DEPLOYMENT_AND_ROLLBACK.md](./DEPLOYMENT_AND_ROLLBACK.md) for running the
function standalone.

## Known limits

- Duplicate detection between the venue catalogue and YouTube is a heuristic, not
  an identity check. It matches on YouTube id when the library row carries one,
  and otherwise on a normalised title signature (bracketed renditions, `Official
  Video`-style noise words and a leading `Artist - ` prefix are stripped) plus a
  compatible-artist check. Near-miss titles can still appear twice, and a
  genuinely different rendition (live vs. studio) is intentionally kept separate.
- There is no captcha and no phone verification. Abuse control is the per-device
  limit plus the venue-wide flood limit, so a determined guest can reset
  `localStorage` and request again.
- `previous_venue_token` has no TTL of its own: it stays valid until the *next*
  rotation retires it. Rotate twice to invalidate every previously printed code.
- Guest mode does not gate on time of day or venue hours.
- The venue token is the **only** gate on guest access: there is no geofencing
  and no in-venue check, so anyone who learns the URL can queue from anywhere.
  The production token is a slug of the venue name, which is already public in
  this repository — treat it as a URL rather than a secret, and rotate it
  (`guest-qr.mjs rotate`) if it is ever abused.
