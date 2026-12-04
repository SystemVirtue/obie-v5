# Deployment and rollback

## Read this first

This repository's `supabase/.temp/project-ref` points at the **hosted production
project** (`syccqoextpxifmumvxqw`). Any command that takes an implied target will
hit it. Before deploying anything from this branch:

```bash
cat supabase/.temp/project-ref
```

If it prints a real project ref, you are one careless command away from
production. Do not run `supabase db push`, `supabase db reset`, `supabase db diff`,
`supabase migration up`, or `supabase functions deploy` until you have
deliberately linked the project you actually mean to change.

Everything below was validated against the **local** stack only.

## Deploying

1. **Apply the migration.** It is additive, so it can go in ahead of the code
   with no effect: the tables and functions exist but nothing calls them and
   `guest_settings` starts empty, which means *disabled*.

   ```bash
   supabase link --project-ref <staging-ref>
   supabase db push            # or: psql -f supabase/migrations/20260524000000_guest_requests.sql
   ```

2. **Set the session secret.** The function refuses to sign anything with a
   secret shorter than 32 characters (`MIN_SECRET_LENGTH`).

   ```bash
   supabase secrets set GUEST_SESSION_SECRET="$(openssl rand -base64 48)"
   ```

3. **Deploy the function.**

   ```bash
   supabase functions deploy guest-request
   ```

   If there is no `[functions.guest-request]` entry in `config.toml` the gateway
   will answer `404 Function not found`, which the kiosk surfaces as
   *"Song requests are not available at this venue"* — a deploy mistake looks
   like a closed venue, not a crash.

4. **Create the venue settings row and token**, then print the QR:

   ```bash
   node scripts/guest-qr.mjs --confirm-production rotate
   node scripts/guest-qr.mjs --confirm-production show
   ```

5. **Verify** with the guest route on a phone before printing anything:
   `https://<kiosk-host>/?mode=guest&v=<token>`.

6. **The kiosk itself needs no redeploy of its own semantics** — the new build
   only adds the `?mode=guest` branch. Rebuild and redeploy as usual
   (`npm run build:kiosk`).

## Rollback

Order matters: turn the feature off *first* so live guests stop hitting the
function while you still have a working deploy.

### Level 1 — kill switch (seconds, no deploy)

```sql
UPDATE public.guest_settings
SET guest_requests_enabled = false, updated_at = now()
WHERE player_id = '<player-id>';
```

Every guest action answers `404 feature_disabled`; the kiosk and admin never
notice. Songs already in the queue keep playing, which is usually what you want.

### Level 2 — unroute the QR (minutes, no deploy)

Point the printed QR at nothing (or stop printing it). Existing sessions expire
on their own within `session_minutes` (≤ 180).

### Level 3 — remove the function

```bash
supabase functions delete guest-request
```

Guest requests stop; the kiosk is unaffected because it never calls this
function.

### Level 4 — full teardown

```bash
psql -f supabase/rollbacks/20260524000000_guest_requests_down.sql
```

Drops the 6 functions, 4 tables, RLS policies and grants in dependency order.
This was verified byte-identically reversible: up → down → up leaves the schema
exactly as the up migration creates it.

Note this drops `guest_requests` history. If you want to keep a record of what
guests requested, copy it out first — the rows are also visible in `queue`
(after teardown they simply have `requested_by = 'guest'` and no guest-side
detail).

## Running the guest function locally

The pinned Supabase CLI (v1.226.4) cannot serve functions on a database with
`db.major_version: 17`, and it also refuses the repo's `config.toml` in other
commands. Two workarounds, both local-only:

**A. Let the stack serve it.** `supabase start` started *after* the
`[functions.guest-request]` entry was added mounts the function at
`http://127.0.0.1:54321/functions/v1/guest-request` and everything works with no
extra flags:

```bash
npm run test:guest-api
npm run test:guest-ui
```

**B. Run it standalone.** If the stack was started before the entry existed, the
gateway keeps answering `404 Function not found`. Run the function directly:

```bash
cd supabase/functions
GUEST_SESSION_SECRET='local-dev-secret-at-least-32-characters' \
  deno run --allow-all --env ../../.env guest-request/index.ts
```

It listens on port **8000** and answers any path, so point the suites at it:

```bash
GUEST_FN_URL=http://127.0.0.1:8000/functions/v1/guest-request npm run test:guest-api
GUEST_FN_URL=http://127.0.0.1:8000/functions/v1/guest-request npm run test:guest-ui
```

The UI suite forwards the app's function calls to `GUEST_FN_URL` with
`page.route`, so the kiosk app itself is never modified for testing and `.env`
never has to be repointed.

## Database backup notes

`pg_dump` 14.18 cannot dump the 17.6 server in the local container. Use the
container's own client:

```bash
docker exec supabase_db_obie-v5 pg_dump -U postgres -d postgres > backup.sql
```
