#!/usr/bin/env node
/**
 * Runs supabase/tests/guest_requests_test.sql against the LOCAL Supabase
 * Postgres container.
 *
 * Safety: refuses to run unless the resolved database host is a loopback
 * address or the local Supabase container, so this can never be pointed at a
 * hosted project by accident. The SQL itself is wrapped in BEGIN/ROLLBACK.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const sqlPath = join(here, '..', 'supabase', 'tests', 'guest_requests_test.sql');

const DEFAULT_CONTAINER = 'supabase_db_obie-v5';
const DEFAULT_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

const container = process.env.GUEST_TEST_CONTAINER || DEFAULT_CONTAINER;
const dbUrl = process.env.GUEST_TEST_DB_URL || DEFAULT_URL;

/** Reject anything that is not obviously local. */
function assertLocal(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`GUEST_TEST_DB_URL is not a valid URL: ${url}`);
  }
  const loopback = ['127.0.0.1', 'localhost', '::1', '0.0.0.0', '[::1]'];
  if (!loopback.includes(host)) {
    throw new Error(
      `Refusing to run guest tests against non-local host "${host}". ` +
        'These tests mutate data (inside a rolled-back transaction) and must ' +
        'only ever target local Supabase.'
    );
  }
}

function usingContainer() {
  try {
    execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', container], {
      stdio: 'pipe',
    });
    return true;
  } catch {
    return false;
  }
}

/** Keep only psql NOTICE lines so the output reads as a test list. */
function noticesFrom(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/^psql:[^ ]*\s*/, '').trim())
    .filter((line) => /^(ok|NOTICE|ERROR|FATAL|CONTEXT):/i.test(line))
    .map((line) => line.replace(/^NOTICE:\s*/i, ''));
}

function main() {
  const sql = readFileSync(sqlPath, 'utf8');
  assertLocal(dbUrl);

  const useContainer = process.env.GUEST_TEST_DB_URL ? false : usingContainer();
  const psqlFlags = ['-q', '-X', '-v', 'ON_ERROR_STOP=1'];
  const args = useContainer
    ? ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', ...psqlFlags]
    : [dbUrl, ...psqlFlags];

  const cmd = useContainer ? 'docker' : 'psql';
  const target = useContainer ? `container ${container}` : 'psql on 127.0.0.1';

  console.log(`Running guest RPC tests against ${target} ...\n`);

  const res = spawnSync(cmd, args, { input: sql, encoding: 'utf8' });
  if (res.error) {
    console.error(res.error.message);
    return 1;
  }

  const lines = noticesFrom(res.stderr ?? '');
  for (const line of lines) console.log(line);

  const passed = res.status === 0;
  console.log(`\nguest RPC tests: ${passed ? 'PASS' : 'FAIL'}`);
  if (!passed) {
    const detail = (res.stderr ?? '')
      .split('\n')
      .filter((l) => /ERROR|DETAIL|HINT|CONTEXT|FAIL/.test(l))
      .join('\n');
    if (detail) console.error(`\n${detail}`);
  }
  return passed ? 0 : 1;
}

let status = 0;
try {
  status = main();
} catch (err) {
  console.error(`\n${err.message}`);
  status = 1;
}
process.exit(status);
