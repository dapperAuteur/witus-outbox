#!/usr/bin/env node
// scripts/db/migrate.mjs
// Apply WitUS Outbox's Drizzle migrations (db/migrations) to its Neon database, report what is
// applied, or record the baseline once. Post-deploy automation rule (gemini/witus CLAUDE.md).
//
//   node scripts/db/migrate.mjs            migrate (default): apply pending migrations
//   node scripts/db/migrate.mjs status     report only; changes nothing
//   node scripts/db/migrate.mjs baseline   once, on a database built with `drizzle-kit push`:
//                                          record 0000 as applied without running its SQL
//
// CI: .github/workflows/migrate-production.yml maps the repository secret NEON_DIRECT_URL onto
// STORAGE_DATABASE_URL_UNPOOLED. Laptop: docs/01-operations.md, "Production migrations".
// It reads the variables drizzle.config.ts reads (STORAGE_DATABASE_URL_UNPOOLED, then
// STORAGE_DATABASE_URL) from the environment only. It never loads a .env file, so a laptop run
// targets only what you set in that shell, and it never prints a connection string.
//
// GUARDS, before anything is written:
//   migrate   refuses a target that has tables in public but no ledger rows: 0000 would collide
//             with them. That is production before its baseline; run `baseline` once.
//   baseline  refuses when the ledger already has rows, when public has no tables (an empty
//             database needs a plain migrate), and when the target differs from 0000's snapshot in
//             a table, column, column type, NOT NULL or enum value. Then, in one transaction, it
//             creates drizzle.__drizzle_migrations as drizzle does and inserts the one row drizzle
//             would have written for 0000 (scripts/db/migrate-lib.mjs, baselineRow).
//
// drizzle's migrate() applies, in one transaction, every migration newer than the newest ledger
// row, so a second run is a no-op.

import { appendFileSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import {
  CREATE_LEDGER_SCHEMA,
  CREATE_LEDGER_TABLE,
  LEDGER,
  baselineRow,
  compareSnapshot,
  hostKind,
  planStatus,
  repoMigrations,
  scrub,
} from './migrate-lib.mjs';

const APP = 'WitUS Outbox';
const RUNBOOK = 'docs/01-operations.md, "Production migrations"';
const MIGRATIONS_FOLDER = new URL('../../db/migrations', import.meta.url).pathname;
const MODES = new Set(['migrate', 'status', 'baseline']);

const lines = [];
function say(text = '') {
  console.log(text);
  lines.push(text);
}

function summary(title) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [`### ${title}`, '', '```', ...lines, '```', ''].join('\n'));
}

function parseMode(argv) {
  const arg = (argv[2] ?? 'migrate').replace(/^--/, '');
  if (!MODES.has(arg)) throw new Error(`Unknown mode "${arg}". Use migrate, status or baseline.`);
  return arg;
}

function resolveTarget(env) {
  if (env.STORAGE_DATABASE_URL_UNPOOLED) return { name: 'STORAGE_DATABASE_URL_UNPOOLED', url: env.STORAGE_DATABASE_URL_UNPOOLED };
  if (env.STORAGE_DATABASE_URL) return { name: 'STORAGE_DATABASE_URL', url: env.STORAGE_DATABASE_URL };
  return null;
}

async function ledgerRows(client) {
  const { rows } = await client.query(`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS ok`);
  if (!rows[0].ok) return { exists: false, rows: [] };
  const r = await client.query(`SELECT id, hash, created_at FROM ${LEDGER} ORDER BY created_at, id`);
  return { exists: true, rows: r.rows };
}

async function readTarget(client) {
  const tables = await client.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  const columns = await client.query(
    `SELECT c.relname AS table, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS notnull
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,
  );
  const enums = await client.query(
    `SELECT t.typname::text AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS values
     FROM pg_type t
     JOIN pg_enum e ON e.enumtypid = t.oid
     JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = 'public' GROUP BY t.typname`,
  );
  const constraints = await client.query(
    `SELECT conname::text AS name FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = 'public'`,
  );
  const indexes = await client.query(`SELECT indexname::text AS name FROM pg_indexes WHERE schemaname = 'public'`);
  return {
    tables: tables.rows.map((r) => r.name),
    columns: columns.rows,
    enums: enums.rows,
    constraints: constraints.rows.map((r) => r.name),
    indexes: indexes.rows.map((r) => r.name),
  };
}

function baselineCheck(target) {
  const snapshot = JSON.parse(readFileSync(`${MIGRATIONS_FOLDER}/meta/0000_snapshot.json`, 'utf8'));
  return compareSnapshot(snapshot, target);
}

function printCheck({ problems, warnings }) {
  say(`Baseline check against 0000's snapshot: ${problems.length} problem(s), ${warnings.length} warning(s).`);
  for (const p of problems) say(`  problem: ${p}`);
  for (const w of warnings) say(`  warning: ${w}`);
}

function printStatus(plan) {
  for (const m of plan) {
    const row = m.applied ? (m.recorded ? ', ledger row matches its hash' : ', no ledger row with its hash') : '';
    say(`  ${m.applied ? 'applied' : 'pending'}  ${m.tag}  (when ${m.when}${row})`);
  }
}

async function main() {
  const mode = parseMode(process.argv);
  const target = resolveTarget(process.env);
  if (!target) {
    throw new Error(
      'Neither STORAGE_DATABASE_URL_UNPOOLED nor STORAGE_DATABASE_URL is set. ' +
        (process.env.GITHUB_ACTIONS ? 'Set the repository secret NEON_DIRECT_URL' : 'Set one in this shell') +
        ` (${RUNBOOK}).`,
    );
  }
  const host = hostKind(target.url);
  say(`${APP} migrations, mode ${mode}. Target: ${target.name} (${host.kind} host${host.pooled ? ', pooled endpoint' : ''}).`);
  if (host.kind === 'unparseable') throw new Error(`${target.name} is not a connection string.`);
  if (host.pooled) say('Warning: this is the Neon -pooler host. It works, but use the direct (unpooled) string.');
  if (host.kind === 'other') say('Warning: the target is neither Neon nor localhost.');

  const migrations = repoMigrations(MIGRATIONS_FOLDER);
  const client = new pg.Client({ connectionString: target.url });
  client.on('error', (error) => console.error(`Connection error: ${scrub(error?.message ?? error)}`));
  await client.connect();
  try {
    const ledger = await ledgerRows(client);
    const tables = (await client.query(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    )).rows[0].n;
    say(
      `Before: ${ledger.rows.length} row(s) in drizzle.__drizzle_migrations${ledger.exists ? '' : ' (table absent)'}, ` +
        `${tables} table(s) in public, ${migrations.length} migration(s) in the repo.`,
    );

    if (mode === 'status') {
      printStatus(planStatus(migrations, ledger.rows));
      if (ledger.rows.length === 0 && tables > 0) {
        printCheck(baselineCheck(await readTarget(client)));
        say(`No ledger rows and ${tables} table(s): this database needs mode baseline once (${RUNBOOK}).`);
      }
      say('Status only: nothing changed.');
      return;
    }

    if (mode === 'baseline') {
      if (ledger.rows.length > 0) {
        throw new Error(`The ledger already has ${ledger.rows.length} row(s). Baseline runs once, on an empty ledger; use migrate.`);
      }
      if (tables === 0) {
        throw new Error('public has no tables: nothing to baseline. Run mode migrate, which builds the schema from 0000.');
      }
      const check = baselineCheck(await readTarget(client));
      printCheck(check);
      if (check.problems.length > 0) {
        throw new Error(
          `The database differs from 0000's snapshot (${check.problems.length} problem(s) above). Recording 0000 would ` +
            `be false. Bring the database or db/schema.ts in line first (${RUNBOOK}).`,
        );
      }
      const row = baselineRow(MIGRATIONS_FOLDER);
      await client.query('BEGIN');
      try {
        await client.query(CREATE_LEDGER_SCHEMA);
        await client.query(CREATE_LEDGER_TABLE);
        await client.query(`LOCK TABLE ${LEDGER} IN EXCLUSIVE MODE`);
        const again = await client.query(`SELECT count(*)::int AS n FROM ${LEDGER}`);
        if (again.rows[0].n !== 0) throw new Error('Another run wrote the ledger first. Nothing recorded; run status.');
        await client.query(`INSERT INTO ${LEDGER} ("hash", "created_at") VALUES ($1, $2)`, [row.hash, row.created_at]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      say(`Recorded ${row.tag} as applied without running it: hash ${row.hash}, created_at ${row.created_at}.`);
      printStatus(planStatus(migrations, (await ledgerRows(client)).rows));
      return;
    }

    if (ledger.rows.length === 0 && tables > 0) {
      throw new Error(
        `The target has ${tables} table(s) in public but no rows in drizzle.__drizzle_migrations. Refusing to run ` +
          `0000 on top of a database built some other way. If this is production built with db:push, run mode ` +
          `status, then mode baseline once (${RUNBOOK}).`,
      );
    }
    await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER });
    const after = await ledgerRows(client);
    const applied = after.rows.length - ledger.rows.length;
    say(`Applied ${applied} migration(s); ${after.rows.length} row(s) recorded.`);
    printStatus(planStatus(migrations, after.rows));
  } finally {
    await client.end();
  }
}

main()
  .then(() => summary(`${APP} migrations`))
  .catch((error) => {
    const message = scrub(error?.message ?? error);
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : 'Failed: '}${message}`);
    lines.push(`Failed: ${message}`);
    summary(`${APP} migrations (failed)`);
    process.exit(1);
  });
