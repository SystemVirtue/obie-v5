// Keyless-search setting resolution, shared by every search origin.
//
// The setting lives on `player_settings.keyless_search_enabled` — one row per
// player/venue — and is written by Admin → Settings → Kiosk. Every entry point
// that can start a YouTube search must resolve it the same way, because an
// origin that resolves it differently silently loses the fallback. That is
// exactly what happened when the admin search forgot to send a player id and
// therefore read `false` while the kiosk read the venue's real value.
//
// Resolution is deliberately fail-closed: a missing client, a missing column
// (function deployed ahead of its migration) or any read error returns `false`,
// which is precisely the pre-feature behaviour.

export const KEYLESS_SETTING_COLUMN = 'keyless_search_enabled';

/**
 * Whether this venue allows the keyless search fallback.
 *
 * `playerId` is optional so a caller without venue context still honours the
 * toggle. Without it the venue-wide row is used, but only when exactly one
 * exists — with several players the setting is genuinely ambiguous, and
 * guessing could let one venue's configuration decide another's search.
 */
export async function resolveKeylessAllowed(
  supabase: any,
  playerId?: string | null
): Promise<boolean> {
  if (!supabase) return false;

  try {
    if (typeof playerId === 'string' && playerId) {
      const { data, error } = await supabase
        .from('player_settings')
        .select(KEYLESS_SETTING_COLUMN)
        .eq('player_id', playerId)
        .maybeSingle();

      if (error) {
        console.error('[keyless-setting] read failed:', error.code ?? 'unknown');
        return false;
      }
      return (data as Record<string, unknown> | null)?.[KEYLESS_SETTING_COLUMN] === true;
    }

    // No venue context. Ask for two rows so a multi-venue deployment is
    // detectable and correctly treated as ambiguous rather than guessed at.
    const { data, error } = await supabase
      .from('player_settings')
      .select(KEYLESS_SETTING_COLUMN)
      .limit(2);

    if (error) {
      console.error('[keyless-setting] venue-wide read failed:', error.code ?? 'unknown');
      return false;
    }

    const rows = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
    if (rows.length !== 1) return false;
    return rows[0]?.[KEYLESS_SETTING_COLUMN] === true;
  } catch (error) {
    console.error('[keyless-setting] unexpected resolution failure:', error);
    return false;
  }
}

/**
 * The setting that applies to one search request.
 *
 * An explicit boolean from a caller that has *already* resolved the venue
 * setting wins, so the common path (kiosk, guest) pays no second lookup. Any
 * other value — missing field, a string, null — falls through to the venue
 * lookup. Funnelling every origin through this one function is what makes the
 * fallback behave identically no matter which client started the search; a
 * caller that resolves it differently silently loses the fallback.
 *
 * `supabase` may be a client or a function returning one. The lazy form lets a
 * caller hand over its client factory without constructing a client on the path
 * that never needs it.
 */
export function resolveKeylessAllowedForRequest(
  explicit: unknown,
  supabase: any | (() => any),
  playerId?: string | null
): Promise<boolean> {
  if (typeof explicit === 'boolean') return Promise.resolve(explicit);
  const client = typeof supabase === 'function' ? supabase() : supabase;
  return resolveKeylessAllowed(client, playerId);
}
