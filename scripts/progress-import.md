# Progress import production write gate

Production import and rollback apply require both:

- `EGGHEAD_PROGRESS_IMPORT_PRODUCTION_APPROVED=true`;
- `--confirm-database <name>` matching the connection's `SELECT DATABASE()` result.

Dry runs remain read-only. Beta still uses its existing read approval and `EGGHEAD_PROGRESS_IMPORT_APPLY_APPROVED=true` write approval.

## Canary, undo, re-apply

Create a finished full-file dry-run receipt against the target first. Apply binds that receipt to the export hash and salted connection identity, including the branch-specific database user.

```sh
pnpm progress:import --source export.jsonl --receipt dry-run.json
pnpm progress:import --source export.jsonl --apply \
  --confirm-database <name> --expect-dry-run dry-run.json \
  --cursor canary.cursor.json --max-users 50 \
  --max-rows-per-transaction 100 --pause-ms 250 --receipt canary.json
pnpm progress:import:rollback --run <runId> --apply \
  --confirm-database <name> --manifest canary.cursor.json.manifest.jsonl
```

`--max-users 50` caps source users, not just matched users. The manifest contains only users whose progress was planned for writing within that cap. Rollback uses the manifest plus the run's stamps and leaves learner edits alone, counted as `changedSinceImport`.

After proving rollback, re-apply with a **new cursor and manifest**, using the same bound dry-run receipt. Keep the first canary's artifacts. Continuing after the re-applied canary uses that re-apply cursor, which starts after its last Rails user ID. A new `--max-users` cap applies to that invocation, not the lifetime of the cursor.

`--pause-ms` defaults to 0 and sleeps between import transactions, including batch boundaries. Transaction logs on stderr show duration and row count. Choose transaction size and pause from observed live latency; these example values are not a latency guarantee.

## Inserts only

Production apply refuses a bound receipt unless these counts are present and zero: `toUpdate`, `keptCbCompleted`, `keptCbNewer`, `keptFieldsNotObject`, `collapsedDuplicates`, `unmatchedEmailConflict`, and `unmatchedSharedEmail`.

Planning stops on existing progress. The only resume exception is an unchanged insert stamped by the same run, with matching Rails user, completion time and import timestamp. A production transaction emits plain `INSERT`, never an upsert or update. In a first import, a duplicate key or unexpected stamped-row count rolls back that transaction and stops the import. Earlier committed transactions remain committed; their users remain in the write-ahead manifest. A partial batch can resume using the same cursor and run ID.

This is the rule for the first import. A later one finds the first one's rows, so it needs `--top-up`.

## Second and later imports

`--top-up` only adds missing rows. It never changes one that already exists, and it needs no other approval than the first import did.

```sh
pnpm progress:import --source export-2.jsonl --top-up \
  --would-update-out top-up-dry.would-update.jsonl --receipt top-up-dry.json
pnpm progress:import --source export-2.jsonl --top-up --apply \
  --confirm-database <name> --expect-dry-run top-up-dry.json \
  --would-update-out top-up.would-update.jsonl \
  --cursor top-up.cursor.json --pause-ms 250 --receipt top-up.json
```

Use a new export and a new cursor. Give `--top-up` both times: apply refuses a dry run made without it, and a first import refuses one made with it. `--top-up` doesn't work with `--user`.

**Existing rows stay as they are.** The receipt counts why:

| Count                 | The existing row                                              |
| --------------------- | ------------------------------------------------------------- |
| `keptCbCompleted`     | is completed. The first import's rows are here.               |
| `keptCbNewer`         | was taken back by the member after the completion on Rails.   |
| `keptFieldsNotObject` | has `fields` that isn't an object.                            |
| `topUp.wouldUpdate`   | has no completion date, and a first import would have set it. |

Rows counted in `topUp.wouldUpdate` don't stop the import. Each is a line in the `--would-update-out` file, with the run, the Rails user id and the resource id. That file is private (mode 0600). A new run needs a new file. A resume adds to its own, and can list the rows of the batch it repeats a second time.

**These must still be 0:** `toUpdate`, `collapsedDuplicates`, `unmatchedEmailConflict` and `unmatchedSharedEmail`. A missing count is refused too.

**When a member finishes a lesson while the import runs,** the row can appear between the read and the insert. The transaction rolls back, the import reads its rows again and tries it once more without that row. `topUp.appearedDuringRun` counts these; each is also in one of the counts above. If the second try meets another new row, the import stops. Run the same apply command again: it continues from the cursor and keeps the member's row.

**Comparing the apply with the dry run:**

- Without a resume, compare the sum of `toInsert`, the three kept counts and `topUp.wouldUpdate`. Rows can move from `toInsert` to the others when a member finishes a lesson in between. Don't add `appearedDuringRun`: those rows are already counted. The sum itself can change too, for example when an account was created or deleted in between.
- After a resume, the receipt covers only what that process handled. For the whole run, count the rows stamped with its id. A rollback without `--apply` changes nothing and shows them: `insertedRows`, plus `changedSinceImport` for the ones a member has changed since.

```sh
pnpm progress:import:rollback --run <runId> --manifest top-up.cursor.json.manifest.jsonl
```

**Rollback** is the same command as before, with this run's id and manifest. It removes only the rows this run added.

## SQL and side effects

`apps/web/src/progress/import.ts` and `import-rollback.ts` write only `egghead_ResourceProgress`. They read users, content catalog tables, progress and database metadata. `import-db.ts` opens the connection, sets UTC and reads the server database name. The two CLI entrypoints write local receipts, cursors and manifests. No path calls Inngest, mail delivery or certificate code.

Check that boundary with:

```sh
rg -n 'INSERT INTO|UPDATE egghead_|DELETE FROM|JOIN |FROM ' \
  apps/web/src/progress/import{,-rollback,-catalog,-db}.ts
rg -ni 'inngest|sendMail|sendEmail|certificate|fetch\(' \
  apps/web/src/progress/import{,-rollback,-catalog,-db,-cli,-source}.ts \
  scripts/progress-import{,-rollback}.ts
```

The second search must return no matches.

## Fixture proof

```sh
pnpm exec tsx --tsconfig apps/web/tsconfig.json scripts/progress-import-fixture-proof.ts
pnpm progress:import:test
pnpm check
```

The explicit fixture runner leases only the fixture admin credential in-process. It accepts no database URL argument, requires zero database triggers, uses synthetic rows in the existing schema, proves a 50-user canary from 51 source users, checks the exact manifest, rolls back 50, re-applies 50, checks conflicts and same-run resume, and cleans up only its own synthetic rows. Do not run other fixture writers alongside it.
