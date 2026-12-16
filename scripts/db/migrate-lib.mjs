// scripts/db/migrate-lib.mjs
// Pure helpers for scripts/db/migrate.mjs: no database connection here, so the unit tests in
// __tests__/db-migrate-baseline.test.ts can check them without one.
//
// The ledger row drizzle writes for a migration (drizzle-orm 0.45, pg-core/dialect.js migrate()):
//   insert into "drizzle"."__drizzle_migrations" ("hash", "created_at") values (<hash>, <folderMillis>)
// where readMigrationFiles() (drizzle-orm/migrator.js) sets
//   hash         = sha256 hex of the migration's .sql file, read as UTF-8 text
//   folderMillis = the entry's `when` in db/migrations/meta/_journal.json
// and migrate() runs every migration whose folderMillis is greater than the newest created_at in
// the ledger. baselineRow() takes both values from readMigrationFiles() itself, so the row it
// writes is the row drizzle would have written.

import { readFileSync } from 'node:fs';
import { readMigrationFiles } from 'drizzle-orm/migrator';

export const LEDGER_SCHEMA = 'drizzle';
export const LEDGER_TABLE = '__drizzle_migrations';
export const LEDGER = `"${LEDGER_SCHEMA}"."${LEDGER_TABLE}"`;

// The same DDL drizzle's migrate() runs before it reads the ledger (pg-core/dialect.js).
export const CREATE_LEDGER_SCHEMA = `CREATE SCHEMA IF NOT EXISTS "${LEDGER_SCHEMA}"`;
export const CREATE_LEDGER_TABLE = `CREATE TABLE IF NOT EXISTS ${LEDGER} (
  id SERIAL PRIMARY KEY,
  hash text NOT NULL,
  created_at bigint
)`;

export function readJournal(migrationsFolder) {
  return JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, 'utf8'));
}

/**
 * Every migration in the repo, in journal order.
 * @param {string} migrationsFolder
 * @returns {{ tag: string, idx: number, when: number, hash: string }[]}
 */
export function repoMigrations(migrationsFolder) {
  const journal = readJournal(migrationsFolder);
  const files = readMigrationFiles({ migrationsFolder });
  return journal.entries.map((entry, i) => ({
    tag: entry.tag,
    idx: entry.idx,
    when: files[i].folderMillis,
    hash: files[i].hash,
  }));
}

/**
 * The ledger row for 0000, exactly as drizzle's migrate() would insert it.
 * @param {string} migrationsFolder
 * @returns {{ tag: string, hash: string, created_at: number }}
 */
export function baselineRow(migrationsFolder) {
  const [first] = repoMigrations(migrationsFolder);
  if (!first) throw new Error('db/migrations has no migrations: nothing to baseline.');
  if (first.idx !== 0) throw new Error(`The first journal entry is idx ${first.idx}, not 0.`);
  return { tag: first.tag, hash: first.hash, created_at: first.when };
}

/**
 * Which repo migrations are applied, by drizzle's own rule: applied when its `when` is not newer
 * than the newest created_at in the ledger. pg returns created_at (bigint) as a string.
 * @param {{ tag: string, idx: number, when: number, hash: string }[]} migrations
 * @param {{ id: number, hash: string, created_at: string | number }[]} ledgerRows
 * @returns {{ tag: string, idx: number, when: number, hash: string, applied: boolean, recorded: boolean }[]}
 */
export function planStatus(migrations, ledgerRows) {
  const newest = ledgerRows.reduce((max, r) => Math.max(max, Number(r.created_at)), -Infinity);
  return migrations.map((m) => ({
    ...m,
    applied: ledgerRows.length > 0 && m.when <= newest,
    recorded: ledgerRows.some((r) => r.hash === m.hash && Number(r.created_at) === m.when),
  }));
}

const TYPE_ALIASES = {
  serial: 'integer',
  smallserial: 'smallint',
  bigserial: 'bigint',
  int: 'integer',
  int4: 'integer',
  int8: 'bigint',
  bool: 'boolean',
  varchar: 'character varying',
  timestamp: 'timestamp without time zone',
  timestamptz: 'timestamp with time zone',
};

export function normalizeType(type) {
  const t = String(type).replace(/"/g, '').replace(/^public\./, '').replace(/\s+/g, ' ').trim().toLowerCase();
  return TYPE_ALIASES[t] ?? t;
}

/**
 * Compare a drizzle-kit snapshot (db/migrations/meta/0000_snapshot.json) with what the target has.
 *
 * db = {
 *   tables:      ['submission', ...]                                   base tables in public
 *   columns:     [{ table, column, type, notnull }]                    type = format_type(...)
 *   enums:       [{ name, values: [...] }]                             enum types in public
 *   constraints: ['user_email_unique', ...]                            pg_constraint names in public
 *   indexes:     ['spam_verdict_event_submission_id_idx', ...]         pg_indexes names in public
 * }
 *
 * problems: a table, column, column type, NOT NULL or enum value the snapshot has and the target
 *           lacks or differs on. Any problem means 0000 does not describe the target: no baseline.
 * warnings: things worth reading that do not block a baseline (a named constraint or index the
 *           snapshot has and the target lacks, tables or columns the schema does not know).
 */
export function compareSnapshot(snapshot, db) {
  const problems = [];
  const warnings = [];
  const dbTables = new Set(db.tables);
  const dbColumns = new Map(db.columns.map((c) => [`${c.table}.${c.column}`, c]));
  const dbEnums = new Map(db.enums.map((e) => [e.name, e.values]));
  const dbNames = new Set([...db.constraints, ...db.indexes]);
  const snapTables = new Set();

  for (const table of Object.values(snapshot.tables ?? {})) {
    if ((table.schema || 'public') !== 'public') continue;
    snapTables.add(table.name);
    if (!dbTables.has(table.name)) {
      problems.push(`missing table "${table.name}"`);
      continue;
    }
    for (const col of Object.values(table.columns ?? {})) {
      const found = dbColumns.get(`${table.name}.${col.name}`);
      if (!found) {
        problems.push(`missing column "${table.name}"."${col.name}"`);
        continue;
      }
      if (normalizeType(found.type) !== normalizeType(col.type)) {
        problems.push(`column "${table.name}"."${col.name}" is ${found.type}, the schema says ${col.type}`);
      }
      if (Boolean(found.notnull) !== Boolean(col.notNull)) {
        problems.push(
          `column "${table.name}"."${col.name}" is ${found.notnull ? 'NOT NULL' : 'nullable'}, ` +
            `the schema says ${col.notNull ? 'NOT NULL' : 'nullable'}`,
        );
      }
    }
    const named = [
      ...Object.keys(table.foreignKeys ?? {}),
      ...Object.keys(table.compositePrimaryKeys ?? {}),
      ...Object.keys(table.uniqueConstraints ?? {}),
      ...Object.keys(table.checkConstraints ?? {}),
      ...Object.keys(table.indexes ?? {}),
    ];
    for (const name of named) {
      if (!dbNames.has(name)) warnings.push(`"${table.name}": no constraint or index named "${name}"`);
    }
  }

  for (const e of Object.values(snapshot.enums ?? {})) {
    if ((e.schema || 'public') !== 'public') continue;
    const values = dbEnums.get(e.name);
    if (!values) {
      problems.push(`missing enum type "${e.name}"`);
      continue;
    }
    const missing = e.values.filter((v) => !values.includes(v));
    if (missing.length) problems.push(`enum "${e.name}" lacks ${missing.map((v) => `'${v}'`).join(', ')}`);
    const extra = values.filter((v) => !e.values.includes(v));
    if (extra.length) warnings.push(`enum "${e.name}" also has ${extra.map((v) => `'${v}'`).join(', ')}`);
  }

  for (const t of db.tables) {
    if (!snapTables.has(t)) warnings.push(`table "${t}" is in the database but not in the schema`);
  }
  for (const c of db.columns) {
    if (!snapTables.has(c.table)) continue;
    const table = snapshot.tables[`public.${c.table}`];
    if (table && !Object.values(table.columns).some((col) => col.name === c.column)) {
      warnings.push(`column "${c.table}"."${c.column}" is in the database but not in the schema`);
    }
  }

  return { problems, warnings };
}

/** Never print a connection string, even inside an error message. */
export function scrub(text) {
  return String(text).replace(/postgres(ql)?:\/\/\S+/gi, '<connection string>');
}

/** What kind of host a connection string points at, without returning any part of it. */
export function hostKind(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return { kind: 'unparseable', pooled: false };
  }
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return { kind: 'localhost', pooled: false };
  if (host.endsWith('.neon.tech')) return { kind: 'neon', pooled: host.split('.')[0].endsWith('-pooler') };
  return { kind: 'other', pooled: false };
}
