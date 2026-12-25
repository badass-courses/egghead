import type { ResultSetHeader, RowDataPacket } from "mysql2";
import mysql from "mysql2/promise";

import {
  assertDatabaseUrlForRuntime,
  getEggheadMysqlPool,
  mysqlConnectionOptionsFromUrl,
} from "../db/local-docker";
import { sameMysqlTarget } from "../db/mysql-target";
import { getEggheadRuntime } from "../runtime";
import { WEB_PROJECT } from "../subscriptions/production";

/** All the SQL the progress login sends. Callers name a statement and never
 * pass SQL, so progress code cannot reach another table or delete a row.
 */
export const PROGRESS_READS = {
  row: `
    SELECT userId, resourceId, completedAt, fields
    FROM egghead_ResourceProgress
    WHERE userId = ?
      AND resourceId = ?
    LIMIT 1
  `,
  // `(?)` becomes one placeholder for each lesson.
  countCompleted: `
    SELECT COUNT(DISTINCT resourceId) AS completedCount
    FROM egghead_ResourceProgress
    WHERE userId = ?
      AND completedAt IS NOT NULL
      AND resourceId IN (?)
    FOR SHARE
  `,
};
export const PROGRESS_WRITES = {
  complete: `
    INSERT INTO egghead_ResourceProgress
      (userId, resourceId, completedAt, fields, createdAt, updatedAt)
    VALUES (?, ?, CURRENT_TIMESTAMP(3), CAST(? AS JSON), CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE
      completedAt = COALESCE(completedAt, VALUES(completedAt)),
      fields = JSON_MERGE_PATCH(COALESCE(fields, JSON_OBJECT()), VALUES(fields)),
      updatedAt = CURRENT_TIMESTAMP(3)
  `,
  // Leaves a row that is already there exactly as it is.
  completeIfNew: `
    INSERT INTO egghead_ResourceProgress
      (userId, resourceId, completedAt, fields, createdAt, updatedAt)
    VALUES (?, ?, CURRENT_TIMESTAMP(3), CAST(? AS JSON), CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE completedAt = completedAt
  `,
  uncomplete: `
    UPDATE egghead_ResourceProgress
    SET completedAt = NULL,
        fields = JSON_MERGE_PATCH(COALESCE(fields, JSON_OBJECT()), CAST(? AS JSON)),
        updatedAt = CURRENT_TIMESTAMP(3)
    WHERE userId = ?
      AND resourceId = ?
  `,
  review: `
    UPDATE egghead_ResourceProgress
    SET fields = JSON_MERGE_PATCH(COALESCE(fields, JSON_OBJECT()), CAST(? AS JSON)),
        updatedAt = CURRENT_TIMESTAMP(3)
    WHERE userId = ?
      AND resourceId = ?
      AND completedAt IS NOT NULL
  `,
};

export type ProgressTransaction = {
  read: (
    statement: keyof typeof PROGRESS_READS,
    values: readonly [userId: string, ...resourceIds: string[]],
  ) => Promise<RowDataPacket[]>;
  /** How many rows MySQL says it changed. */
  write: (statement: keyof typeof PROGRESS_WRITES, values: readonly string[]) => Promise<number>;
};

const OTHER_LOGINS = [
  "DATABASE_URL",
  "AUTH_DATABASE_URL",
  "GRANT_WRITER_DATABASE_URL",
  "RENEWAL_DATABASE_URL",
  "SUBSCRIPTION_WRITER_DATABASE_URL",
];

/** Production only, on the database the site reads, with a login nothing else uses. */
function writerOptions(env: NodeJS.ProcessEnv = process.env): mysql.PoolOptions {
  try {
    const raw = env["PROGRESS_WRITER_DATABASE_URL"] ?? "";
    const writer = new URL(raw);
    const reader = new URL(env["DATABASE_URL"] ?? "");
    const taken = OTHER_LOGINS.flatMap((name) => {
      const other = env[name];
      return other ? [new URL(other).username] : [];
    });
    if (
      assertDatabaseUrlForRuntime(raw).runtime !== "production" ||
      env["VERCEL_ENV"] !== "production" ||
      env["VERCEL_PROJECT_ID"] !== WEB_PROJECT ||
      env["EGGHEAD_DB_READ_ONLY"] ||
      !writer.username ||
      !writer.password ||
      !sameMysqlTarget(writer, reader) ||
      taken.includes(writer.username)
    )
      throw new Error("refused");
    return {
      ...mysqlConnectionOptionsFromUrl(raw),
      database: "@primary",
      timezone: "Z",
      connectionLimit: 4,
      connectTimeout: 5_000,
      queueLimit: 50,
      multipleStatements: false,
    };
  } catch {
    // Even a URL parser's error can contain the password.
    throw new Error("Progress writer configuration is unavailable");
  }
}

let writer: mysql.Pool | undefined;

/** Local runs share the disposable database. Never fall back to the site's reader. */
function writerPool() {
  if (getEggheadRuntime() === "local") return getEggheadMysqlPool();
  if (writer) return writer;
  const pool = mysql.createPool(writerOptions());
  pool.pool.on("connection", (connection) => {
    connection.query("SET time_zone = '+00:00'", (error) => {
      if (error) connection.destroy();
    });
  });
  writer = pool;
  return pool;
}

/** Commit when `operation` returns and roll back when it throws. */
export async function progressTransaction<T>(
  operation: (transaction: ProgressTransaction) => Promise<T>,
): Promise<T> {
  const connection = await writerPool().getConnection();
  try {
    await connection.beginTransaction();
    const result = await operation({
      async read(statement, values) {
        const lessons = values.slice(1).map(() => "?");
        const sql = PROGRESS_READS[statement].replace("(?)", `(${lessons.join(", ")})`);
        const [rows] = await connection.execute<RowDataPacket[]>(sql, [...values]);
        return rows;
      },
      async write(statement, values) {
        const [changed] = await connection.execute<ResultSetHeader>(PROGRESS_WRITES[statement], [
          ...values,
        ]);
        return changed.affectedRows;
      },
    });
    await connection.commit();
    return result;
  } catch (error) {
    // A connection that cannot roll back never returns to the pool.
    await connection.rollback().catch(() => connection.destroy());
    throw error;
  } finally {
    connection.release();
  }
}
