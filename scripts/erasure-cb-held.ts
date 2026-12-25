// Did the pass change a person it was meant to leave alone?
//
// With the writers on, a held person's rows can change during a run for good
// reasons: a renewal, a sign-out, a grant ending. So a difference alone isn't a
// fault. This decides from the pass's own record of the statements it sent. It
// never guesses from which columns moved.
//
//   - No statement was ever sent for the row: the pass can't have changed it.
//     (checkCascades refuses any plan whose tables have cascading keys.)
//   - The row is in a committed change: it must be exactly as the pass left it.
//   - The row is in a change that was rolled back: if it now shows that change,
//     the rollback can't be trusted. If it doesn't, someone else changed it.
//
// A transaction whose end is unknown never gets this far. It stops the run, and
// the later scan finds out how it ended before it compares anyone.
import { isDeepStrictEqual } from "node:util";
import type { Change, Column, Row, Snapshot } from "./erasure-cb-model";
import { rowDigest } from "./erasure-cb-reads";
import { sameWrittenValue } from "./erasure-cb-store";

const matches = (change: Change, table: string, row: Row) =>
  change.table === table &&
  Object.entries(change.key).every(([column, value]) => row[column] === value);

const sameRow = (left: Row, right: Row) =>
  Object.keys({ ...left, ...right }).every(
    (column) =>
      isDeepStrictEqual(left[column], right[column]) ||
      sameWrittenValue(column, left[column], right[column] ?? null),
  );

/** The row now looks as this rolled-back statement would have left it. */
function showsChange(change: Change, now: Row | undefined): boolean {
  // The rows compared are the person's own. A row the statement would have moved
  // to someone else is missing here, just as a deleted one is.
  if (!now) return true;
  if (change.set === null) return false;
  return Object.entries(change.set).some(
    ([column, value]) =>
      !sameWrittenValue(column, change.before[column], value) &&
      sameWrittenValue(column, now[column], value),
  );
}

export type HeldChanges = {
  /** Tables where the pass is, or might be, the cause. Any entry stops the run. */
  pass: string[];
  /** Tables something else changed. */
  others: string[];
};

export function heldChanges(input: {
  columns: Column[];
  /** The person's own rows as first read, with every committed change applied. */
  expected: Snapshot;
  /** The person's own rows now. */
  now: Snapshot;
  committed: Change[];
  /** Every change sent in a transaction that was then rolled back. */
  undone: Change[];
}): HeldChanges {
  const pass = new Set<string>(),
    others = new Set<string>();
  for (const table of new Set([...Object.keys(input.expected), ...Object.keys(input.now)])) {
    const keys = input.columns
      .filter((column) => column.table === table && column.primary)
      .map((column) => column.column);
    const keyOf = (row: Row) =>
      keys.length ? JSON.stringify(keys.map((key) => row[key] ?? null)) : rowDigest(row);
    const expected = new Map((input.expected[table] ?? []).map((row) => [keyOf(row), row]));
    const now = new Map((input.now[table] ?? []).map((row) => [keyOf(row), row]));
    for (const key of new Set([...expected.keys(), ...now.keys()])) {
      const was = expected.get(key),
        is = now.get(key);
      const row = was ?? is;
      if (!row || (was && is && sameRow(was, is))) continue;
      const ours =
        input.committed.some((change) => matches(change, table, row)) ||
        input.undone.some((change) => matches(change, table, row) && showsChange(change, is));
      (ours ? pass : others).add(table);
    }
  }
  return { pass: [...pass].toSorted(), others: [...others].toSorted() };
}
