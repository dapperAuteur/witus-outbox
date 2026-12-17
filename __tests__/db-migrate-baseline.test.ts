import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it } from "vitest";
import {
  baselineRow,
  compareSnapshot,
  hostKind,
  planStatus,
  repoMigrations,
  scrub,
} from "../scripts/db/migrate-lib.mjs";

// The baseline row must be the row drizzle's migrate() would write for 0000, or every later run
// re-applies 0000 against existing tables. No database here: these check the computation only.

const folder = new URL("../db/migrations", import.meta.url).pathname;
const journal = JSON.parse(readFileSync(`${folder}/meta/_journal.json`, "utf8"));
const snapshot = JSON.parse(readFileSync(`${folder}/meta/0000_snapshot.json`, "utf8"));

type SnapColumn = { name: string; type: string; notNull: boolean };
type SnapTable = {
  name: string;
  columns: Record<string, SnapColumn>;
  foreignKeys?: Record<string, unknown>;
  compositePrimaryKeys?: Record<string, unknown>;
  uniqueConstraints?: Record<string, unknown>;
  checkConstraints?: Record<string, unknown>;
  indexes?: Record<string, unknown>;
};
type SnapEnum = { name: string; values: string[] };

// A database that matches the snapshot exactly, as the target queries would report it.
function dbFromSnapshot() {
  const tables = Object.values(snapshot.tables as Record<string, SnapTable>);
  return {
    tables: tables.map((t) => t.name),
    columns: tables.flatMap((t) =>
      Object.values(t.columns).map((c) => ({ table: t.name, column: c.name, type: c.type, notnull: c.notNull })),
    ),
    enums: Object.values(snapshot.enums as Record<string, SnapEnum>).map((e) => ({ name: e.name, values: [...e.values] })),
    constraints: tables.flatMap((t) => [
      ...Object.keys(t.foreignKeys ?? {}),
      ...Object.keys(t.compositePrimaryKeys ?? {}),
      ...Object.keys(t.uniqueConstraints ?? {}),
      ...Object.keys(t.checkConstraints ?? {}),
    ]),
    indexes: tables.flatMap((t) => Object.keys(t.indexes ?? {})),
  };
}

describe("baseline ledger row", () => {
  it("hashes the 0000 file's bytes with sha256 and uses the journal's when", () => {
    const entry = journal.entries[0];
    const bytes = readFileSync(`${folder}/${entry.tag}.sql`);
    const expected = createHash("sha256").update(bytes).digest("hex");

    const row = baselineRow(folder);
    expect(entry.idx).toBe(0);
    expect(row.tag).toBe(entry.tag);
    expect(row.hash).toBe(expected);
    expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.created_at).toBe(entry.when);
  });

  it("matches what drizzle-orm's own readMigrationFiles computes", () => {
    const [first] = readMigrationFiles({ migrationsFolder: folder });
    const row = baselineRow(folder);
    expect(row.hash).toBe(first.hash);
    expect(row.created_at).toBe(first.folderMillis);
  });

  it("lists every journal entry in order", () => {
    expect(repoMigrations(folder).map((m) => m.tag)).toEqual(journal.entries.map((e: { tag: string }) => e.tag));
  });
});

describe("planStatus (drizzle's rule: applied when when <= newest created_at)", () => {
  const row = baselineRow(folder);
  const migrations = [
    { tag: row.tag, idx: 0, when: row.created_at, hash: row.hash },
    { tag: "0001_next", idx: 1, when: row.created_at + 1000, hash: "f".repeat(64) },
  ];

  it("an empty ledger leaves everything pending", () => {
    expect(planStatus(migrations, []).map((m) => m.applied)).toEqual([false, false]);
  });

  it("the baseline row marks 0000 applied and recorded, later ones pending", () => {
    // pg returns bigint columns as strings.
    const plan = planStatus(migrations, [{ id: 1, hash: row.hash, created_at: String(row.created_at) }]);
    expect(plan[0]).toMatchObject({ applied: true, recorded: true });
    expect(plan[1]).toMatchObject({ applied: false, recorded: false });
  });

  it("a row with the right time and a wrong hash still counts as applied, but not recorded", () => {
    const plan = planStatus(migrations, [{ id: 1, hash: "0".repeat(64), created_at: String(row.created_at) }]);
    expect(plan[0]).toMatchObject({ applied: true, recorded: false });
  });
});

describe("compareSnapshot", () => {
  it("finds nothing when the database matches the snapshot", () => {
    expect(compareSnapshot(snapshot, dbFromSnapshot())).toEqual({ problems: [], warnings: [] });
  });

  it("refuses a missing table, a missing column, a changed type or nullability", () => {
    const db = dbFromSnapshot();
    const [firstTable, secondTable] = db.tables;
    db.tables = db.tables.filter((t) => t !== firstTable);
    db.columns = db.columns.filter((c) => c.table !== firstTable);
    const cols = db.columns.filter((c) => c.table === secondTable);
    db.columns = db.columns.filter((c) => c !== cols[0]);
    cols[1].type = "bytea";
    cols[2].notnull = !cols[2].notnull;

    const { problems } = compareSnapshot(snapshot, db);
    expect(problems).toContain(`missing table "${firstTable}"`);
    expect(problems.some((p) => p.startsWith(`missing column "${secondTable}"."${cols[0].column}"`))).toBe(true);
    expect(problems.some((p) => p.includes(`"${secondTable}"."${cols[1].column}" is bytea`))).toBe(true);
    expect(problems.some((p) => p.includes(`"${secondTable}"."${cols[2].column}" is`))).toBe(true);
  });

  it("refuses an enum missing a value or missing entirely", () => {
    const db = dbFromSnapshot();
    const [first] = db.enums;
    first.values.pop();
    expect(compareSnapshot(snapshot, db).problems.some((p) => p.startsWith(`enum "${first.name}" lacks`))).toBe(true);
    db.enums = [];
    expect(compareSnapshot(snapshot, db).problems).toContain(`missing enum type "${first.name}"`);
  });

  it("only warns about extra tables, extra columns and missing named constraints", () => {
    const db = dbFromSnapshot();
    db.tables.push("legacy_table");
    db.columns.push({ table: db.tables[0], column: "legacy_column", type: "text", notnull: false });
    const dropped = db.constraints.pop();
    const { problems, warnings } = compareSnapshot(snapshot, db);
    expect(problems).toEqual([]);
    expect(warnings).toContain('table "legacy_table" is in the database but not in the schema');
    expect(warnings.some((w) => w.includes('"legacy_column" is in the database'))).toBe(true);
    if (dropped) expect(warnings.some((w) => w.includes(`"${dropped}"`))).toBe(true);
  });

  it("treats a schema-qualified enum type as the same type", () => {
    const db = dbFromSnapshot();
    const enumName = db.enums[0].name;
    const col = db.columns.find((c) => c.type === enumName);
    if (col) col.type = `"public"."${enumName}"`;
    expect(compareSnapshot(snapshot, db).problems).toEqual([]);
  });
});

describe("connection string handling", () => {
  it("classifies hosts without returning any part of the string", () => {
    expect(hostKind("postgresql://u:p@ep-example-123.us-east-2.aws.neon.tech/db?sslmode=require")).toEqual({ kind: "neon", pooled: false });
    expect(hostKind("postgresql://u:p@ep-example-123-pooler.us-east-2.aws.neon.tech/db")).toEqual({ kind: "neon", pooled: true });
    expect(hostKind("postgres://u:p@localhost:5432/db")).toEqual({ kind: "localhost", pooled: false });
    expect(hostKind("postgres://u:p@db.example.com/db").kind).toBe("other");
    expect(hostKind("not a url").kind).toBe("unparseable");
  });

  it("scrubs connection strings out of error text", () => {
    expect(scrub("connect failed for postgresql://u:secret@host/db right now")).toBe(
      "connect failed for <connection string> right now",
    );
  });
});
