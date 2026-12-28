// Full-row undo images stay beside the private plan/cursor, never in receipts.
// `rails-access-delta-undo.ts` writes them back.
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { DeltaOp } from "./rails-access-delta";
import type { EggheadDatabase } from "./rails-access-delta-store";

type Connection = Pick<EggheadDatabase, "execute">;
/** A row as `SELECT *` gives it, with times as text. */
export type RowImage = Record<string, unknown>;
export const undoRowSchema = z.object({
  table: z.enum([
    "egghead_User",
    "egghead_Organization",
    "egghead_OrganizationMembership",
    "egghead_Entitlement",
  ]),
  id: z.string(),
  before: z.record(z.string(), z.unknown()).nullable(),
  afterSha256: z.string().optional(),
  /** Of a user as the import left them, without the columns a sign-in writes. Older cursors: none. */
  afterWithoutSignInSha256: z.string().optional(),
});
export type UndoRow = z.infer<typeof undoRowSchema>;
const ORDER = [
  "egghead_Entitlement",
  "egghead_OrganizationMembership",
  "egghead_Organization",
  "egghead_User",
];
/** A transaction has one connection. Preserve dependency order, not parallel promises. */
export function serial<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  return items.reduce((previous, item) => previous.then(() => run(item)), Promise.resolve());
}
function normalized(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString().replace("T", " ").replace(/Z$/, "");
  if (Array.isArray(value)) return value.map(normalized);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, normalized(item)]),
    );
  return value;
}
export function rowHash(row: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(normalized(row)))
    .digest("hex");
}
/** A sign-in by email link sets `emailVerified`, and MySQL then moves `updatedAt`. */
export function rowHashWithoutSignIn(row: RowImage) {
  const { emailVerified: _verified, updatedAt: _updated, ...rest } = row;
  return rowHash(rest);
}
export function rowKey(row: Pick<UndoRow, "table" | "id">) {
  return `${row.table}:${row.id}`;
}
function target(op: DeltaOp): Pick<UndoRow, "table" | "id"> {
  switch (op.kind) {
    case "user_create":
      return { table: "egghead_User", id: op.user.id };
    case "user_link":
    case "user_email_update":
      return { table: "egghead_User", id: op.userId };
    case "organization_create":
      return { table: "egghead_Organization", id: op.organization.id };
    case "membership_create":
    case "membership_update":
      return { table: "egghead_OrganizationMembership", id: op.membership.id };
    case "membership_revoke":
      return { table: "egghead_OrganizationMembership", id: op.membershipId };
    case "entitlement_grant":
    case "entitlement_extend":
    case "entitlement_update":
      return { table: "egghead_Entitlement", id: op.entitlement.id };
    case "entitlement_revoke":
    case "entitlement_expire":
      return { table: "egghead_Entitlement", id: op.entitlementId };
    default:
      throw new Error("Unknown delta operation");
  }
}
/** In table order, then id: every caller that locks takes the rows in the same order. */
export async function readRows(
  db: Connection,
  rows: readonly Pick<UndoRow, "table" | "id">[],
  lock = false,
) {
  const found = new Map<string, RowImage>();
  const chunks = ORDER.flatMap((table) => {
    const group = rows
      .filter((row) => row.table === table)
      .toSorted((one, other) => (one.id < other.id ? -1 : one.id > other.id ? 1 : 0));
    return Array.from({ length: Math.ceil(group.length / 500) }, (_, index) => ({
      table,
      ids: group.slice(index * 500, (index + 1) * 500),
    }));
  });
  await serial(chunks, async ({ table, ids }) => {
    const [result] = await db.execute(
      sql`SELECT * FROM ${sql.identifier(table)} WHERE id IN (${sql.join(
        ids.map((row) => sql`${row.id}`),
        sql`, `,
      )}) ${lock ? sql`FOR UPDATE` : sql``}`,
    );
    for (const row of z.array(z.record(z.string(), z.unknown())).parse(normalized(result)))
      found.set(`${table}:${String(row["id"])}`, row);
  });
  return found;
}
export async function captureUndo(db: Connection, ops: readonly DeltaOp[]): Promise<UndoRow[]> {
  const targets = new Map(
    ops.map((op) => {
      const row = target(op);
      return [`${row.table}:${row.id}`, row];
    }),
  );
  const found = await readRows(db, [...targets.values()]);
  return [...targets.values()].map((row) =>
    Object.assign({}, row, { before: found.get(`${row.table}:${row.id}`) ?? null }),
  );
}
/**
 * Lock and compare against the reviewed full row, not merely a projection. A row in the
 * journal may be in either state: a batch that ended between the journal and its commit
 * left it as it was before, and every write can be repeated.
 */
export async function checkUndoBaseline(db: Connection, rows: readonly UndoRow[]) {
  const found = await readRows(db, rows, true);
  for (const row of rows) {
    const now = rowHash(found.get(rowKey(row)) ?? null);
    if (now !== rowHash(row.before) && now !== row.afterSha256)
      throw new Error(`row changed since review: ${row.table}/${row.id}; replan`);
  }
}
export async function stampUndo(db: Connection, rows: readonly UndoRow[]): Promise<UndoRow[]> {
  const found = await readRows(db, rows);
  return rows.map((row) => {
    const now = found.get(rowKey(row)) ?? null;
    return Object.assign(
      {},
      row,
      { afterSha256: rowHash(now) },
      row.table === "egghead_User" && now !== null
        ? { afterWithoutSignInSha256: rowHashWithoutSignIn(now) }
        : {},
    );
  });
}
export function undoForOps(rows: readonly UndoRow[], ops: readonly DeltaOp[]) {
  const keys = new Set(
    ops.map((op) => {
      const row = target(op);
      return `${row.table}:${row.id}`;
    }),
  );
  const selected = rows.filter((row) => keys.has(`${row.table}:${row.id}`));
  if (
    selected.length !== keys.size ||
    new Set(selected.map((row) => `${row.table}:${row.id}`)).size !== keys.size
  )
    throw new Error("undo images do not cover the selected operations exactly; replan");
  return selected;
}
