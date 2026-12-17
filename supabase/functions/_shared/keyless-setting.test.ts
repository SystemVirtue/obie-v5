// Regression tests for the shared keyless-setting resolver.
//
// The bug these lock down: the admin search called the scraper without a
// player id, so the setting resolved to `false` while the kiosk resolved the
// venue's real value — the same toggle behaved differently by origin. Every
// origin now funnels through this resolver, so its contract is worth pinning.

import { assertEquals } from 'jsr:@std/assert@1';
import {
  KEYLESS_SETTING_COLUMN,
  resolveKeylessAllowed,
  resolveKeylessAllowedForRequest,
} from './keyless-setting.ts';

/**
 * Minimal stand-in for the two read shapes the resolver uses: a single-row
 * `maybeSingle()` lookup by player id, and a `limit(2)` venue-wide probe.
 * The chain itself is thenable because the venue-wide read is awaited directly.
 */
function fakeClient(options: {
  row?: Record<string, unknown> | null;
  rows?: Record<string, unknown>[];
  error?: unknown;
  throwOnFrom?: boolean;
}) {
  const observed = {
    columns: null as string | null,
    eq: null as [string, string] | null,
    limit: null as number | null,
  };

  const client = {
    from(_table: string) {
      if (options.throwOnFrom) throw new Error('client exploded');

      const settled = Promise.resolve(
        options.error ? { data: null, error: options.error } : { data: options.rows ?? [], error: null }
      );

      const query = {
        select(columns: string) {
          observed.columns = columns;
          return query;
        },
        eq(column: string, value: string) {
          observed.eq = [column, value];
          return query;
        },
        limit(count: number) {
          observed.limit = count;
          return query;
        },
        async maybeSingle() {
          if (options.error) return { data: null, error: options.error };
          return { data: options.row ?? null, error: null };
        },
        // Makes `await client.from(...).select(...).limit(2)` resolve to rows.
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          return settled.then(resolve, reject);
        },
      };

      return query;
    },
  };

  return { client, observed };
}

Deno.test('resolveKeylessAllowed reads the venue row when a player id is given', async () => {
  const { client, observed } = fakeClient({ row: { [KEYLESS_SETTING_COLUMN]: true } });
  assertEquals(await resolveKeylessAllowed(client, 'venue-1'), true);
  assertEquals(observed.eq, ['player_id', 'venue-1']);
  assertEquals(observed.columns, KEYLESS_SETTING_COLUMN);
});

Deno.test('resolveKeylessAllowed returns false for a venue with the toggle off', async () => {
  const { client } = fakeClient({ row: { [KEYLESS_SETTING_COLUMN]: false } });
  assertEquals(await resolveKeylessAllowed(client, 'venue-1'), false);
});

Deno.test('resolveKeylessAllowed treats a missing venue row as off', async () => {
  const { client } = fakeClient({ row: null });
  assertEquals(await resolveKeylessAllowed(client, 'venue-missing'), false);
});

Deno.test('resolveKeylessAllowed fails closed on a read error', async () => {
  const { client } = fakeClient({ error: { code: '42P01' } });
  assertEquals(await resolveKeylessAllowed(client, 'venue-1'), false);
  assertEquals(await resolveKeylessAllowed(client), false);
});

Deno.test('resolveKeylessAllowed honours the toggle without a player id when exactly one venue exists', async () => {
  const { client, observed } = fakeClient({ rows: [{ [KEYLESS_SETTING_COLUMN]: true }] });
  assertEquals(await resolveKeylessAllowed(client), true);
  // Asking for two rows is what makes ambiguity detectable.
  assertEquals(observed.limit, 2);
});

Deno.test('resolveKeylessAllowed treats several venues as ambiguous and stays off', async () => {
  const { client } = fakeClient({
    rows: [{ [KEYLESS_SETTING_COLUMN]: true }, { [KEYLESS_SETTING_COLUMN]: false }],
  });
  assertEquals(await resolveKeylessAllowed(client), false);
});

Deno.test('resolveKeylessAllowed returns false when there are no venues at all', async () => {
  const { client } = fakeClient({ rows: [] });
  assertEquals(await resolveKeylessAllowed(client), false);
});

Deno.test('resolveKeylessAllowed fails closed without a client or when the client throws', async () => {
  assertEquals(await resolveKeylessAllowed(null), false);
  assertEquals(await resolveKeylessAllowed(undefined, 'venue-1'), false);
  const { client } = fakeClient({ throwOnFrom: true });
  assertEquals(await resolveKeylessAllowed(client, 'venue-1'), false);
});

Deno.test('a request-level explicit value wins over the venue lookup', async () => {
  // The kiosk and guest resolve the venue setting themselves and forward it, so
  // the scraper must not spend a second lookup contradicting them.
  const { client, observed } = fakeClient({ row: { [KEYLESS_SETTING_COLUMN]: false } });
  assertEquals(await resolveKeylessAllowedForRequest(true, client, 'venue-1'), true);
  assertEquals(observed.eq, null, 'an explicit value should skip the lookup entirely');
});

Deno.test('a request-level explicit false is honoured as-is', async () => {
  const { client } = fakeClient({ row: { [KEYLESS_SETTING_COLUMN]: true } });
  assertEquals(await resolveKeylessAllowedForRequest(false, client, 'venue-1'), false);
});

Deno.test('a request without the field resolves from the venue, so every origin agrees', async () => {
  // The regression this locks down: the admin search did not send the field, so
  // it must fall through to the venue row rather than defaulting to false.
  const { client } = fakeClient({ row: { [KEYLESS_SETTING_COLUMN]: true } });
  for (const absent of [undefined, null, 'true', 1, {}]) {
    assertEquals(
      await resolveKeylessAllowedForRequest(absent, client, 'venue-1'),
      true,
      `value ${JSON.stringify(absent)} should fall through to the venue row`
    );
  }
});

Deno.test('a request without the field and without a venue stays off when it cannot be resolved', async () => {
  assertEquals(await resolveKeylessAllowedForRequest(undefined, null, undefined), false);
});

Deno.test('the client supplier is only invoked when the lookup is actually needed', async () => {
  // The scraper hands over its client *factory*, so an explicit flag must not
  // force a client to be constructed on the hot path.
  let built = 0;
  const build = () => {
    built++;
    return fakeClient({ row: { [KEYLESS_SETTING_COLUMN]: true } }).client;
  };

  assertEquals(await resolveKeylessAllowedForRequest(true, build, 'venue-1'), true);
  assertEquals(built, 0, 'an explicit value must not build a client');

  assertEquals(await resolveKeylessAllowedForRequest(undefined, build, 'venue-1'), true);
  assertEquals(built, 1, 'a missing value must build exactly one client');
});
