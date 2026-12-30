import mysql from "mysql2/promise";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { performance } from "node:perf_hooks";
import { refuse, ReadTimeoutError } from "./erasure-cb-evidence";
import { sequence } from "./erasure-cb-sequence";
import {
  policyTables,
  scalar,
  isOwnedTable,
  retainedWriterPolicies,
  type Change,
  type Column,
  type Row,
  type Cell,
} from "./erasure-cb-model";

const dbRow = z.record(z.string(), scalar);
const resultRows = z.tuple([z.array(dbRow), z.unknown()]);
const metadataRow = z.object({
  table: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  column: z.string().regex(/^[A-Za-z0-9_]+$/),
  dataType: z.string(),
  primary: z.number(),
});
export type Db = mysql.Connection;
export function identifier(name: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error("unsafe identifier");
  return `\`${name}\``;
}
export async function connect(
  raw: string,
  mode: "read-only" | "read-write" = "read-write",
  factory: (options: mysql.ConnectionOptions) => Promise<Db> = mysql.createConnection,
): Promise<Db> {
  const url = new URL(raw);
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    !url.hostname.endsWith(".psdb.cloud")
  )
    throw new Error("unapproved MySQL TLS host");
  if (url.protocol !== "mysql:") throw new Error("expected MySQL URL");
  const db = await factory({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    timezone: "Z",
    dateStrings: true,
    jsonStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    ...(url.hostname.endsWith(".psdb.cloud")
      ? { ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" } }
      : {}),
  });
  try {
    await db.query("SET time_zone = '+00:00'");
    if (mode === "read-only") await db.query("SET SESSION TRANSACTION READ ONLY");
    return db;
  } catch (error) {
    await db.end().catch(() => undefined);
    throw error;
  }
}
export function deadlineTimeout(deadlineAt: number | undefined, code: string): number {
  if (deadlineAt === undefined) return 5000;
  const remaining = deadlineAt - performance.now();
  if (remaining <= 0) refuse(code);
  return Math.max(1, Math.min(5000, Math.floor(remaining)));
}
/** The time on the database's clock, the one that dates its rows. */
export async function databaseTime(db: Db): Promise<string> {
  // Never `AS now`: PlanetScale reserves that word and refuses the statement, MySQL doesn't.
  const [row] = await queryRows(db, "SELECT UTC_TIMESTAMP(3) AS databaseNow", [], 5000);
  const at = row?.["databaseNow"];
  return typeof at === "string" ? at : refuse("DATABASE_TIME_UNREADABLE");
}
export async function queryRows(
  db: Db,
  sql: string,
  values: CellValues = [],
  timeout = 5000,
  queryName = readQueryName(sql),
): Promise<Row[]> {
  try {
    return resultRows.parse(await db.query({ sql, timeout }, sqlParams(values)))[0];
  } catch (error) {
    if (isReadBudgetError(error)) {
      // mysql2's client timer need not cancel the server query. Do not queue QUIT
      // behind a blocked read; discard this connection before a hold/reconnect.
      db.destroy();
      throw new ReadTimeoutError(queryName);
    }
    throw error;
  }
}
function readQueryName(sql: string): string {
  const operation = /^\s*(SELECT|SHOW)/i.exec(sql)?.[1]?.toLowerCase() ?? "read";
  const table = /(?:FROM|SHOW CREATE TABLE)\s+`?([A-Za-z0-9_.]+)/i.exec(sql)?.[1] ?? "constant";
  const column = /WHERE\s+`?([A-Za-z0-9_]+)`?\s*(?:IN|IS|=|<=>|>|<)/i.exec(sql)?.[1] ?? "page";
  return `${operation}.${table}.${column}`;
}
type CellValues = Cell[];
function sqlParams(values: CellValues) {
  return values.map((value) => {
    if (typeof value === "object" && value !== null) refuse("BINARY_PARAMETER_UNSUPPORTED");
    return value;
  });
}
export function isReadBudgetError(error: unknown) {
  return (
    error instanceof ReadTimeoutError ||
    (error instanceof Error &&
      ("code" in error
        ? [
            "TRANSACTION_READ_BUDGET_EXCEEDED",
            "TRANSACTION_READBACK_BUDGET_EXCEEDED",
            "PROTOCOL_SEQUENCE_TIMEOUT",
            "IO_PROTOCOL_SEQUENCE_TIMEOUT",
            "ETIMEDOUT",
            "ER_QUERY_TIMEOUT",
          ].includes(String(error.code))
        : false))
  );
}
export const PRIMARY_KEY_BATCH_SIZE = 100;
// Only schema-confirmed complete primary keys. Null/missing or duplicate keys never become a wider predicate.
export function primaryKeyBatches(columns: Column[], table: string, rows: Row[]) {
  const keys = columns
    .filter((column) => column.table === table && column.primary)
    .map((column) => column.column);
  if (!keys.length) refuse("TABLE_PRIMARY_KEY_MISSING");
  if (rows.some((row) => keys.some((key) => row[key] === null || row[key] === undefined)))
    refuse("PRIMARY_KEY_VALUE_MISSING");
  if (new Set(rows.map((row) => JSON.stringify(keys.map((key) => row[key])))).size !== rows.length)
    refuse("DUPLICATE_PRIMARY_KEY");
  return Array.from({ length: Math.ceil(rows.length / PRIMARY_KEY_BATCH_SIZE) }, (_, index) => {
    const chunk = rows.slice(index * PRIMARY_KEY_BATCH_SIZE, (index + 1) * PRIMARY_KEY_BATCH_SIZE);
    const left =
      keys.length === 1 ? keys.map(identifier).join("") : `(${keys.map(identifier).join(",")})`;
    const placeholders = chunk
      .map(() => (keys.length === 1 ? "?" : `(${keys.map(() => "?").join(",")})`))
      .join(",");
    const values: CellValues = chunk.flatMap((row) => keys.map((key) => row[key] ?? null));
    return { rows: chunk, where: `${left} IN (${placeholders})`, values };
  });
}
export type ChangeBatch =
  | { kind: "delete"; table: string; changes: Change[] }
  | { kind: "anonymize"; change: Change };
export function changeBatches(changes: Change[]): ChangeBatch[] {
  const batches: ChangeBatch[] = [];
  for (const change of changes) {
    const previous = batches.at(-1);
    if (change.set !== null) batches.push({ kind: "anonymize", change });
    else if (
      previous?.kind === "delete" &&
      previous.table === change.table &&
      previous.changes.length < PRIMARY_KEY_BATCH_SIZE
    )
      previous.changes.push(change);
    else batches.push({ kind: "delete", table: change.table, changes: [change] });
  }
  return batches;
}
export async function mutateBatch(
  db: Db,
  columns: Column[],
  batch: ChangeBatch,
  deadlineAt?: number,
) {
  if (batch.kind === "anonymize") return mutate(db, batch.change, deadlineAt);
  if (
    !policyTables.has(batch.table) ||
    !batch.changes.length ||
    batch.changes.length > PRIMARY_KEY_BATCH_SIZE ||
    batch.changes.some((change) => change.table !== batch.table || change.set !== null)
  )
    refuse("UNBOUNDED_MUTATION_REFUSED");
  await sequence(
    primaryKeyBatches(
      columns,
      batch.table,
      batch.changes.map((change) => change.key),
    ),
    async (keys) => {
      const result = z.tuple([z.object({ affectedRows: z.number() }), z.unknown()]).parse(
        await db.execute(
          {
            sql: `DELETE FROM ${identifier(batch.table)} WHERE ${keys.where} LIMIT ${PRIMARY_KEY_BATCH_SIZE}`,
            timeout: deadlineTimeout(deadlineAt, "TRANSACTION_WRITE_BUDGET_EXCEEDED"),
          },
          sqlParams(keys.values),
        ),
      );
      if (result[0].affectedRows !== keys.rows.length) refuse("AFFECTED_ROW_COUNT_DRIFT");
    },
  );
}
export async function verifyBatch(
  db: Db,
  columns: Column[],
  batch: ChangeBatch,
  deadlineAt?: number,
) {
  if (batch.kind === "anonymize") return verifyChange(db, batch.change, deadlineAt);
  if (!batch.changes.length || batch.changes.length > PRIMARY_KEY_BATCH_SIZE)
    refuse("INVALID_READBACK_BATCH");
  await sequence(
    primaryKeyBatches(
      columns,
      batch.table,
      batch.changes.map((change) => change.key),
    ),
    async (keys) => {
      if (
        (
          await queryRows(
            db,
            `SELECT 1 AS present FROM ${identifier(batch.table)} WHERE ${keys.where}`,
            keys.values,
            deadlineTimeout(deadlineAt, "TRANSACTION_READBACK_BUDGET_EXCEEDED"),
          )
        ).length
      )
        refuse("DELETE_READBACK_FAILED");
    },
  );
}
export async function ignoredTables(db: Db): Promise<string[]> {
  return (
    await queryRows(
      db,
      "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME",
    )
  )
    .map((row) => z.string().parse(row["name"]))
    .filter((name) => !isOwnedTable(name));
}
export async function inventory(db: Db): Promise<Column[]> {
  return z
    .array(metadataRow)
    .parse(
      await queryRows(
        db,
        `SELECT TABLE_NAME AS \`table\`, COLUMN_NAME AS \`column\`, DATA_TYPE AS dataType, (COLUMN_KEY = 'PRI') AS \`primary\` FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND (LEFT(TABLE_NAME,8) = 'egghead_' OR TABLE_NAME IN (${[...retainedWriterPolicies].map(() => "?").join(",")})) ORDER BY TABLE_NAME, ORDINAL_POSITION`,
        [...retainedWriterPolicies.keys()],
        5000,
        "metadata.inventory",
      ),
    )
    .filter((row) => isOwnedTable(row.table))
    .map((r) => ({
      table: r.table,
      column: r.column,
      dataType: r.dataType,
      primary: r.primary === 1,
    }));
}
export function sameWrittenValue(
  column: string,
  actual: CellValues[number] | undefined,
  expected: CellValues[number],
): boolean {
  if (actual === expected) return true;
  if (
    !["fields", "payload", "metadata"].includes(column) ||
    typeof actual !== "string" ||
    typeof expected !== "string"
  )
    return false;
  try {
    const left: unknown = JSON.parse(actual),
      right: unknown = JSON.parse(expected);
    return isDeepStrictEqual(left, right);
  } catch {
    return false;
  }
}
export async function verifyChange(db: Db, change: Change, deadlineAt?: number): Promise<void> {
  const where = Object.keys(change.key)
    .map((k) => `${identifier(k)} <=> ?`)
    .join(" AND ");
  const readback = await queryRows(
    db,
    `SELECT * FROM ${identifier(change.table)} WHERE ${where}`,
    Object.values(change.key),
    deadlineTimeout(deadlineAt, "TRANSACTION_READBACK_BUDGET_EXCEEDED"),
  );
  if (change.set === null) {
    if (readback.length !== 0) throw new Error("delete readback failed");
    return;
  }
  const row = readback[0];
  if (
    readback.length !== 1 ||
    !row ||
    Object.entries(change.set).some(([k, v]) => !sameWrittenValue(k, row[k], v))
  )
    throw new Error("anonymization readback failed");
}
export async function mutate(db: Db, change: Change, deadlineAt?: number): Promise<void> {
  if (!policyTables.has(change.table) || Object.keys(change.key).length === 0)
    throw new Error("unbounded mutation refused");
  const where = Object.keys(change.key)
    .map((k) => `${identifier(k)} <=> ?`)
    .join(" AND ");
  const params = Object.values(change.key);
  if (change.set !== null && Object.keys(change.set).length === 0) return;
  const sql =
    change.set === null
      ? `DELETE FROM ${identifier(change.table)} WHERE ${where} LIMIT 1`
      : `UPDATE ${identifier(change.table)} SET ${Object.keys(change.set)
          .map((k) => `${identifier(k)} = ?`)
          .join(", ")} WHERE ${where} LIMIT 1`;
  const result = z
    .tuple([z.object({ affectedRows: z.number() }), z.unknown()])
    .parse(
      await db.execute(
        { sql, timeout: deadlineTimeout(deadlineAt, "TRANSACTION_WRITE_BUDGET_EXCEEDED") },
        sqlParams(change.set === null ? params : [...Object.values(change.set), ...params]),
      ),
    );
  if (result[0].affectedRows !== 1) throw new Error("affected row count drift");
}
