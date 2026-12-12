# Fresh erasure read indexes

This is a schema-declaration and reviewed-DDL input change. The thirteen indexes are not represented as deployed. No production DDL is run by this packet.

## Owned schema paths

The published `@coursebuilder/adapter-drizzle@3.1.3` supplies the CourseBuilder tables. Do not modify its installed code. Both apps use Drizzle ORM 0.36.0. The pure `@egghead/core/erasure-read-indexes` inventory lists the thirteen full-column indexes on eight unprefixed table names.

Each app's `src/db/mysql-table.ts` wraps its table creator with its app-local typed `withErasureIndexes` adapter. This retains published columns, constraints and indexes, fails closed on a missing indexed column, and adds the shared declarations to every matching table. The builder's owned Invite factory and relation factory use this same creator. Web also exports its declaration of the existing Invite table, including its deployed columns; otherwise a broad web schema diff could omit the table and both of its indexes. Web's existing subscription lifecycle-index wrapper stays in place and retains its indexes.

- `apps/web/drizzle.config.ts` loads `apps/web/src/db/schema.ts`. Its existing guard restricts schema tools to local Docker. It has no committed generated-migration path.
- `apps/builder-egghead/drizzle.config.ts` loads `apps/builder-egghead/src/db/schema.ts`, uses its existing app prefix and declares `src/db/generated` as output. `db:generate` and `db:push` in the builder package consume this entrypoint. No generated builder migrations are tracked.
- The separately owned grant, renewal and shadow SQL migrations create their own tables. They do not declare or replace these eight tables.
- `scripts/sql/erasure-read-indexes.sql` is the exact thirteen-ADD input, grouped into eight ALTER statements. It has no automatic production executor. The companion revert file drops only these named indexes and likewise requires separate approval.

The two app adapters intentionally stay local to their own ORM boundary; the inventory has no Drizzle or Effect dependency. No new dependency or workspace CourseBuilder package is introduced.

This packet covers these thirteen index declarations. It does not certify an arbitrary broad schema push or unrelated pre-existing schema drift. Remote changes must use the reviewed ADD-only deployment diff, not an uninspected push.

## Live capture versus approved target

`apps/builder-egghead/test/fixtures/live-schema.sql` remains the last operator-captured live schema, unchanged. Calling an unapplied schema live would conceal deployment drift.

The dedicated indexed native fixture loads that capture, then opts into the reviewed index SQL through `scripts/fixtures/erasure-cb/read-indexes.ts`. The helper checks all eight statements against the shared thirteen-index inventory before executing them locally. This fixture captures and accepts the indexed target in a complete CLI dry run, then removes exactly those thirteen indexes, restoring the undeployed layout. It verifies that the new schema pin refuses the old layout with `SCHEMA_MISMATCH`. Existing native and shared-dry regressions retain their original unindexed fixture; they are not silently rerouted through indexes.

A real deployment needs a new operator live capture, zero-drift readback and a new dry receipt/sealed plan. Old approval artifacts must not be relabeled or reused. Schema, source, authority, expiry, returned/paid/activity protections and existing read/transaction budgets are unchanged.

## Access-path evidence

The native test seeds 1,000 synthetic rows in each affected table. For all thirteen predicates it calls the production `readAccess` and `pageSql`, asserts the named secondary index rather than a physical-window fallback, verifies EXPLAIN ref/range access, and fetches the single matching row. It repeats the plan and actual read with FOR UPDATE inside a rolled-back local transaction. The proof does not claim measured production latency.

Existing tests specifically about unindexed scans retain their original operator-live fixture. Their fallback and unrelated-row lock protections remain exercised. The indexed test opts in independently, so future integration of the shared-unindexed dry-read packet keeps its intended coverage.

## Deployment and reversal ownership

Piston owns review and merge. Lockjaw alone owns the approved production development-branch/deploy-request operation, actual provider diff and estimate, eligible revert window, live schema capture, zero-drift readback and fresh dry plan. No production access is needed by the code lane.

The thirteen indexes add copy/storage/write-maintenance work. The proposal's table sizes and duration estimates are planning observations, not a measured deploy duration. Within an eligible provider revert window, use the separately approved request revert. Otherwise the index-only DROP file is a new reviewed schema request. Removing these indexes restores expensive fresh reads; fail-closed timeout holds must remain in place.
