# Deployment and rollback

## Read this first

This repository's `supabase/.temp/project-ref` points at the **hosted production
project** (`syccqoextpxifmumvxqw`). Any command that takes an implied target will
hit it. Before deploying anything from this branch:

```bash
cat supabase/.temp/project-ref
```

If it prints a real project ref, you are one careless command away from
production. Never run an implied-target command — `supabase db push`,
`supabase db reset`, `supabase db diff`, `supabase migration up` or a bare
`supabase functions deploy` — without passing the project you actually mean to
change explicitly.

Everything below was validated against the **local** stack only. The production
steps have not been executed.

## Deploying

Order matters: the function calls the RPCs, so the SQL has to land first. The
feature stays **off** until step 5 creates the settings row, so steps 1–4 are
inert on their own.

### 1. Apply the migration via the Dashboard SQL Editor

`db push` is **not** usable against this project from every machine, for two
independent reasons:

- The pinned CLI (v1.226.4) cannot parse this repo's `config.toml`
  (`Unknown config field: [db.migrations] … Invalid db.major_version: 17`).
  `migration list --linked` still works because it goes through the Management
  API and never opens a config-driven database connection.
- Even with a minimal `config.toml`, `db push` needs a direct Postgres
  connection. `db.<ref>.supabase.co` publishes **only an AAAA record**, and port
  5432 is unreachable from IPv4-only networks. The session pooler avoids this;
  the direct host does not.

So paste the migration into **Dashboard → SQL Editor** and run it. It is
paste-safe and idempotent:

- **zero** top-level `BEGIN`/`COMMIT` — the `BEGIN`s are PL/pgSQL function
  bodies, each `CREATE FUNCTION` wrapped in a `DO $outer$ … IF
  to_regprocedure(…) IS NULL` guard, so a re-run skips what already exists;
- the only `ALTER`s target the four new tables;
- no `guest_settings` seed row is inserted, so the feature is disabled by
  default.

> Because of those `to_regprocedure` guards, re-applying **never updates an
> existing function**. To change a function body you must run the rollback
> first, then re-apply.

Then record it in the migration history so a later `migration list --linked`
does not report drift:

```sql
insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20260524000000', 'guest_requests',
        array['-- applied via SQL Editor; see docs/guest-requests/DEPLOYMENT_AND_ROLLBACK.md'])
on conflict (version) do nothing;
```

### 2. Set the session secret

The function refuses to sign anything with a secret shorter than 32 characters
(`MIN_SECRET_LENGTH`). A missing or short secret is a per-request `500
server_error` with a `console.error`, not a boot crash.

```bash
supabase secrets set GUEST_SESSION_SECRET="$(openssl rand -base64 48)"
supabase secrets set GUEST_APP_ORIGIN="https://djamms-kiosk.onrender.com"
```

`GUEST_APP_ORIGIN` is **comma-separated** if the kiosk answers on more than one
origin.

### 3. Deploy the function

```bash
supabase functions deploy guest-request \
  --no-verify-jwt \
  --project-ref syccqoextpxifmumvxqw
```

`--no-verify-jwt` is required: the function authenticates with its own HMAC
bearer token, not a Supabase JWT, so the gateway's JWT check would reject every
guest call. **Never** run the bare `npm run supabase:deploy` script — with no
function name it redeploys *everything*, including the untouched
`kiosk-handler`.

If there is no `[functions.guest-request]` entry in `config.toml` the gateway
answers `404 Function not found`, which the kiosk surfaces as *"Song requests
are not available at this venue"* — a deploy mistake looks like a closed venue,
not a crash.

Note the function imports `./token.ts` relatively, so a single-file paste into
the Dashboard breaks it. Deploy the directory.

### 4. Deploy the kiosk frontend

The build only adds the `?mode=guest` branch: `App` renders `<KioskApp />`
unchanged unless the query parameter is present. `/admin` and `/player` are
separate apps and are not touched. Rebuild and deploy as usual:

```bash
npm run build:kiosk
```

### 5. Create the venue settings row and token, then print the QR

```bash
node scripts/guest-qr.mjs --confirm-production enable --max-active 1
node scripts/guest-qr.mjs --confirm-production rotate
node scripts/guest-qr.mjs --confirm-production show
```

`--max-active` is the per-device cap (validated `>= 1`); leave it at 1 for the
default single-request behaviour. Raising it later takes effect on each guest's
next status poll, with no re-scan and no redeploy.

### 6. Verify before printing anything

Open `https://djamms-kiosk.onrender.com/?mode=guest&v=<token>` on a real phone and request
one song. Then confirm the physical kiosk at `/` is unchanged.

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
  deno run --allow-all --env-file=../../.env guest-request/index.ts
```

The flag is `--env-file=<path>`, not `--env <path>`: `--env` takes no path, so a
path after it is read as the *module to run* and Deno fails with
`Expected ';', '}' or <eof> at file:///…/.env`. From the repository root the
equivalent is `--env-file=.env supabase/functions/guest-request/index.ts`.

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
