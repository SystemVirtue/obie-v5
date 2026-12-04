# Phase 0 Reconnaissance — Guest Requests (Kiosk Guest Mode)

Read-only recon for the guest-mode feature. **No code or schema changes were made to produce this document.**
All database evidence below was gathered against the **local** Supabase stack (`127.0.0.1:54322`) only.
The repository is linked to production project `syccqoextpxifmumvxqw` (see `supabase/.temp/project-ref`); nothing in this
phase contacted it, and nothing in the implementation phase may either.

Local schema state at recon time was produced by `supabase start`, which restored the database from backup. The
object inventory below therefore reflects an **existing local database**, not a fresh `db reset`. Gate B re-verifies
schema equivalence on a clean `supabase db reset`.

---

## 1. Queue mechanics

### 1.1 `queue_add` — exact call shape used by kiosk-handler

Current definition: `20260513000000_priority_queue_playback_lifecycle.sql` (~L129–178).

```sql
queue_add(p_player_id UUID, p_media_item_id UUID, p_type TEXT DEFAULT 'normal', p_requested_by TEXT DEFAULT 'admin')
  RETURNS UUID
```

`kiosk-handler` calls it via PostgREST RPC in the `admin_request` action (~L1247–1255) as:

```json
{ "p_player_id": "...", "p_media_item_id": "...", "p_type": "priority", "p_requested_by": "admin" }
```

**It returns the new queue item id (`UUID`).** This is the single most important recon result for requirement 8: the
guest function can persist `queue_item_id` at insert time and later decide "active" by looking that row up, with no
schema change and no change to `queue_add`.

Behaviour: takes `pg_advisory_xact_lock(hashtext('queue_' || p_player_id::text))`, checks `max_queue_size` /
`priority_queue_limit` from `player_settings`, computes `MAX(position)+1` scoped to the requested `type`, inserts, calls
`log_event('queue_add', ...)`, returns the id. Guest requests must reuse all of this unchanged (priority lane = FIFO
behind existing priority items, automatically, because position is `MAX+1` within `type='priority'`).

### 1.2 Priority vs normal

`queue.type` is `'normal' | 'priority'`; position is scoped per type, with `UNIQUE(player_id, type, position)`.
`queue_next` always drains `priority` before `normal`. Guest mode defaults to the priority lane (`request_lane`),
switchable via `guest_settings.request_lane` — no queue logic is duplicated or reimplemented.

### 1.3 Requester / session reference on existing objects

| Object | Requester reference available |
| --- | --- |
| `queue.requested_by` | `TEXT`, comment: "session_id or 'admin' or 'playlist'". Nothing enforces it; kiosk always writes `'admin'`. |
| `kiosk_sessions` | `session_id, player_id, credits, last_active, created_at, ip_address, user_agent` — **no device identity, no queue link**. |
| `media_items` | no requester column. |

**Decision: create `guest_requests` (as specified).** Rationale:

- `queue.requested_by` is an untyped, unvalidated, client-influenced `TEXT` field. Writing a device id there would
  (a) overload a column whose existing contract is `'admin' | 'playlist' | session_id`, (b) leak guest device ids to
  anything that can read the queue (the admin console renders this column), and (c) give zero enforceability —
  requirement 8 needs an authoritative server-side record to check *before* insert, and `queue` is the wrong table to
  audit against because it is mutated by skip/admin-clear/expiry.
- `kiosk_sessions` carries no device binding and is credit-oriented; guest mode must not create credit sessions.
- A dedicated `guest_requests` table with `(player_id, device_id, created_at desc)` is additive, is never exposed to
  anon, and records the `queue_item_id` returned by `queue_add`, which is exactly what "active" needs.

This satisfies the spec's condition ("use it unless recon proves an existing requester reference is sufficient and safe").

### 1.4 How queue items are consumed, and how "now playing" is identified

Consumption is **flag-and-reserve, not delete-only** (this is the subtlety that would break a naive "active" check):

- `queue_next` sets `reserved_at = NOW()` on the row it hands to the player — the row **stays** in the queue.
- `confirm_queue_playback(p_player_id, p_media_item_id)` sets `started_at` and `played_at = NOW()`.
- `mark_queue_playback_failed(...)` sets `failed_at` / `played_at`.
- Stale reservations (>5 min) are reaped by setting `played_at = NOW()` (~L225–245).
- Some paths do `DELETE FROM public.queue` outright.

So a queue row can disappear **or** linger with `played_at` set. Therefore:

> **"Active" = a `guest_requests` row whose `queue_item_id` still exists in `queue` AND `played_at IS NULL`.**
> That single predicate covers skip, admin removal, queue clear, expiry, playback start, and hard delete, with no new
> hooks into any protected function. **No triggers are added to `queue`** (forbidden by 0B.2).

`queue` columns confirmed locally: `id, player_id, type, media_item_id, position, requested_by, requested_at,
played_at, expires_at, reserved_at, started_at, failed_at, retry_count, last_error, last_error_at`.

### 1.5 How the current item is identified (client, protected — unchanged)

The kiosk filters realtime queue events by `current_media_id`; `subscribeToQueue` keeps its 800 ms trailing debounce.
Guest mode does not touch either; guest queue reads go through the new function only.

---

## 2. R2 library as indexed — **discrepancy found and resolved**

Spec 2.5 says the DJAMMS library is "as indexed in `media_items`". That is **not** how the live system works:

- Local evidence: `media_items` holds **1489 rows, all `source_type='youtube'`, zero `cloudflare`**; `r2_files` is the
  actual R2 index (0 rows locally — the local stack has no R2 sync).
- `kiosk-handler.search_r2` queries **`r2_files`** directly (`.select('*').or(title.ilike, file_name.ilike,
  artist.ilike).order('title').limit(50)`).
- `request_r2` **lazily creates** a `media_items` row per request via `create_or_get_media_item(source_id =
  'cloudflare:' || object_key, p_source_type:'cloudflare')`.

`r2_files` columns: `id, bucket_name, object_key, file_name, content_type, size_bytes, etag, last_modified,
public_url, title, artist, duration, thumbnail, tags[], synced_at, created_at, youtube_id`. `UNIQUE(bucket_name,
object_key)`.

**Resolution:** guest search reads `r2_files` (parity with the live kiosk, and it is the only place the full library
exists pre-request). `guest_search_media` returns the same `SearchResult` shape the kiosk already renders
(`{source:'cloudflare', title, artist, thumbnail, videoUrl, duration}`), and the request path reuses the existing
`create_or_get_media_item` → `queue_add` sequence. Because `r2_files` is a *protected, existing* table, search against
it must be read-only, bounded and index-backed — see §9.

---

## 3. `player_settings` exposure — confirms the `venue_token` hazard

`pg_policies` on `player_settings` at recon time:

| policy | cmd | roles | qual |
| --- | --- | --- | --- |
| `Anon can read player settings` | SELECT | public | `true` |
| `Kiosk can read player settings` | SELECT | public | `true` |
| `Owner full access to own player_settings` | ALL | public | `player_id IN (...)` |

Anon can read **every column** of every row: `branding, cloudflare_enabled, coin_per_song, freeplay, karaoke_mode,
kiosk_coin_acceptor_*, max_queue_size, player_mode, priority_queue_limit, search_enabled, ...`.

**Conclusion:** the venue token must live in the new `guest_settings` table (RLS on, zero policies, service-role only),
exactly as specified. It must never be added to `player_settings`, and no guest-facing endpoint may ever return it.

---

## 4. How "player online" is checked today

- `player_heartbeat(p_player_id)` sets `players.status='online'`, `last_heartbeat=NOW()`, and marks other players
  offline when `last_heartbeat < NOW() - INTERVAL '30 seconds'` (`20260426000005_relax_player_heartbeat_timeout.sql`).
- **`kiosk-handler` performs no online check at all** (verified: no `last_heartbeat` / `'online'` literal anywhere in
  that function). Only `system-health` reads `status, last_heartbeat`.

**Consequence:** the guest function must implement its own gate, since "player must be online for the system to work"
is a system principle:

```sql
players.status = 'online' AND players.last_heartbeat > NOW() - INTERVAL '30 seconds'
```

Requesting a song while the player is offline returns a clear guest-facing error rather than queueing into a void.

---

## 5. Karaoke identification

- **No stored karaoke flag exists** on media. `0017_add_karaoke_mode.sql` adds only `player_settings.karaoke_mode`,
  which is a *player lyrics-overlay toggle* — unrelated.
- `r2_files` carries `title`, `file_name`, `object_key` — the three reviewable signals — plus a free-form `tags[]`.
- `web/shared/media-utils.ts` has `NOISE_PATTERNS` that *strip* "(Karaoke)" for display, so display strings cannot be
  used as the detection source.

**Rule for `guest_is_karaoke(...)`** (single rule, `IMMUTABLE`, computed at query time, no stored flag, no migration of
existing data): case-insensitive `'karaoke'` in `title`, `file_name`, or `object_key`.

Limits to document in `GUEST_REQUESTS.md`: files like `Song (Karaoke Version).mp4` are caught; a karaoke file whose
name omits the word (e.g. `Song (Instrumental).mp4`) is not. Optional `scripts/backfill-karaoke.mjs` writes to a
**new** `guest_media_flags` table only (dry-run by default, batches of 500, idempotent, resumable, never automatic).

---

## 6. `system_logs` conventions

Columns: `id, player_id, event, severity, payload, timestamp`. Written by `log_event(...)` and by direct inserts from
edge functions. Observed event names: `queue_add`, `admin_request`, `kiosk_request_player_mismatch`,
`queue_playback_failed`. Observed severities: `debug`, `info`, `warn`, `error`.

Guest logging will follow the same shape with a `guest_*` namespace (`guest_session_created`, `guest_request_added`,
`guest_request_rejected_active`, `guest_rate_limited`, `guest_session_expired`, `guest_token_rejected`,
`guest_search_failed`). Constraints: **no token, no IP, no user-agent, no raw search text** in `payload`; identifiers
are truncated/hashed.

---

## 7. Full object inventory and collision proof

`public` tables (16) at recon time:

```
admin_broadcasts          media_items               player_settings       r2_files
kiosk_sessions            media_playback_overrides  playlist_items        system_logs
player_endpoints          players                   playlists             youtube_alternative_candidates
player_status             playlists_with_counts     queue                 youtube_playability_checks
```

`public` functions (including overloads) at recon time:

```
assign_priority_endpoint, clear_priority_endpoint, cleanup_expired_queue, confirm_queue_playback,
create_or_get_media_item, create_player_for_user, extract_youtube_id, get_my_player_id, handle_new_user,
initialize_player_playlist, kiosk_add_credits, kiosk_decrement_credit, kiosk_increment_credit,
kiosk_request_enqueue, load_playlist, log_event, mark_queue_playback_failed, media_has_playable_route,
player_endpoint_heartbeat, player_heartbeat, playlist_add_item, playlist_append_items, playlist_remove_item,
playlist_reorder_items, playlist_set_active, queue_add, queue_clear, queue_next, queue_remove,
queue_reorder (3 overloads: 3-arg, 4-arg, wrapper), queue_shuffle, queue_skip,
record_youtube_playability, update_updated_at
```

**Collision proof:** the string `guest_` appears in **neither** the table list **nor** the function list, and no
existing object uses the `guest_` prefix. Planned names — `guest_settings`, `guest_sessions`, `guest_requests`,
`guest_media_flags`, `guest_is_karaoke`, `guest_search_media`, `guest_session_exchange`,
`guest_create_request`, `guest_session_status`, `guest_active_request` — are all free.

Note the `queue_reorder` precedent: existing code already carries three overloads of one name, which is precisely why
0B.2 forbids new overloads and requires plain `CREATE FUNCTION` — a name clash must **fail loudly**, never silently
replace something like `queue_add`.

Installed extensions are untouched; no `pg_cron`, no new extension, no `ALTER PUBLICATION` (new tables stay out of
Realtime, so the kiosk/admin realtime subscriptions see nothing new).

---

## 8. Auto-apply / auto-deploy findings (spec 0B.5)

Inspected: `.github/workflows`, `render.yaml`, `RENDER_DEPLOYMENT.md`, `netlify.toml`, `vercel.json`, `Dockerfile`,
`fly.toml`, `app.json`, `setup.sh`, `install-*.sh`, `import-to-production.sh`.

| Vector | Finding |
| --- | --- |
| `.github/workflows/` | **Does not exist.** `.github/` contains only `copilot-instructions.md`. No CI runs tests, applies migrations, or deploys functions. |
| `render.yaml` | **Exists but is 0 bytes** (empty). No `services:`, no build/start commands, no blueprint. |
| `RENDER_DEPLOYMENT.md` | **Exists but is 0 lines** (empty). |
| `netlify.toml` / `vercel.json` | **Absent.** `DEPLOYMENT.md` documents *manual* `vercel`/`netlify deploy` CLI steps for `web/*/dist`; no config file is committed. |
| Supabase GitHub / branching integration | **Not representable in the repo** — it is configured in the Supabase dashboard. Cannot be proven off from source. |
| Scripts | `import-to-production.sh`, `install-*.sh`, `initialize-production.sql` are **manual**, operator-run; `scripts/clone-player-data.mjs` defaults to the production URL and is operator-run (and will not be executed by this work). |

**Conclusion:** nothing *in the repository* auto-applies migrations, auto-deploys functions, or auto-deploys the kiosk
on merge to `main`. Merging does **not** by itself publish anything.

**Two caveats the operator must confirm before merging:**

1. If a **Supabase GitHub integration** (branching/preview) is enabled for `syccqoextpxifmumvxqw`, a merge to `main`
   *could* apply migrations. Verify it is off. If it is on, do not merge: relocate the migration to
   `docs/guest-requests/pending-migration/` instead of `supabase/migrations/`.
2. If **Vercel/Netlify git integration** is connected to this repo in their dashboards (not visible in source), a merge
   to `main` would rebuild and publish the kiosk bundle. That is the normal release path for this app, which is why all
   guest work ships **disabled by default** (no `guest_settings` row ⇒ feature off) and kiosk-mode users never download
   the guest chunk (dynamic `import()`).

Per spec, the migration is placed in `supabase/migrations/` (later timestamp than all existing) on the basis of the
in-repo findings above, with the `pending-migration/` fallback documented and one command away.

---

## 9. EXPLAIN plans at realistic scale (spec 0B.7)

Seeded in a transaction and rolled back (`BEGIN; INSERT … 100000; ANALYZE; EXPLAIN; ROLLBACK`) so the local database is
left unchanged. Note the spec says "seed ≥100k `media_items`"; both tables were measured because the search source
turned out to be `r2_files` (§2).

### 9.1 `media_items` — the naive approach (what the spec assumed) — **REJECTED**

```sql
SELECT ... FROM media_items
WHERE source_type='cloudflare' AND (title ILIKE '%love%' OR artist ILIKE '%love%')
ORDER BY title LIMIT 50;
```

```
Limit (actual time=1699.531..1699.533 rows=0)
  -> Sort  (quicksort, Memory: 25kB)
       -> Seq Scan on media_items (actual time=1699.522..1699.522 rows=0)
            Filter: ((source_type = 'cloudflare') AND ((title ~~* '%love%') OR (artist ~~* '%love%')))
            Rows Removed by Filter: 101489
Execution Time: 1699.571 ms
```

**~1.7 s full seq scan at 100k rows. Not acceptable for a phone search box.**

### 9.2 `r2_files` with the existing GIN index — **ADOPTED**

Existing index: `idx_r2_files_title` = `GIN (to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(file_name,'')))`.

The tsquery expression **must match the index expression byte-for-byte** to be index-backed. Measured:

| Query | Plan | Time |
| --- | --- | --- |
| `to_tsvector('simple', title‖' '‖file_name) @@ plainto_tsquery('simple','song title 1234')` | Bitmap Index Scan on `idx_r2_files_title` | **10.9 ms** |
| same, term `'love'` (no matches) | Bitmap Index Scan | **4.9 ms** |
| same with prefix `to_tsquery('simple','sng:* & tit:*')` | Bitmap Index Scan | **22.6 ms** |
| single prefix `to_tsquery('simple','sng:*')` | **Seq Scan** | 1026 ms |
| `title ‖ file_name ‖ artist ILIKE '%…%'` (3-col, the kiosk's current pattern) | Seq Scan + Sort | 396 ms |
| `title ILIKE 'song title 12%'` | Seq Scan | 8.4 ms |

Two traps found experimentally and designed around:

1. Adding `artist` (or using `'english'` instead of `'simple'`) to the tsvector **does not match the index expression**
   and silently degrades to a **506 ms** parallel seq scan. The guest search must use the index expression *exactly*,
   and must handle `artist` with a separate bounded query rather than folding it in.
2. A **single-token prefix** (`'sng:*'`) is estimated non-selective and seq-scans (1 s). Prefix matching is therefore
   only safe with **≥2 tokens**.

**Design consequence for `guest_search_media(q, karaoke, limit, offset)`:**

- query length `< 3` ⇒ return empty immediately (no database work);
- primary path: index-exact tsquery, last token prefix-qualified **only when ≥2 tokens**;
- supplementary bounded `artist` match (hard `LIMIT`), merged and de-duplicated;
- `LIMIT ≤ 25`, never unbounded `ORDER BY`, function-level `statement_timeout` ≤ 3 s;
- client debounces ~300 ms and searches on submit.

Worst case measured on the adopted path: **~23 ms**; typical **5–11 ms**. No index is added to any existing table
(forbidden by 0B.2 — and none is needed, which is the point of choosing this path).

---

## 10. Kiosk app specifics

**Entry point / routing.** `web/kiosk/src/main.tsx` → `<App/>` in `StrictMode`. There is **no router** — a single
component tree. Guest mode is therefore selected by a root-level conditional in `App.tsx` (the one permitted existing
file edit) that reads the URL and `React.lazy()`-loads `src/guest/GuestApp.tsx`. Kiosk users never fetch that chunk.

**Search UI.** `components/SearchInterface.tsx` (Dialog + on-screen `SearchKeyboard`, `grid-cols-4` paging, PAID /
FREEPLAY gating) and `components/VideoResultCard.tsx` (grid/list variants, `cleanDisplayText`). Guest mode reuses the
*look* via guest-owned components under `src/guest/**` rather than importing kiosk components, so no kiosk file changes.

**On-screen keyboard.** `components/SearchKeyboard.tsx` renders a `readOnly` `Input` plus QWERTY buttons from
`@shared/keyboard` (`KEYBOARD_ROWS`, `SPECIAL_KEYS`). The kiosk input is **`readOnly` by design** — touches can never
focus it. Guest mode is the opposite: a normal, editable `<input>` with `inputMode="search"`, native keyboard, no virtual
keyboard component at all. This difference is the core reason guest UI is separate code, not a flag.

**Idle / screensaver / inactivity timers.** **None exist** in `App.tsx` or any kiosk component. The kiosk is
always-on and modal-driven (`showSearchModal` starts `true`). There is no timer to disable in guest mode.

**Global listeners.** `App.tsx` owns WebSerial (`autoConnect`, `openCoinAcceptorPort`, `readCoinAcceptorData` mapping
`'a'`→$2/3 credits, `'b'`→$1/1 credit) and the realtime subscriptions (`subscribeToKioskSession`,
`subscribeToPlayerSettings`, `subscribeToQueue`, `subscribeToPlayerStatus`). Guest mode performs **none** of these:
no serial, no coin, no credit session, no realtime subscription to `player_settings`.

**CSS that would break phone use** (`web/kiosk/src/index.css`, 61 lines) — must be neutralized **guest-scoped only**,
never globally:

| Rule | Effect on a phone |
| --- | --- |
| `body { overflow: hidden }` | no scrolling a long result list |
| `user-select: none` | cannot select text |
| `touch-action: manipulation` | limited gesture handling |
| `min-height: 100vh` | wrong height with mobile browser chrome |

Guest styling re-enables scroll/selection inside a `.guest-mode` root; `index.css` itself is untouched (protected).

**Fixed/hardcoded layout:** `PLAYER_ID = '00000000-0000-0000-0000-000000000001'` is a constant in `App.tsx`; guest mode
takes the player id from the QR URL (`p=`) instead. The confirmation dialog is fixed at `w-[520px]` — wider than a
phone viewport, so guest components use fluid widths. No fullscreen or orientation lock exists in code.

**Theme/branding:** Tailwind only; `tailwind.config.js` has an empty `theme.extend` (default palette), `index.css`
holds just base resets plus the marquee keyframes. Guest mode introduces **no token or theme changes** — it reuses the
existing utility classes so branding stays identical, which is the "same look" requirement.

**Credits/freeplay/coin wiring:** all client-side in `App.tsx` (`performSearch` merging `search` + `search_r2`,
`handleConfirmAdd` choosing `request_r2` vs `request`, credit display, "Insert Coin" dev button, marquee). Guest mode
does not call `kiosk-handler` at all and never renders any of it.

**`index.html` viewport** is `width=device-width, initial-scale=1.0` without `viewport-fit=cover`. `index.html` is
protected, so safe-area handling is done inside guest CSS (`env(safe-area-inset-*)`) rather than editing the entry HTML.

---

## 11. Tests, snapshots, baseline (Gate A)

**Baseline builds — PASS on the untouched tree (`feature/guest-kiosk-mode` branched from `main` @ `3a5b06b`):**

```
npm run build            # admin, player, kiosk
admin   ✓ built
player  ✓ 141 modules transformed, ✓ built in 3.64s
kiosk   ✓ 1509 modules transformed, ✓ built in 4.44s
exit code 0
```

(Only benign, pre-existing Vite warnings: stale `baseline-browser-mapping` / `caniuse-lite` data. No TypeScript
errors, no missing modules.)

**Snapshot convention:** there is **none**. `tests/snapshots/` does not exist and no spec calls
`toHaveScreenshot()`. Baseline visuals are therefore captured explicitly for this feature into
`docs/guest-requests/baseline/` (default kiosk at kiosk and phone resolutions) so the "fix nothing visually" claim is
checkable, and guest-mode renders are captured alongside them for comparison.

**Playwright layout:** `playwright.config.ts` — projects `setup/auth/admin/kiosk/player`, kiosk `baseURL`
`http://localhost:5175`, `fullyParallel:false`, `workers:1`, `headless:false`, `retries:1`, `webServer` entries for
admin(5173)/player(5174)/kiosk(5175) with `reuseExistingServer`. `tests/kiosk/kiosk.spec.ts` has **7 tests** with
helpers `openKioskSearch`, `pressKioskKey`, `typeOnKioskKeyboard`, `closeKioskSearch`, `topUpCreditsIfPossible`.
Guest coverage is additive in `playwright.guest.config.ts` (iPhone 14 + Pixel 7 projects) so the existing kiosk suite
is untouched.

**Local environment notes:**
- No root `.env` is committed (gitignored); `setup.sh` / `setup_and_user_guide.md` show the pattern. Local runs need
  `VITE_SUPABASE_URL` + `VITE_SUPABASE_ANON_KEY` from `supabase status`; only the local stack is used.
- Local `r2_files` is empty (no R2 sync locally), so guest search tests seed their own rows; `media_items` holds only
  YouTube rows.
- `supabase start` restored from backup and logged a benign collation-version warning (`153.121` vs `153.120`).
  Gate B re-runs against a clean `supabase db reset`.
- `psql`, `deno`, `node`, `npm`, `docker` are available; macOS has **no `timeout(1)`** (use `psql statement_timeout`
  / tool-level timeouts instead).
- **Production hazard:** `scripts/clone-player-data.mjs` defaults `SUPABASE_URL` to the production project. It must
  never be run as part of this work, and no new script may default to a remote URL.

---

## 12. Constraints derived from recon (binding for implementation)

1. Guest search reads **`r2_files`**, index-exact tsquery; never `ILIKE` across three columns; never a new index.
2. `queue_add` is called exactly as kiosk-handler calls it, and its **returned queue id is persisted** in
   `guest_requests.queue_item_id`.
3. "Active" = `queue_item_id` exists in `queue` with `played_at IS NULL`. No triggers, no `queue` writes beyond
   `queue_add`, no changes to `queue_next`/`confirm_queue_playback`/`mark_queue_playback_failed`.
4. `venue_token` lives only in `guest_settings` (RLS on, no policies). It is never returned to a client and never
   logged; it is stripped from the URL via `history.replaceState` after exchange.
5. Player-online gate: `players.status='online' AND last_heartbeat > NOW() - INTERVAL '30 seconds'`.
6. No CI/auto-apply exists in-repo; migration goes in `supabase/migrations/`, with the operator confirming the two
   external integrations in §8 before merge, and `docs/guest-requests/pending-migration/` as the fallback.
7. Nothing in `supabase/functions/**`, `supabase/migrations/**` (existing files), `web/admin/**`, `web/player/**`,
   `web/shared/**`, `render.yaml`, `.github/**`, `deno.lock` or existing `web/kiosk/**` files is modified, beyond the
   single permitted root-level `App.tsx` conditional.
