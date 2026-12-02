import { z } from "zod";
import { policyTables, userColumns, type Column, type Change } from "./erasure-cb-model";
import { queryRows, type Db } from "./erasure-cb-store";
import { refuse } from "./erasure-cb-evidence";
const relationColumns = new Set([
  "id",
  "hmac",
  ...userColumns,
  "organizationMembershipId",
  "createdByOrganizationMembershipId",
  "merchantCustomerId",
  "merchantChargeId",
  "merchantSubscriptionId",
  "merchantSessionId",
  "purchaseId",
  "organizationId",
]);
export async function lookupIndexes(db: Db, columns: Column[]) {
  const indexes = await queryRows(
    db,
    "SELECT TABLE_NAME t,COLUMN_NAME c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND SEQ_IN_INDEX=1",
  );
  const sizes = await queryRows(
    db,
    "SELECT TABLE_NAME t,TABLE_ROWS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()",
  );
  return columns
    .filter(
      (column) =>
        policyTables.has(column.table) &&
        relationColumns.has(column.column) &&
        !indexes.some((row) => row["t"] === column.table && row["c"] === column.column),
    )
    .map((column) => ({
      table: column.table,
      column: column.column,
      estimatedRows: sizes.find((row) => row["t"] === column.table)?.["n"] ?? null,
      estimate: "information_schema.TABLES.TABLE_ROWS (approximate)",
    }));
}
export async function foreignKeys(db: Db) {
  return (
    await queryRows(
      db,
      "SELECT TABLE_NAME child,REFERENCED_TABLE_NAME parent,CONSTRAINT_NAME constraintName,DELETE_RULE deleteRule,UPDATE_RULE updateRule FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() OR UNIQUE_CONSTRAINT_SCHEMA=DATABASE()",
    )
  ).flatMap((row) =>
    typeof row["child"] === "string" && typeof row["parent"] === "string"
      ? [
          {
            child: row["child"],
            parent: row["parent"],
            constraintName: z.string().parse(row["constraintName"]),
            deleteRule: z.string().parse(row["deleteRule"]),
            updateRule: z.string().parse(row["updateRule"]),
          },
        ]
      : [],
  );
}
// Deleting/unlinking children precedes deleting their parents. Fail closed on cycles;
// never disable FK checks. Non-delete parent updates do not require deleting a child.
export function orderChanges(changes: Change[], edges: { child: string; parent: string }[]) {
  const pending = new Set(changes.map((change) => change.table)),
    order: string[] = [];
  while (pending.size) {
    const ready = [...pending]
      .filter(
        (table) =>
          !edges.some(
            (edge) =>
              edge.parent === table &&
              edge.child !== table &&
              pending.has(edge.child) &&
              changes.some((change) => change.table === table && change.set === null),
          ),
      )
      .toSorted(
        (a, b) => Number(a === "egghead_User") - Number(b === "egghead_User") || a.localeCompare(b),
      );
    if (!ready.length) refuse("FOREIGN_KEY_DEPENDENCY_CYCLE");
    for (const table of ready) {
      pending.delete(table);
      order.push(table);
    }
  }
  return changes.toSorted((a, b) => order.indexOf(a.table) - order.indexOf(b.table));
}
