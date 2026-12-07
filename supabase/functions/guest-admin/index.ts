// Guest Admin Edge Function
//
// Admin-only control surface for guest kiosk mode.
//
// guest_settings is deliberately service_role-only: RLS is enabled with no
// policies and every table privilege is revoked from anon/authenticated,
// because the row holds the venue token that gates public guest access. The
// admin browser app therefore cannot read or write the table directly, so this
// function is the single narrow privileged path to it.
//
// It exposes only what the admin UI needs — the enable flag plus the
// non-secret tuning fields — and never returns venue_token or
// previous_venue_token, which are reduced to a boolean.
//
// Auth: a signed-in Supabase user who owns the player. Nothing touches the
// table until both are established.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { getAuthenticatedUserId, userOwnsPlayer } from '../_shared/authorization.ts';
import { corsHeaders } from '../_shared/cors.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Safe to hand to the admin UI. venue_token is deliberately absent here and is
// selected separately so it can be reduced to a boolean.
//
// Kept as a single string literal rather than a joined array: postgrest-js
// resolves `.select()` at the type level, and only a literal type parses.
const READABLE_COLUMNS =
  'player_id, guest_requests_enabled, session_minutes, rate_limit_count, rate_limit_window_seconds, max_active_requests_per_device, request_lane, flood_limit_per_hour, venue_token_rotated_at, updated_at';

type GuestSettingsRow = Record<string, unknown>;

interface SearchSources {
  karaoke_enabled: boolean;
  youtube_enabled: boolean;
}

/**
 * Source availability for guest search, from guest_search_settings.
 *
 * No row means the defaults apply (both sources available). That is the
 * opposite of guest_settings, where no row disables guest mode — so this
 * function reports defaults rather than treating absence as "off".
 *
 * A read failure is surfaced rather than silently defaulted, because it means
 * the admin is looking at switches that will not do anything.
 */
async function readSearchSources(
  supabase: any,
  playerId: string,
): Promise<{ sources: SearchSources | null; error: string | null }> {
  const { data, error } = await supabase
    .from('guest_search_settings')
    .select('karaoke_enabled, youtube_enabled')
    .eq('player_id', playerId)
    .maybeSingle();
  if (error) return { sources: null, error: error.message };
  if (!data) return { sources: { karaoke_enabled: true, youtube_enabled: true }, error: null };

  const row = data as { karaoke_enabled?: boolean | null; youtube_enabled?: boolean | null };
  return {
    sources: {
      karaoke_enabled: row.karaoke_enabled !== false,
      youtube_enabled: row.youtube_enabled !== false,
    },
    error: null,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/**
 * Drop the venue token, keeping only whether one exists. The admin needs that
 * boolean because enabling guest mode with no token configured leaves the venue
 * QR dead with no visible cause.
 */
function present(row: GuestSettingsRow | null): {
  settings: GuestSettingsRow | null;
  has_venue_token: boolean;
} {
  if (!row) return { settings: null, has_venue_token: false };
  const { venue_token: venueToken, ...settings } = row;
  return { settings, has_venue_token: typeof venueToken === 'string' && venueToken.length > 0 };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  let body: GuestSettingsRow;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const action = typeof body.action === 'string' ? body.action : '';
  const playerId = typeof body.player_id === 'string' ? body.player_id.trim() : '';
  if (!UUID_RE.test(playerId)) return json({ error: 'A valid player_id is required' }, 400);

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  // Identity and ownership first: nothing reaches guest_settings until we know
  // who is asking and that the player belongs to them.
  const userId = await getAuthenticatedUserId(req);
  if (!userId) return json({ error: 'Authentication required' }, 401);
  if (!(await userOwnsPlayer(supabase, userId, playerId))) {
    return json({ error: 'Not authorized for this player' }, 403);
  }

  if (action === 'get_settings') {
    const { data, error } = await supabase
      .from('guest_settings')
      .select(`${READABLE_COLUMNS}, venue_token`)
      .eq('player_id', playerId)
      .maybeSingle();
    if (error) return json({ error: error.message }, 500);

    const { sources, error: sourcesError } = await readSearchSources(supabase, playerId);
    return json({ ...present(data), search_sources: sources, search_sources_error: sourcesError });
  }

  if (action === 'set_enabled') {
    const enabled = body.enabled;
    if (typeof enabled !== 'boolean') return json({ error: 'enabled must be a boolean' }, 400);

    // Upsert so a fresh install gains a row on first enable. Only the named
    // columns are written, so an existing venue token survives untouched.
    const { data, error } = await supabase
      .from('guest_settings')
      .upsert(
        { player_id: playerId, guest_requests_enabled: enabled, updated_at: new Date().toISOString() },
        { onConflict: 'player_id' },
      )
      .select(`${READABLE_COLUMNS}, venue_token`)
      .single();
    if (error) return json({ error: error.message }, 500);

    const { sources } = await readSearchSources(supabase, playerId);
    return json({ ...present(data), search_sources: sources });
  }

  if (action === 'set_search_source') {
    const source = body.source;
    const enabled = body.enabled;
    if (source !== 'karaoke' && source !== 'youtube') {
      return json({ error: 'source must be "karaoke" or "youtube"' }, 400);
    }
    if (typeof enabled !== 'boolean') return json({ error: 'enabled must be a boolean' }, 400);

    // Upsert so a venue that has never touched these switches gains its row on
    // first use. Only the named column is written, so the other source keeps
    // its current value (and its default on first insert).
    const column = source === 'karaoke' ? 'karaoke_enabled' : 'youtube_enabled';
    const { error } = await supabase
      .from('guest_search_settings')
      .upsert(
        { player_id: playerId, [column]: enabled, updated_at: new Date().toISOString() },
        { onConflict: 'player_id' },
      );
    if (error) return json({ error: error.message }, 500);

    const { sources, error: sourcesError } = await readSearchSources(supabase, playerId);
    if (sourcesError) return json({ error: sourcesError }, 500);
    return json({ search_sources: sources });
  }

  return json({ error: `Unknown action: ${action || '(none)'}` }, 400);
});
