import mysql from "mysql2/promise";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { performance } from "node:perf_hooks";
import { refuse } from "./erasure-cb-evidence";
import { policyTables, scalar, type Change, type Column, type Row } from "./erasure-cb-model";

const dbRow = z.record(z.string(), scalar);
const resultRows = z.tuple([z.array(dbRow), z.unknown()]);
const metadataRow = z.object({
  table: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  column: z.string().regex(/^[A-Za-z0-9_]+$/),
  dataType: z.string(),
  primary: z.number(),
});
const metadataRows = z.tuple([z.array(metadataRow), z.unknown()]);
export type Db = mysql.Connection;
export function identifier(name: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error("unsafe identifier");
  return `\`${name}\``;
}
export async function connect(
  raw: string,
  mode: "read-only" | "read-write" = "read-write",
): Promise<Db> {
  const url = new URL(raw);
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    !url.hostname.endsWith(".psdb.cloud")
  )
    throw new Error("unapproved MySQL TLS host");
  if (url.protocol !== "mysql:") throw new Error("expected MySQL URL");
  const db = await mysql.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    ...(url.hostname === "localhost" && process.env["ERASURE_MYSQL_FIXTURE_SOCKET"]
      ? { socketPath: process.env["ERASURE_MYSQL_FIXTURE_SOCKET"] }
      : {}),
    timezone: "Z",
    dateStrings: true,
    jsonStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    ...(url.hostname.endsWith(".psdb.cloud") ? { ssl: { rejectUnauthorized: true } } : {}),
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
export async function queryRows(
  db: Db,
  sql: string,
  values: CellValues = [],
  timeout = 5000,
): Promise<Row[]> {
  return resultRows.parse(await db.query({ sql, timeout }, values))[0];
}
type CellValues = (string | number | boolean | null)[];
export async function ignoredTables(db: Db): Promise<string[]> {
  return (
    await queryRows(
      db,
      "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME",
    )
  )
    .map((row) => z.string().parse(row["name"]))
    .filter((name) => !name.startsWith("egghead_"));
}
export async function inventory(db: Db): Promise<Column[]> {
  return metadataRows
    .parse(
      await db.query(
        `SELECT TABLE_NAME AS \`table\`, COLUMN_NAME AS \`column\`, DATA_TYPE AS dataType, (COLUMN_KEY = 'PRI') AS \`primary\` FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND LEFT(TABLE_NAME,8) = 'egghead_' ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      ),
    )[0]
    .filter((row) => row.table.startsWith("egghead_"))
    .map((r) => ({
      table: r.table,
      column: r.column,
      dataType: r.dataType,
      primary: r.primary === 1,
    }));
}
function sameWrittenValue(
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
        change.set === null ? params : [...Object.values(change.set), ...params],
      ),
    );
  if (result[0].affectedRows !== 1) throw new Error("affected row count drift");
}
