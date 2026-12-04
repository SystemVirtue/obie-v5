#!/usr/bin/env node
/**
 * Gate C — additive-migration lint.
 *
 * Enforces the production-safety contract for the guest-requests feature:
 * a migration may ADD guest_* objects and nothing else. It must never modify,
 * drop, or backfill anything that already exists, because the live jukebox
 * runs on the same database.
 *
 * Usage:
 *   node scripts/check-additive-migration.mjs                 # lint the guest migration
 *   node scripts/check-additive-migration.mjs <file.sql>      # lint any migration
 *   node scripts/check-additive-migration.mjs --self-test     # prove the rules fire
 *
 * Exit codes: 0 = clean, 1 = violations, 2 = usage/IO error.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const DEFAULT_TARGET = 'supabase/migrations/20260524000000_guest_requests.sql';
const GUEST_PREFIX = /^"?guest_/i;

/** Strip SQL comments so commented-out text never trips (or satisfies) a rule. */
function stripComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
}

/**
 * Replace the contents of every dollar-quoted region with a placeholder.
 * PostgreSQL does not nest dollar quotes, so the first matching closer ends the
 * region. Used for rules that must only consider top-level statements — a
 * function body legitimately contains INSERT/UPDATE statements of its own.
 */
function maskDollarBodies(sql) {
  let out = sql;
  for (let guard = 0; guard < 10_000; guard += 1) {
    const m = /\$([A-Za-z_0-9]*)\$/.exec(out);
    if (!m) break;
    const tag = m[0];
    const start = m.index + tag.length;
    const end = out.indexOf(tag, start);
    if (end === -1) break;
    out = out.slice(0, m.index) + ' /*body*/ ' + out.slice(end + tag.length);
  }
  return out;
}

/** Split into statements on semicolons outside string literals and dollar quotes. */function splitStatements(sql) {
  const out = [];
  let buf = '';
  let i = 0;
  let tag = null;

  while (i < sql.length) {
    const ch = sql[i];

    if (tag) {
      if (sql.startsWith(tag, i)) {
        buf += tag;
        i += tag.length;
        tag = null;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }

    if (ch === "'") {
      buf += ch;
      i += 1;
      while (i < sql.length) {
        buf += sql[i];
        if (sql[i] === "'" && sql[i + 1] === "'") {
          buf += sql[i + 1];
          i += 2;
          continue;
        }
        if (sql[i] === "'") { i += 1; break; }
        i += 1;
      }
      continue;
    }

    if (ch === '$') {
      const m = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i));
      if (m) {
        tag = m[0];
        buf += tag;
        i += tag.length;
        continue;
      }
    }

    if (ch === ';') {
      out.push(buf.trim());
      buf = '';
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  if (buf.trim()) out.push(buf.trim());
  return out.filter(Boolean);
}

/**
 * Rules. Each returns null when satisfied, or a human-readable violation.
 * `sql` is the comment-stripped text; `stmts` is the parsed statement list.
 */
/** Every object name this migration creates, normalised without the public. prefix. */
function createdObjects(sql) {
  const created = [];
  const patterns = [
    /\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."]+)/gi,
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\w."]+)/gi,
    /\bCREATE\s+OR\s+REPLACE\s+FUNCTION\s+([\w."]+)/gi,
    /\bCREATE\s+FUNCTION\s+([\w."]+)/gi,
    /\bCREATE\s+(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."]+)/gi,
    /\bCREATE\s+TRIGGER\s+([\w."]+)/gi,
    /\bCREATE\s+TYPE\s+([\w."]+)/gi,
  ];
  for (const re of patterns) {
    for (const m of sql.matchAll(re)) created.push(m[1].replace(/^public\./, '').replace(/"/g, ''));
  }
  return new Set(created);
}

const RULES = [
  {
    id: 'no-create-or-replace',
    why: 'CREATE OR REPLACE silently rewrites an existing function for every client.',
    check: (sql) => (/\bCREATE\s+OR\s+REPLACE\b/i.test(sql)
      ? 'uses CREATE OR REPLACE; a brand-new object must use a plain CREATE'
      : null),
  },
  {
    id: 'no-drop',
    why: 'Dropping an existing object breaks admin, player, and kiosk at once.',
    check: (sql) => {
      const m = /\bDROP\s+(TABLE|FUNCTION|VIEW|POLICY|INDEX|TRIGGER|TYPE|PUBLICATION|EXTENSION|SCHEMA)\b[^;]*/i.exec(sql);
      return m ? `contains DROP ${m[1].toUpperCase()}: ${m[0].slice(0, 80)}` : null;
    },
  },
  {
    id: 'no-alter-existing',
    why: 'ALTERing an existing object changes behaviour for the live system.',
    check: (sql, ctx) => {
      const re = /\bALTER\s+(TABLE|FUNCTION|POLICY|PUBLICATION|EXTENSION|TYPE|VIEW|ROLE|DEFAULT\s+PRIVILEGES)\b\s*([\w."]*)/gi;
      for (const m of sql.matchAll(re)) {
        const target = (m[2] ?? '').replace(/^public\./, '').replace(/"/g, '');
        // ALTERing an object this same migration just created is additive and safe.
        if (target && ctx.created.has(target)) continue;
        return `contains ALTER ${m[1].replace(/\s+/g, ' ').toUpperCase()}: ${m[0].slice(0, 80)}`;
      }
      return null;
    },
  },
  {
    id: 'no-data-writes',
    why: 'The migration must not touch existing rows; backfills are separate, opt-in scripts.',
    check: (sql, ctx) => {
      const m = /\b(UPDATE\s+[\w."]+|DELETE\s+FROM\s+[\w."]+|TRUNCATE\s+[\w."]+|INSERT\s+INTO\s+[\w."]+)/i.exec(ctx.topLevel);
      if (!m) return null;
      if (/^INSERT/i.test(m[0])) return `contains INSERT INTO: ${m[0]}`;
      return `contains data write: ${m[0]}`;
    },
  },
  {
    id: 'no-extension-changes',
    why: 'Extensions are shared infrastructure; adding one can require a superuser and a lock.',
    check: (sql) => (/\b(CREATE|ALTER|DROP)\s+EXTENSION\b/i.test(sql)
      ? 'touches extensions'
      : null),
  },
  {
    id: 'created-objects-are-guest-prefixed',
    why: 'Anything created must be namespaced guest_* so it cannot collide with live objects.',
    check: (sql, ctx) => {
      const bad = [...ctx.created].filter((n) => !GUEST_PREFIX.test(n) && !/^idx_guest_/i.test(n));
      return bad.length ? `creates non-guest object(s): ${bad.join(', ')}` : null;
    },
  },
  {
    id: 'grants-only-on-guest-objects',
    why: 'Changing privileges on a live object can widen access to the internet.',
    check: (sql) => {
      const bad = [];
      for (const m of sql.matchAll(/\b(?:GRANT|REVOKE)\b[\s\S]*?\bON\s+(?:FUNCTION|TABLE|SEQUENCE|SCHEMA)?\s*([\w."]+)/gi)) {
        const name = m[1].replace(/^public\./, '');
        if (!GUEST_PREFIX.test(name)) bad.push(name);
      }
      return bad.length ? `privileges on non-guest object(s): ${[...new Set(bad)].join(', ')}` : null;
    },
  },
  {
    id: 'no-policy-or-trigger-changes',
    why: 'RLS policies and triggers on existing tables would alter live behaviour.',
    check: (sql) => {
      const m = /\b(CREATE\s+POLICY|CREATE\s+TRIGGER|CREATE\s+RULE)\b[\s\S]{0,200}?\bON\s+([\w."]+)/i.exec(sql);
      if (!m) return null;
      const target = m[2].replace(/^public\./, '');
      return GUEST_PREFIX.test(target) ? null : `creates ${m[1]} on non-guest table ${target}`;
    },
  },
  {
    id: 'security-definer-needs-search-path',
    why: 'SECURITY DEFINER without a pinned search_path is a privilege-escalation vector.',
    check: (sql) => {
      for (const stmt of splitStatements(sql)) {
        if (!/SECURITY\s+DEFINER/i.test(stmt)) continue;
        if (!/SET\s+search_path/i.test(stmt)) {
          const name = (/\bFUNCTION\s+([\w."]+)/i.exec(stmt) || [, '(unknown)'])[1];
          return `SECURITY DEFINER without SET search_path: ${name}`;
        }
      }
      return null;
    },
  },
  {
    id: 'has-lock-guards',
    why: 'A migration that can block the live queue must bound its own lock wait.',
    check: (sql) => {
      if (/\bSET\s+lock_timeout\b/i.test(sql) && /\bSET\s+statement_timeout\b/i.test(sql)) return null;
      return 'missing SET lock_timeout / SET statement_timeout guards';
    },
  },
  {
    id: 'no-role-or-auth-changes',
    why: 'Changing roles or authorization can bypass RLS and audit trails.',
    check: (sql) => (/\b(SET\s+ROLE|SET\s+SESSION\s+AUTHORIZATION|ALTER\s+ROLE|CREATE\s+ROLE|GRANT\s+[\w,\s]+\s+TO\b)/i.test(sql)
      ? 'changes roles or authorization'
      : null),
  },
];

/** Run every rule; returns an array of { id, why, message }. */
export function lint(sqlText) {
  const sql = stripComments(sqlText);
  const topLevel = maskDollarBodies(stripComments(sqlText));
  const ctx = { topLevel, created: createdObjects(topLevel) };
  const violations = [];
  for (const rule of RULES) {
    const message = rule.check(sql, ctx);
    if (message) violations.push({ id: rule.id, why: rule.why, message });
  }
  return violations;
}

/* ------------------------------------------------------------------ self-test */

const GOOD = `
-- a well-formed additive migration
SET lock_timeout = '3s';
SET statement_timeout = '30s';
CREATE TABLE IF NOT EXISTS public.guest_settings (player_id UUID PRIMARY KEY);
CREATE INDEX IF NOT EXISTS idx_guest_settings_x ON public.guest_settings (player_id);
REVOKE ALL ON public.guest_settings FROM anon;
GRANT ALL ON public.guest_settings TO service_role;
CREATE FUNCTION public.guest_ping() RETURNS INT LANGUAGE sql SECURITY DEFINER
  SET search_path = public AS $body$ SELECT 1 $body$;
`;

const BAD_CASES = [
  ['create or replace', 'CREATE OR REPLACE FUNCTION public.queue_add() RETURNS UUID LANGUAGE sql AS $$ SELECT 1 $$;', 'no-create-or-replace'],
  ['drop table', 'SET lock_timeout = 1; SET statement_timeout = 1; DROP TABLE public.queue;', 'no-drop'],
  ['alter table', 'SET lock_timeout = 1; SET statement_timeout = 1; ALTER TABLE public.player_settings ADD COLUMN x INT;', 'no-alter-existing'],
  ['backfill', 'SET lock_timeout = 1; SET statement_timeout = 1; UPDATE public.media_items SET title = title;', 'no-data-writes'],
  ['insert backfill', 'SET lock_timeout = 1; SET statement_timeout = 1; INSERT INTO public.guest_settings (player_id) VALUES (gen_random_uuid());', 'no-data-writes'],
  ['extension', 'SET lock_timeout = 1; SET statement_timeout = 1; CREATE EXTENSION pgcrypto;', 'no-extension-changes'],
  ['unprefixed create', 'SET lock_timeout = 1; SET statement_timeout = 1; CREATE TABLE public.song_cache (id INT);', 'created-objects-are-guest-prefixed'],
  ['grant on live table', 'SET lock_timeout = 1; SET statement_timeout = 1; GRANT SELECT ON public.queue TO anon;', 'grants-only-on-guest-objects'],
  ['policy on live table', 'SET lock_timeout = 1; SET statement_timeout = 1; CREATE POLICY p ON public.queue FOR SELECT USING (true);', 'no-policy-or-trigger-changes'],
  ['unsafe definer', 'SET lock_timeout = 1; SET statement_timeout = 1; CREATE FUNCTION public.guest_x() RETURNS INT LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;', 'security-definer-needs-search-path'],
  ['no lock guards', 'CREATE TABLE public.guest_t (id INT);', 'has-lock-guards'],
  ['role change', 'SET lock_timeout = 1; SET statement_timeout = 1; ALTER ROLE postgres SET search_path = evil;', 'no-role-or-auth-changes'],
  ['alter live table after guest create', 'SET lock_timeout = 1; SET statement_timeout = 1; CREATE TABLE public.guest_a (id INT); ALTER TABLE public.guest_a ENABLE ROW LEVEL SECURITY; ALTER TABLE public.player_settings ADD COLUMN x INT;', 'no-alter-existing'],
];

/** Additive idioms that must NOT be flagged. */
const ALLOW_CASES = [
  ['alter self-created object', 'SET lock_timeout = 1; SET statement_timeout = 1; CREATE TABLE public.guest_a (id INT); ALTER TABLE public.guest_a ENABLE ROW LEVEL SECURITY;'],
  ['insert inside function body', 'SET lock_timeout = 1; SET statement_timeout = 1; CREATE TABLE public.guest_a (id INT); CREATE FUNCTION public.guest_ins() RETURNS VOID LANGUAGE plpgsql SET search_path = public AS $fn$ BEGIN INSERT INTO public.guest_a (id) VALUES (1); END $fn$;'],
];

function selfTest() {
  let failures = 0;

  const goodViolations = lint(GOOD);
  if (goodViolations.length) {
    failures += 1;
    console.error('FAIL self-test: a valid migration was rejected:');
    for (const v of goodViolations) console.error(`  - ${v.id}: ${v.message}`);
  } else {
    console.log('ok  self-test: valid migration passes');
  }

  for (const [label, sql, expected] of BAD_CASES) {
    const ids = lint(sql).map((v) => v.id);
    if (!ids.includes(expected)) {
      failures += 1;
      console.error(`FAIL self-test: "${label}" did not trigger ${expected} (saw: ${ids.join(', ') || 'nothing'})`);
    } else {
      console.log(`ok  self-test: "${label}" -> ${expected}`);
    }
  }

  for (const [label, sql] of ALLOW_CASES) {
    const ids = lint(sql).map((v) => v.id);
    if (ids.length) {
      failures += 1;
      console.error(`FAIL self-test: additive "${label}" was rejected (saw: ${ids.join(', ')})`);
    } else {
      console.log(`ok  self-test: additive "${label}" allowed`);
    }
  }

  // Comments must not hide a violation.
  const commented = 'SET lock_timeout = 1; SET statement_timeout = 1;\n-- DROP TABLE public.queue;\n/* ALTER TABLE public.queue ADD x int; */\n';
  if (lint(commented).length) {
    failures += 1;
    console.error('FAIL self-test: commented-out SQL was treated as a violation');
  } else {
    console.log('ok  self-test: comments are ignored');
  }

  return failures;
}

/* ----------------------------------------------------------------------- main */

function main(argv) {
  if (argv.includes('--self-test')) {
    const failures = selfTest();
    if (failures) {
      console.error(`\n${failures} self-test failure(s)`);
      return 1;
    }
    console.log('\nAll self-tests passed.');
    return 0;
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, '..');
  const arg = argv.find((a) => !a.startsWith('-'));
  const target = resolve(repoRoot, arg || DEFAULT_TARGET);

  let sqlText;
  try {
    sqlText = readFileSync(target, 'utf8');
  } catch (err) {
    console.error(`Cannot read ${target}: ${err.message}`);
    return 2;
  }

  const violations = lint(sqlText);
  if (!violations.length) {
    console.log(`Gate C PASS — ${arg || DEFAULT_TARGET} only adds guest_* objects.`);
    return 0;
  }

  console.error(`Gate C FAIL — ${violations.length} violation(s) in ${arg || DEFAULT_TARGET}:`);
  for (const v of violations) {
    console.error(`\n  [${v.id}] ${v.message}`);
    console.error(`    why: ${v.why}`);
  }
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}
