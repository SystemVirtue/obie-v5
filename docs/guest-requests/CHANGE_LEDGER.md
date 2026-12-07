# Change ledger

Every file this feature adds or touches, and why. The point of this list is the
production-safety claim: **the only pre-existing file whose behaviour changes is
`web/kiosk/src/App.tsx`, and it changes by 15 lines that do nothing unless
`?mode=guest` is in the URL.**

## Added

### Database

| File | Purpose |
|---|---|
| `supabase/migrations/20260524000000_guest_requests.sql` | 4 tables (`guest_settings`, `guest_sessions`, `guest_requests`, `guest_media_flags`), 6 functions (`guest_is_karaoke`, `guest_search_media`, `guest_queue_snapshot`, `guest_request_song`, `guest_active_request`, `guest_purge_old_rows`), RLS, grants. Additive only. |
| `supabase/rollbacks/20260524000000_guest_requests_down.sql` | Exact inverse. Verified by running up → down → up and comparing bytes. |
| `supabase/tests/guest_requests_test.sql` | 55 assertions over the RPCs, including the function-privilege lockdown. |

None of these `ALTER` an existing table, view, function or policy. That is
enforced mechanically by `scripts/check-additive-migration.mjs`.

### Edge function

| File | Purpose |
|---|---|
| `supabase/functions/guest-request/index.ts` | HTTP surface: `session`, `search`, `request`, `status`. Calls only `guest_*` RPCs, so it can never widen an existing code path. |
| `supabase/functions/guest-request/token.ts` | HMAC sign/verify with `timingSafeEqual`, parameterised by secret (no `Deno.serve` side effect, so it is unit-testable). |
| `supabase/functions/guest-request/token.test.ts` | 11 token tests. |

### Kiosk frontend

All under `web/kiosk/src/guest/`, which did not exist before:

| File | Purpose |
|---|---|
| `guest/GuestApp.tsx` | Phase machine (`booting`, `needs-venue`, `ready`, `expired`, `unavailable`), 12 s snapshot poll, 30 s expiry tick, 350 ms search debounce, `visualViewport` keyboard inset. |
| `guest/api.ts` | The only network surface for guest mode; typed against the edge function contract. |
| `guest/storage.ts` | `obie_guest_*` keys; device id survives session expiry (it is the enforcement primitive). |
| `guest/components/SearchInput.tsx` | `type=search`, `enterKeyHint=search`, autocomplete/correct off, 17 px so iOS does not zoom. |
| `guest/components/ResultRow.tsx` | One search result + Add button. |
| `guest/components/ActiveRequestBar.tsx` | "You already have a request in the queue". |
| `guest/components/QueueStrip.tsx` | What is coming up next. |
| `guest/components/Toast.tsx` | Transient error copy. |

### Tooling and tests

| File | Purpose |
|---|---|
| `scripts/check-additive-migration.mjs` | 12 rules that fail the build if the migration touches anything pre-existing. Has its own 15 negative cases + allow-cases. |
| `scripts/test-guest-rpcs.mjs` | Runs the SQL assertion file against the local database. |
| `scripts/guest-qr.mjs` | Venue QR + settings CLI, loopback-guarded. |
| `playwright.guest.config.ts` | Isolated Playwright config; the existing `playwright.config.ts` is untouched. |
| `tests/guest/env.ts` | Fixtures, psql helper, reachability probe. |
| `tests/guest/api.spec.ts` | 17 tests: HTTP contract and the request state machine. |
| `tests/guest/ui.spec.ts` | 7 tests, run on two phone profiles. |
| `docs/guest-requests/*` | This document set. |
| `docs/guest-requests/baseline/*.png` | Kiosk and guest screenshots for visual diffing. |

### Configuration

| File | Change |
|---|---|
| `supabase/config.toml` | `+[functions.guest-request]` — registers the new function only. |
| `package.json` | `+qrcode` dev dependency; `+lint:migration`, `+lint:migration:self-test`, `+test:guest`, `+test:guest-token`, `+test:guest-api`, `+test:guest-ui`. No existing script is modified. |
| `.gitignore` | `+guest-qr.png`, `+guest-qr.svg` — they contain the venue token. |
| `deno.lock` / `package-lock.json` | Mechanical, from the added dependencies. |

## Modified (the only pre-existing source file)

| File | Change |
|---|---|
| `web/kiosk/src/App.tsx` | `function App()` renamed to `function KioskApp()`; a new 14-line `App` wrapper returns `<GuestApp />` when `?mode=guest`, otherwise `<KioskApp />`; one import added. Net **+15 / −1**. The kiosk component tree is otherwise byte-identical. |

`tests/guest/ui.spec.ts` asserts this directly: on `/` the kiosk search modal is
present and no guest marker exists, and the guest markers appear only on
`/?mode=guest`.

## Deliberately untouched

`supabase/functions/kiosk-handler/**`, `web/admin/**`, `web/player/**`,
`web/shared/**`, every other file under `web/kiosk/**` (including the global
`web/kiosk/src/index.css`), and every existing migration. The guest path reuses
the existing `queue_add` RPC rather than reimplementing queue insertion, so
queue semantics cannot drift between the kiosk and guest mode.
