# Changelog

All notable changes to Obie Jukebox will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

#### Guest song requests (opt-in)

- ✨ `?mode=guest` route: a venue QR code grants a time-limited session (≤ 180
  min) so a guest can search the Cloudflare R2 library from their own phone and
  add a song to the queue, with no credits and no freeplay
- ✨ Enforced, adjustable per-device request cap
  (`max_active_requests_per_device`, default and fallback `1`), read live on
  each status poll so an operator's change applies without a re-scan
- ✨ Migration `20260524000000_guest_requests.sql`: `guest_settings`,
  `guest_sessions`, `guest_requests`, `guest_media_flags` plus 6 `guest_*`
  functions, all additive
- ✨ `guest-request` edge function (`session` / `search` / `request` / `status`)
  with HMAC-signed session tokens
- ✨ `scripts/guest-qr.mjs` to mint and rotate the venue token and adjust limits
- ✨ `scripts/check-additive-migration.mjs` to fail CI if the migration ever
  touches pre-existing schema
- ✨ Playwright suites for the guest HTTP contract and phone-sized UI flows
- ✨ Admin control **Settings → Kiosk → Guest QR Mode → "Allow QR-Code Scan /
  Requests"**, which turns guest requesting on and off live, with no redeploy
  and no re-scan for guests already connected. Backed by a new admin-gated
  `guest-admin` edge function, because `guest_settings` is `service_role`-only
  and the admin app cannot reach the table directly
- ✨ **Guest search now covers the venue catalogue *and* YouTube.** Results are
  ordered venue-first (Cloudflare/R2), then YouTube, and a YouTube hit that
  duplicates a track the venue already owns is dropped — so the same song never
  appears twice. Matching is by YouTube id when the library row carries one,
  otherwise by a normalised title signature plus a compatible-artist check
  (`supabase/functions/_shared/search-merge.ts`)
- ✨ Two server-enforced source switches, **Settings → Kiosk → Guest QR Mode →
  "Show Karaoke / Lyrics Media"** and **"Show YouTube Results"**, backed by the
  new `guest_search_settings` table and a `set_search_source` action on
  `guest-admin`. Guests may only *narrow* what the venue allows: the guest page
  renders its source chips from the server-reported `sources`, and
  `guest-request` re-clamps every search against the venue flags and re-reports
  them, so an operator change lands on a guest's next keystroke with no re-scan
- ✨ Migration `20261208000000_guest_search_sources.sql`: `guest_search_settings`
  plus `guest_search_library(...)`, additive and `guest_*`-prefixed. The new
  function exists rather than editing `guest_search_media` because the migration
  guard makes function bodies write-once; `guest_search_media` is left in place
  and documented as superseded
- ✨ `supabase/functions/_shared/search-merge.ts` with 13 Deno unit tests

### Changed

- 🔧 The venue QR code now encodes
  `https://djamms-kiosk.onrender.com/?mode=guest&v=outsideobie`
- 🔧 **Karaoke filtering in guest search is now inclusive.** The old
  `guest_search_media(p_karaoke)` flag was exclusive (`p_karaoke = true` meant
  *karaoke only*). `guest_search_library(p_include_karaoke)` means *karaoke
  alongside everything else*, which is what the guest "Karaoke" switch was
  always understood to do: **on** = include karaoke, **off** = hide karaoke and
  show everything else
- 🔧 `guest-request` now searches `guest_search_library` and merges an optional
  `youtube-scraper` call, and its `search` response carries a `sources` object
  so the client can mirror the venue's switches. A `guest_search_settings` read
  failure (including the table not existing because the function was deployed
  ahead of the migration) degrades to venue-catalogue-only — the pre-YouTube
  behaviour — rather than erroring

This is additive: with `?mode=guest` absent the kiosk, admin and player behave
exactly as before. See `docs/guest-requests/`.

### Security

- 🔒 Guest RPCs were reachable by `anon` and `authenticated`. Supabase grants
  `EXECUTE` by default on every new function in `public`, so the migration's
  `REVOKE ... FROM PUBLIC` did **not** remove those grants — leaving
  `guest_request_song`, `guest_search_media`, `guest_active_request`,
  `guest_is_karaoke` and `guest_purge_old_rows` callable with the anon key. The
  six `REVOKE` statements now name `anon, authenticated` explicitly, matching
  the table grants; `guest_queue_snapshot` stays the only anon-callable
  function. Covered by 5 new assertions in the RPC harness, and corrected in
  place on the hosted project.

## [2.0.0] - 2025-11-06

### 🎉 Major Rewrite - Server-First Architecture

Complete rewrite using Supabase as single source of truth. All business logic moved to server-side Edge Functions and SQL RPCs.

### Added

#### Core Architecture
- ✨ Server-first architecture with Supabase
- ✨ Complete SQL schema with 9 tables
- ✨ 9 SQL RPCs for atomic operations
- ✨ 4 Edge Functions (Deno) for business logic
- ✨ Real-time sync via Supabase Realtime
- ✨ Row Level Security (RLS) policies
- ✨ PostgreSQL advisory locks to prevent race conditions

#### Database Tables
- `players` - Player instance management
- `playlists` - Playlist library
- `playlist_items` - Normalized playlist items
- `media_items` - Deduplicated media metadata cache
- `queue` - Unified queue (normal + priority)
- `player_status` - Live playback state
- `player_settings` - Player configuration
- `kiosk_sessions` - Session tracking with credits
- `system_logs` - Event logging with severity levels

#### Edge Functions
- `queue-manager` - Queue CRUD operations
- `player-control` - Status updates and heartbeat
- `kiosk-handler` - Search, credits, song requests
- `playlist-manager` - Playlist CRUD and media scraping

#### Frontend Apps
- 🎨 Admin Console with drag-drop queue reordering
- 🎥 Player Window with YouTube iframe integration
- 🔍 Kiosk Interface with touch-optimized search
- 📱 Responsive design with Tailwind CSS
- 🎨 Dark theme across all apps

#### Features
- ⚡ Real-time updates across all clients (<100ms)
- 🎯 Priority queue for paid kiosk requests
- 💰 Credit system with coin acceptor support
- ⏯️ Player controls (play/pause/skip/clear)
- 📊 System logs viewer with severity filtering
- 🔄 Drag-drop queue reordering
- 📝 Playlist management (create/edit/delete)
- ⚙️ Settings editor for all player options
- 💓 3-second heartbeat to keep player online
- 🔒 Row Level Security for access control

#### Developer Experience
- 📚 Comprehensive documentation (README, DEVELOPMENT, DEPLOYMENT)
- 🚀 Quick setup script (setup.sh)
- 🔧 Monorepo structure with workspaces
- 📦 TypeScript end-to-end
- 🧪 Local development with Supabase CLI
- 🔍 Edge Function logs in real-time

### Changed

- 🔄 State management: Client-side → Server-side
- 🔄 Sync mechanism: Polling → Real-time WebSockets
- 🔄 Queue logic: Client JS → Server RPCs
- 🔄 Authentication: Custom → Supabase Auth
- 🔄 Database: Custom → Supabase Postgres

### Removed

- ❌ Client-side queue logic
- ❌ localStorage state persistence
- ❌ Polling mechanisms
- ❌ Race condition potential
- ❌ Client-side business logic

### Performance

- 📈 Free tier usage: <5% of limits
- 📈 Invocations: 25K/month (vs 500K limit)
- 📈 CPU time: 21 min/month (vs 50 hrs limit)
- 📈 Real-time sync: <100ms latency
- 📈 20x headroom on free tier

### Security

- 🔒 Row Level Security (RLS) on all tables
- 🔒 Admin-only access to sensitive operations
- 🔒 Kiosk isolation from queue/logs
- 🔒 Auth token validation on all Edge Functions
- 🔒 CORS headers properly configured

### Documentation

- 📖 README.md - Complete project documentation
- 📖 DEVELOPMENT.md - Developer guide with patterns
- 📖 DEPLOYMENT.md - Production deployment guide
- 📖 PROJECT_SUMMARY.md - Architecture overview
- 📖 CHANGELOG.md - Version history (this file)

---

## [1.x.x] - Legacy

Previous versions used client-side state management with localStorage and polling. Not recommended for production use.

### Known Issues (v1.x)
- ❌ Race conditions in queue operations
- ❌ State drift between clients
- ❌ High polling overhead
- ❌ Not free-tier safe
- ❌ Complex client-side logic

---

## Upgrade Guide: v1 → v2

**⚠️ Breaking Changes**: v2 is a complete rewrite. Migration requires:

1. **Database**: Export v1 data, import to new schema
2. **Authentication**: Migrate users to Supabase Auth
3. **Frontend**: Complete rebuild with new components
4. **Backend**: Replace custom server with Supabase

**Recommendation**: Fresh install recommended for v2.

---

## Future Releases

### [2.1.0] - Planned
- YouTube search integration (yt-dlp)
- WebSerial API for coin acceptor
- Advanced search filters
- Media metadata caching improvements

### [2.2.0] - Planned
- Voting system for queue
- DJ mode with crossfade
- Analytics dashboard
- User profiles

### [3.0.0] - Vision
- Multi-room support
- Mobile apps (React Native)
- Advanced playlist features
- AI-powered recommendations

---

## Contributing

We follow [Semantic Versioning](https://semver.org/):
- **MAJOR**: Breaking changes
- **MINOR**: New features (backwards compatible)
- **PATCH**: Bug fixes (backwards compatible)

---

**[2.0.0]**: https://github.com/yourusername/obie-v5/releases/tag/v2.0.0
