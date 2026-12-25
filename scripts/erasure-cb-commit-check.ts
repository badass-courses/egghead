// The last look before COMMIT, on a second connection.
//
// The writers stay on while the pass runs, so one can add a row about a person
// after the pass has read them. The pass's own connection can't see that row:
// its reads all come from the moment its transaction started. This connection is
// read-only and holds no transaction, so each of its reads sees what is
// committed right then. It takes no locks and never waits on the pass's.
// Tables are read one after another, so a row added to a table after its own
// read here isn't seen. The final scan has to find that one.
//
// It can only hold a person. It never permits a delete the pass wouldn't make.
import { ErasureError, errorCode, refuse } from "./erasure-cb-evidence";
import type { Snapshot } from "./erasure-cb-model";
import { rowDigest } from "./erasure-cb-reads";
import { isReadBudgetError, queryRows, type Db } from "./erasure-cb-store";

/** Isolation levels whose plain reads return only committed rows. */
const COMMITTED_READS = new Set(["READ-COMMITTED", "REPEATABLE-READ"]);
const SESSION_UNSAFE = "COMMIT_CHECK_SESSION_UNSAFE";

/** Each of these holds one person. Nothing about them was committed. */
export const commitCheckHolds = [
  "ROWS_CHANGED_BEFORE_COMMIT",
  "COMMIT_CHECK_TIMEOUT",
  "COMMIT_CHECK_FAILED",
  "COMMIT_CHECK_UNAVAILABLE",
] as const;

const digest = (snapshot: Snapshot, table: string) =>
  (snapshot[table] ?? []).map(rowDigest).toSorted().join();
/** Names every table whose rows differ, whatever order they were read in. */
export function changedTables(left: Snapshot, right: Snapshot): string[] {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((table) => digest(left, table) !== digest(right, table))
    .toSorted();
}

async function assertCommittedReads(db: Db) {
  const session = (
    await queryRows(
      db,
      "SELECT @@session.transaction_isolation AS isolation, @@session.autocommit AS autocommit",
    )
  )[0];
  const isolation = session?.["isolation"];
  if (
    typeof isolation !== "string" ||
    !COMMITTED_READS.has(isolation) ||
    Number(session?.["autocommit"]) !== 1
  )
    refuse(SESSION_UNSAFE);
}

export function createCommitCheck(open: () => Promise<Db>) {
  let db: Db | null = null;
  const discard = () => {
    db?.destroy();
    db = null;
  };
  const usable = async (connection: Db) => {
    try {
      // One connection serves the whole run. Whatever the last person's reads
      // left open ends here, so none of it can be shown for the next one.
      await connection.query({ sql: "ROLLBACK", timeout: 5000 });
      await assertCommittedReads(connection);
      return true;
    } catch (error) {
      // The wrong kind of session is a setup fault for everyone, so the run stops.
      if (errorCode(error) === SESSION_UNSAFE) throw error;
      return false;
    }
  };
  return {
    /** Run before the transaction starts, so opening never spends its budget. */
    ready: async () => {
      if (db && (await usable(db))) return;
      discard();
      db = await open().catch(() => null);
      if (db && (await usable(db))) return;
      discard();
      refuse("COMMIT_CHECK_UNAVAILABLE");
    },
    /** Reads the person again and names the tables that differ from the locked rows. */
    compare: async (
      locked: Snapshot,
      read: (db: Db) => Promise<Snapshot>,
      onFailure: (cause: string) => Promise<void>,
    ): Promise<string[]> => {
      if (!db) refuse("COMMIT_CHECK_UNAVAILABLE");
      let committed: Snapshot;
      try {
        committed = await read(db);
      } catch (error) {
        // Its own codes: a timeout here says nothing about the pass's connection,
        // which is alive and still has to roll back.
        discard();
        await onFailure(errorCode(error));
        throw new ErasureError(
          isReadBudgetError(error) ? "COMMIT_CHECK_TIMEOUT" : "COMMIT_CHECK_FAILED",
        );
      }
      return changedTables(locked, committed);
    },
    close: async () => {
      await db?.end().catch(() => undefined);
      db = null;
    },
  };
}
