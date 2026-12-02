import mysql from "mysql2/promise";
import { z } from "zod";
import {
  policyTables,
  scalar,
  type Change,
  type Column,
  type Row,
  type Snapshot,
} from "./erasure-cb-model";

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
export async function connect(raw: string): Promise<Db> {
  const url = new URL(raw);
  if (url.protocol !== "mysql:") throw new Error("expected MySQL URL");
  return mysql.createConnection({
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
    ...(url.hostname.endsWith(".connect.psdb.cloud") ? { ssl: { rejectUnauthorized: true } } : {}),
  });
}
export async function queryRows(db: Db, sql: string, values: CellValues = []): Promise<Row[]> {
  return resultRows.parse(await db.query(sql, values))[0];
}
type CellValues = (string | number | boolean | null)[];
export async function inventory(db: Db): Promise<Column[]> {
  return metadataRows
    .parse(
      await db.query(
        `SELECT TABLE_NAME AS \`table\`, COLUMN_NAME AS \`column\`, DATA_TYPE AS dataType, (COLUMN_KEY = 'PRI') AS \`primary\` FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      ),
    )[0]
    .map((r) => ({
      table: r.table,
      column: r.column,
      dataType: r.dataType,
      primary: r.primary === 1,
    }));
}
export async function snapshot(db: Db, columns: Column[], lock = false): Promise<Snapshot> {
  const result: Snapshot = {};
  // mysql2 queues these on the single transaction connection in this deterministic order.
  await Promise.all(
    [...new Set(columns.map((c) => c.table))].toSorted().map(async (table) => {
      result[table] = await queryRows(
        db,
        `SELECT * FROM ${identifier(table)}${lock ? " FOR UPDATE" : ""}`,
      );
    }),
  );
  return result;
}
export async function verifyChange(db: Db, change: Change): Promise<void> {
  const where = Object.keys(change.key)
    .map((k) => `${identifier(k)} <=> ?`)
    .join(" AND ");
  const readback = await queryRows(
    db,
    `SELECT * FROM ${identifier(change.table)} WHERE ${where}`,
    Object.values(change.key),
  );
  if (change.set === null) {
    if (readback.length !== 0) throw new Error("delete readback failed");
    return;
  }
  const row = readback[0];
  if (readback.length !== 1 || !row || Object.entries(change.set).some(([k, v]) => row[k] !== v))
    throw new Error("anonymization readback failed");
}
export async function mutate(db: Db, change: Change): Promise<void> {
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
        sql,
        change.set === null ? params : [...Object.values(change.set), ...params],
      ),
    );
  if (result[0].affectedRows !== 1) throw new Error("affected row count drift");
}
