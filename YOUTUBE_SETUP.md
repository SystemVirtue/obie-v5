# YouTube API Setup

To enable YouTube playlist import and search, you need a YouTube Data API v3 key.

## Get Your API Key

1. **Go to Google Cloud Console**
   - Visit: https://console.cloud.google.com/apis/credentials

2. **Create/Select a Project**
   - Click "Create Project" (or select existing)
   - Name it "Obie Jukebox" or similar

3. **Enable YouTube Data API v3**
   - Go to: https://console.cloud.google.com/apis/library/youtube.googleapis.com
   - Click "Enable"

4. **Create API Key**
   - Go back to: https://console.cloud.google.com/apis/credentials
   - Click "Create Credentials" → "API Key"
   - Copy the generated key

5. **Secure Your Key (Recommended)**
   - Click "Edit API Key"
   - Under "Application restrictions": Choose "HTTP referrers" or "IP addresses"
   - Under "API restrictions": Select "Restrict key" → Check "YouTube Data API v3"
   - Save

## Configure Local Development

### Option A: Environment Variable (Quick Test)

```bash
export YOUTUBE_API_KEY=your-api-key-here
supabase stop
supabase start
```

### Option B: Supabase Edge Function Secrets (Recommended for CLI v2+)

Create a `.env` file **inside the `supabase/functions/` directory**:

```bash
# supabase/functions/.env
YOUTUBE_API_KEY_1=your-first-api-key
YOUTUBE_API_KEY_2=your-second-api-key
# ... up to YOUTUBE_API_KEY_11
```

Optional — the [keyless search fallback](#keyless-search-fallback) also reads
these from the same file:

```bash
# Pick from https://api.invidious.io/instances.json — see "Choosing an instance".
KEYLESS_INVIDIOUS_INSTANCES=https://yt.chocolatemoo53.com
KEYLESS_PIPED_INSTANCES=https://piped.example.org
KEYLESS_YOUTUBE_PROVIDER=invidious
KEYLESS_YOUTUBE_SECONDARY_PROVIDER=piped
KEYLESS_YOUTUBE_TIMEOUT=8000
KEYLESS_YOUTUBE_ENABLED=true
```

> **Important:** Supabase CLI v2 loads `supabase/functions/.env` into the Edge
> Runtime automatically when you run `supabase start`. A `.env` in the project
> root is *not* injected into Edge Functions. You must use the global CLI
> (`/usr/local/bin/supabase`, v2.x) — the v1 CLI bundled in `node_modules`
> does not support this path.

Then restart the stack so the secrets are picked up:

```bash
supabase stop
supabase start
```

Verify the variables reached the runtime container:

```bash
docker inspect supabase_edge_runtime_<project> \
  --format '{{range .Config.Env}}{{println .}}{{end}}' | grep YOUTUBE
```

## Test It

```bash
# Populate default playlist
./populate-playlist.sh
```

## Production Deployment

For Supabase Cloud, set secrets via CLI:

```bash
# Set YouTube API key
supabase secrets set YOUTUBE_API_KEY=your-api-key-here

# Verify
supabase secrets list
```

## Keyless Search Fallback

When every configured YouTube Data API v3 key is **quota-exhausted**, search
would normally fail outright. The keyless fallback lets a venue keep serving
search results from an alternative, key-free source instead.

It is entirely optional and **off by default**.

### Turning it on

1. Configure at least one instance URL as an Edge Function secret (see the
   variables below). Without a usable instance the feature stays inert.
2. In the Admin app go to **Settings → Kiosk → Keyless YouTube Searching** and
   set it to **On** ("Enable alternative YouTube search when YouTube Data API
   keys are exhausted.").

The setting is stored per venue in `player_settings.keyless_search_enabled` and
is read server-side on each search, so a change takes effect on the kiosk's next
search with no redeploy. Only an administrator can change it; the setting,
instance URLs and API keys are never sent to a client.

### How it behaves

- **Setting Off** — nothing changes. YouTube Data API v3, its key rotation and
  its error handling behave exactly as before, and no keyless request is made.
- **Setting On** — YouTube Data API v3 is still tried first, on every search. A
  keyless provider is only used once every configured key is **confirmed**
  quota-exhausted (`quotaExceeded`, `dailyLimitExceeded`, `rateLimitExceeded`,
  or HTTP 429). It is a fallback, not a replacement: the moment a key works
  again, the next search uses YouTube again.
- Other failures — an invalid key, a disabled API, a permission error, a network
  blip, a temporary server error — are **not** treated as quota exhaustion and
  do not trigger the fallback, because switching provider would only hide the
  real problem.
- The kiosk shows a small "Alternative search active" note while the fallback is
  serving results. Playback is unchanged: results still open in the official
  YouTube player.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `KEYLESS_INVIDIOUS_INSTANCES` | *(empty)* | Comma- or space-separated Invidious base URLs. |
| `KEYLESS_PIPED_INSTANCES` | *(empty)* | Comma- or space-separated Piped base URLs. |
| `KEYLESS_YOUTUBE_PROVIDER` | first with instances | Keyless provider tried first (`invidious` or `piped`). |
| `KEYLESS_YOUTUBE_SECONDARY_PROVIDER` | *(none)* | Provider tried when the primary cannot be reached. |
| `KEYLESS_YOUTUBE_TIMEOUT` | `8000` | Per-request timeout in ms (clamped to 500–30000). |
| `KEYLESS_YOUTUBE_ENABLED` | `true` | Deployment kill switch; `false` disables keyless search regardless of the admin setting. |

Instance URLs are validated before use: HTTPS only, no credentials, no
query/fragment, and private, loopback, link-local and cloud-metadata addresses
are refused. Requests are server-side with a bounded timeout and are never
followed across a redirect. Several instances may be listed per provider; the
first healthy one is preferred and failover moves to the next.

#### Choosing an instance

Use the instance list published in the Invidious documentation,
<https://docs.invidious.io/instances/>, which is backed by the JSON endpoint
<https://api.invidious.io/instances.json>. Stick to that list — the docs warn
that any public instance not on it is considered untrustworthy. Most public
instances **disable the public JSON API**; the list flags this, so filter for
entries with `"api": true` and an `https` `uri` before configuring one:

```bash
curl -sS 'https://api.invidious.io/instances.json?sort_by=type,users' \
  | python3 -c 'import json,sys; [print(n, i["uri"]) for n,i in json.load(sys.stdin) \
      if i.get("api") and str(i.get("uri","")).startswith("https")]'
```

As of the last check only `https://yt.chocolatemoo53.com` advertised a working
API; the other public instances returned `401 credentials_required` or
`403 Forbidden` on `/api/v1/search`. The Tor, I2P and Yggdrasil instances in
the same list are not usable here — they are not reachable over HTTPS, and
non-HTTPS base URLs are rejected by the configuration loader.

Two traps are worth knowing when you test a candidate by hand:

- **Verify with a real search, not just `/api/v1/stats`.** Several instances
  answer the stats endpoint but reject `/api/v1/search`, so a passing health
  probe does not prove searches will work. The admin `keyless_search_fallback`
  check probes the same liveness endpoints and is subject to the same caveat.
- **`curl`'s default User-Agent is widely blocked.** Testing with
  `curl … "https://<instance>/api/v1/search?q=test&type=video"` returns `403`
  even on instances that work. The Edge Runtime's own `Deno/*` User-Agent is
  accepted, so test with `-A ''` or a descriptive agent before concluding an
  instance is broken.

### Admin visibility

Admins do not have to guess whether the fallback is working. **Admin → System
Health** includes a `keyless_search_fallback` check reporting:

- whether the admin setting and `KEYLESS_YOUTUBE_ENABLED` allow the fallback,
- which keyless providers are configured (names only),
- whether any YouTube Data API v3 key slot is currently valid,
- whether the primary keyless provider is responding,
- the last provider failure, if any.

Instance URLs and API keys are never included in this output. The provider probe
only runs when an administrator has actually turned the setting on, and is
cached for 60 seconds so re-opening the page does not generate a steady stream
of outbound requests.

### ⚠️ Availability and policy risks

Invidious and Piped are **unofficial, community-run third-party services**.
They are **not officially supported YouTube API alternatives** and are not
endorsed by YouTube/Google.

- Public instances appear, move and disappear without notice, and may be
  rate-limited, overloaded or down at any moment. Treat any single instance as
  temporary.
- Their availability, response schema and terms are outside this project's
  control and may change or break without warning.
- You are responsible for complying with the applicable YouTube terms, the
  instance operator's terms, and copyright law.

This project does **not** scrape YouTube directly, does not bypass CAPTCHAs,
access controls or bot protection, and does not download videos or extract
audio/video streams. Only the documented, unauthenticated search endpoints of
the providers are used, and playback always goes through the official YouTube
player.

## Rate Limits

- **Free Tier**: 10,000 queries/day
- **Playlist fetch**: ~2-3 queries (videos batch fetched)
- **Search**: 100 queries/search request
- **Single video**: 1 query

**Tip**: The system caches media_items by `source_id`, so repeated requests don't consume API quota.

## Troubleshooting

### "YouTube API key not configured"
- Make sure `YOUTUBE_API_KEY` is set in environment
- Restart Supabase after setting: `supabase stop && supabase start`

### "Quota exceeded"
- You've hit the 10,000 queries/day limit
- Wait until next day (resets at midnight Pacific Time)
- Consider upgrading to paid tier or request quota increase
- Or enable **[Keyless Searching](#keyless-search-fallback)** (Settings → Kiosk)
  so search keeps working from an alternative provider while the quota is out

### "API not enabled"
- Go to: https://console.cloud.google.com/apis/library/youtube.googleapis.com
- Click "Enable"
- Wait a few minutes for propagation

### "Invalid API key"
- Check the key is copied correctly (no spaces)
- Verify API restrictions allow YouTube Data API v3
- Make sure key hasn't been deleted in Google Cloud Console
