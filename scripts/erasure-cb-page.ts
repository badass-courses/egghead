import { z } from "zod";
import { identifier, queryRows, deadlineTimeout, type Db } from "./erasure-cb-store";
import { refuse } from "./erasure-cb-evidence";
import type { Cell } from "./erasure-cb-model";

export const READ_PAGE_SIZE = 250;
/** Only for the unlocked scan of whole tables. Most of its time is the way to the database. */
export const SCAN_PAGE_SIZE = 1000;
/**
 * The size of the scan's next page. It grows while pages come back fast and small, and
 * shrinks well before one gets near the read timeout, which would hold everybody. It only
 * knows the page before, so the largest size also has to be safe for rows that are
 * suddenly much longer.
 */
export function nextScanPageSize(page: { size: number; ms: number; characters: number }) {
  if (page.ms > 1500 || page.characters > 4_000_000)
    return Math.max(READ_PAGE_SIZE, Math.floor(page.size / 2));
  if (page.ms < 500 && page.characters < 1_000_000) return Math.min(SCAN_PAGE_SIZE, page.size * 2);
  return page.size;
}
const indexRow = z.object({
  t: z.string(),
  name: z.string(),
  c: z.string().nullable(),
  seq: z.coerce.number().int().positive(),
  subpart: z.coerce.number().nullable(),
  direction: z.string().nullable(),
});
const layouts = new WeakMap<Db, Promise<z.infer<typeof indexRow>[]>>();
// Connection-local metadata, invalidated by each schema pin/capture; unknown tables refresh once.
export function invalidateReadAccess(db: Db) {
  layouts.delete(db);
}
export async function readAccess(
  db: Db,
  table: string,
  primary: string[],
  filter?: string,
  deadlineAt?: number,
) {
  const cached = layouts.get(db);
  const load = () =>
    queryRows(
      db,
      "SELECT TABLE_NAME t,INDEX_NAME name,COLUMN_NAME c,SEQ_IN_INDEX seq,SUB_PART subpart,COLLATION direction FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX",
      [],
      deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
      "metadata.read_indexes",
    ).then((rows) => z.array(indexRow).parse(rows));
  const pending = cached ?? load();
  layouts.set(db, pending);
  let rows = await pending;
  let primaryParts = rows
    .filter((row) => row.t === table && row.name === "PRIMARY")
    .toSorted((a, b) => a.seq - b.seq);
  if (
    cached &&
    (!primaryParts.length ||
      primaryParts.length !== primary.length ||
      primaryParts.some((part) => part.c === null || !primary.includes(part.c)))
  ) {
    const refreshed = load();
    layouts.set(db, refreshed);
    rows = await refreshed;
    primaryParts = rows
      .filter((row) => row.t === table && row.name === "PRIMARY")
      .toSorted((a, b) => a.seq - b.seq);
  }
  if (
    !primaryParts.length ||
    primaryParts.some((part) => part.c === null || part.subpart !== null || part.direction !== "A")
  )
    refuse("PRIMARY_INDEX_LAYOUT_UNSUPPORTED");
  const physicalPrimary = primaryParts.map((part) => z.string().parse(part.c));
  if (
    physicalPrimary.length !== primary.length ||
    physicalPrimary.some((key) => !primary.includes(key))
  )
    refuse("PRIMARY_INDEX_LAYOUT_DRIFT");
  const column = /^`([A-Za-z0-9_]+)` IN \((?:\?,)*\?\)$/.exec(filter ?? "")?.[1];
  if (!filter)
    return { index: "PRIMARY", primary: physicalPrimary, order: physicalPrimary, windowed: false };
  const candidates = [
    ...new Set(
      rows
        .filter((row) => row.t === table && row.seq === 1 && row.c === column)
        .map((row) => row.name),
    ),
  ]
    .map((name) =>
      rows.filter((row) => row.t === table && row.name === name).toSorted((a, b) => a.seq - b.seq),
    )
    .filter((parts) =>
      parts.every((part) => part.c !== null && part.subpart === null && part.direction === "A"),
    )
    .toSorted((a, b) => a.length - b.length);
  const parts = candidates[0];
  const first = parts?.[0];
  // InnoDB secondary ordering includes the complete primary key after the explicit index columns.
  if (parts && first)
    return {
      index: first.name,
      primary: physicalPrimary,
      order: [...new Set([...parts.map((part) => z.string().parse(part.c)), ...physicalPrimary])],
      windowed: false,
    };
  return { index: "PRIMARY", primary: physicalPrimary, order: physicalPrimary, windowed: true };
}
// Explicit lexicographic ranges, including NULL-first secondary columns. Tuple comparison
// can leave MySQL scanning the first composite-key component again on every page.
export function afterKey(order: string[], cursor: Cell[] | null) {
  const values: Cell[] = [];
  if (!cursor) return { where: "1=1", values };
  if (cursor.length !== order.length) refuse("PAGE_CURSOR_INVALID");
  const terms = order.map((key, index) => {
    const prefix = order.slice(0, index).map((part, before) => {
      values.push(cursor[before] ?? null);
      return `${identifier(part)} <=> ?`;
    });
    const value = cursor[index] ?? null;
    prefix.push(value === null ? `${identifier(key)} IS NOT NULL` : `${identifier(key)} > ?`);
    if (value !== null) values.push(value);
    return `(${prefix.join(" AND ")})`;
  });
  return { where: `(${terms.join(" OR ")})`, values };
}
export function pageSql(input: {
  table: string;
  select: string[];
  order: string[];
  index: string;
  where: string;
  lock?: boolean;
  pageSize?: number;
  /** A page of the unlocked full scan can be larger. */
  scan?: boolean;
}) {
  const pageSize = input.pageSize ?? READ_PAGE_SIZE;
  const most = input.scan && !input.lock ? SCAN_PAGE_SIZE : READ_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > most)
    refuse("INVALID_READ_PAGE_SIZE");
  return `SELECT ${input.select.join(",")} FROM ${identifier(input.table)} FORCE INDEX (${identifier(input.index)}) WHERE ${input.where} ORDER BY ${input.order.map(identifier).join(",")} LIMIT ${pageSize}${input.lock ? " FOR UPDATE" : ""}`;
}
