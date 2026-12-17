# Operations runbook: the commands the owner runs

Everything here runs from the repository root on the owner's machine or from GitHub Actions. Nothing here prints a
secret, and this file never holds one. The CSV import and the profile sync are operator actions, not post-deploy
steps: see [`scripts/README.md`](../scripts/README.md).

## Production migrations

Since 2026-12-16 every schema change ships as a generated migration file, and a workflow applies it after the merge.
Production was built with `drizzle-kit push` before that (the last by-hand change was the `tick_run` table, task 14),
so it needs a one-time **baseline** (below) before the workflow can run.

### The rule from now on

Change `db/schema.ts`, then generate the migration and commit it with the change:

```bash
npm run db:generate -- --name <what-changed>   # writes db/migrations/NNNN_<what-changed>.sql and meta/
```

`drizzle.config.ts` insists on a connection string even though `generate` never connects; if your shell and
`.env.local` have none, prefix the command with `STORAGE_DATABASE_URL_UNPOOLED=postgresql://unused@localhost/unused`.
Read the SQL before you commit: no `DROP` unless you meant one, and keep it additive (a new table, a new nullable
column), because Vercel deploys the same push while the workflow runs, and the old code must keep working on the new
schema. **Never run `npm run db:push` against production**: it changes the database without a row in the ledger
(`drizzle.__drizzle_migrations`), the next migration then collides with what push made, and push can drop a column
without asking. `db:push` stays for a throwaway local or preview branch.

### What runs

`.github/workflows/migrate-production.yml` runs `scripts/db/migrate.mjs` on every push to `main` that changes
`db/migrations/**`, the script, or `drizzle.config.ts`, and on demand: GitHub, **Actions**, **Migrate production
database**, **Run workflow**, pick a **mode**:

| Mode | What it does |
|---|---|
| `migrate` (default; every push) | Applies the migrations newer than the newest ledger row, in one transaction. Refuses a database that has tables but no ledger rows (production before its baseline). |
| `status` | Lists each migration as applied or pending and changes nothing. Before the baseline it also checks production against `0000`'s snapshot. |
| `baseline` | Once. Records `0000_baseline` in `drizzle.__drizzle_migrations` without running its SQL. Refuses if the ledger has rows, if `public` has no tables (run `migrate` then), or if production differs from `0000`'s snapshot in a table, column, column type, NOT NULL or enum value. |

The run summary (the job's **Summary** tab) repeats the output. The baseline row is the row drizzle itself would have
written: `hash` is the sha256 of `db/migrations/0000_baseline.sql` as read by drizzle-orm's `readMigrationFiles`, and
`created_at` is that entry's `when` in `db/migrations/meta/_journal.json` (1797421204351).
`__tests__/db-migrate-baseline.test.ts` checks both against drizzle's own function.

### The secret

One repository secret, `NEON_DIRECT_URL`: the **direct** (unpooled) connection string of the production branch. Set
it once without the value appearing on screen (`neon connection-string` prints the direct string unless you add
`--pooled`; `gh secret set` reads the pipe):

```bash
neon branches list --project-id withered-recipe-10297619   # names only: confirm the production branch is "main"
neon connection-string main --project-id withered-recipe-10297619 | gh secret set NEON_DIRECT_URL --repo dapperAuteur/witus-outbox
```

`withered-recipe-10297619` is the Outbox project id in the Neon project list the witus repo exported on 2026-10-20
(witus `plans/user-tasks/114-neon-autoscaling-before-2026-10-20.tsv`). No file here records the production branch's
name, so check it first: if the branch the Vercel Production environment uses is not called `main`, put its name in
place of `main`. If `neon` is signed in to another organization the command fails and sets nothing; run
`neon projects list` to see which projects it can reach.

### The baseline, once

1. Run the workflow with mode `status`. Expected: `Before: 0 row(s) in drizzle.__drizzle_migrations (table absent),
   10 table(s) in public, 1 migration(s) in the repo.` (more tables if production has some the schema does not know),
   then `pending  0000_baseline`, then `Baseline check against 0000's snapshot: 0 problem(s), N warning(s).` Warnings
   do not block (a named constraint the database lacks, a table the schema does not know); read them. A **problem**
   means production and `db/schema.ts` differ; stop and find out why before going on.
2. Run it with mode `baseline`. Expected: the same check, then `Recorded 0000_baseline as applied without running it:
   hash <64 hex characters>, created_at 1797421204351.`
3. Run it with mode `status` again. Expected: `applied  0000_baseline  (when 1797421204351, ledger row matches its
   hash)` and nothing pending.

The push that merges the baseline itself runs mode `migrate` and **fails** with `... no rows in
drizzle.__drizzle_migrations. Refusing to run 0000 ...` if the baseline has not been recorded yet. That red run is the
guard doing its job; do steps 1 to 3 and the next push runs green.

### By hand from the laptop (the fallback)

Same script, same guards. The string lives only in this shell, never in a file or on screen:

```bash
cd /Users/bam/Code_NOiCloud/ai-builds/claude/witus-outbox
git switch main && git pull --ff-only
read -rs STORAGE_DATABASE_URL_UNPOOLED && export STORAGE_DATABASE_URL_UNPOOLED
#   paste the direct string, press Enter (nothing is shown). Get it from the Neon console:
#   the Outbox project, the production branch, Connect, connection pooling off, copy. Or put it on
#   the clipboard without printing it:
#   neon connection-string main --project-id withered-recipe-10297619 | pbcopy
npm run db:migrate:status                 # same output as mode status
node scripts/db/migrate.mjs baseline      # once, only if status says so
npm run db:migrate                        # apply pending migrations
unset STORAGE_DATABASE_URL_UNPOOLED
```

The script never loads `.env.local`, so it targets only the string in that shell, and it never prints a connection
string. Expected output is the same as the workflow's, line for line. A run with nothing pending prints
`Applied 0 migration(s)`.

### A new or empty database

A fresh Neon branch (a preview branch from the empty template, a new dev branch) gets the whole schema from the
migration files: `npm run db:migrate` with that branch's direct string in the shell, as above. It runs `0000` and every
later file and records each one, so the branch can take later migrations the same way.
