import type { ResultSetHeader, RowDataPacket } from "mysql2";
import mysql from "mysql2/promise";

import { closeNow } from "../db/close-connection";
import { createPool } from "../db/create-pool";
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
  /** MySQL's affectedRows: the rows an UPDATE matched, or 1 or 2 for an upsert. */
  write: (statement: keyof typeof PROGRESS_WRITES, values: readonly string[]) => Promise<number>;
};

const OTHER_LOGINS = [
  "DATABASE_URL",
  "AUTH_DATABASE_URL",
  "GRANT_WRITER_DATABASE_URL",
  "GRANT_MAP_PROVISION_DATABASE_URL",
  "GRANT_PS_SMOKE_DATABASE_URL",
  "RENEWAL_DATABASE_URL",
  "RENEWAL_READER_DATABASE_URL",
  "STRIPE_SHADOW_DATABASE_URL",
  "SUBSCRIPTION_WRITER_DATABASE_URL",
];

/** Production only, with the host and database name the site reads, and a login
 * of its own. It can only see the logins set in this deployment, and an address
 * does not say which branch a login opens.
 */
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
  const pool = createPool(writerOptions(), "progress");
  pool.pool.on("connection", (connection) => {
    connection.query("SET time_zone = '+00:00'", (error) => {
      if (error) connection.destroy();
    });
  });
  writer = pool;
  return pool;
}

const STEP_LIMIT_MS = 5_000;

/** Give up on a step the database never answers, and drop its connection, so
 * stuck saves cannot hold up everyone else's for long. MySQL may keep the
 * dropped connection's locks until the step it was waiting on ends.
 */
async function withinLimit<T>(connection: mysql.PoolConnection, step: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      closeNow(connection);
      reject(new Error("The progress database took too long"));
    }, STEP_LIMIT_MS);
  });
  try {
    return await Promise.race([step, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function attempt<T>(operation: (transaction: ProgressTransaction) => Promise<T>): Promise<T> {
  const connection = await writerPool().getConnection();
  // One step at a time, and none after a failure. A deadlock ends the whole
  // transaction on the server, so anything sent after it would be kept. After
  // the commit or rollback it could land in the next save on this connection.
  let last: Promise<unknown> = Promise.resolve();
  let closed = false;
  const next = <R>(step: () => Promise<R>): Promise<R> => {
    const sent = last.then(() => {
      if (closed) throw new Error("The progress transaction has ended");
      return withinLimit(connection, step());
    });
    last = sent;
    return sent;
  };
  try {
    await next(() => connection.beginTransaction());
    const result = await operation({
      async read(statement, values) {
        const lessons = values.slice(1).map(() => "?");
        const sql = PROGRESS_READS[statement].replace("(?)", `(${lessons.join(", ")})`);
        const [rows] = await next(() => connection.execute<RowDataPacket[]>(sql, [...values]));
        return rows;
      },
      async write(statement, values) {
        const sql = PROGRESS_WRITES[statement];
        const [changed] = await next(() => connection.execute<ResultSetHeader>(sql, [...values]));
        return changed.affectedRows;
      },
    });
    await next(() => {
      closed = true;
      return connection.commit();
    });
    return result;
  } catch (error) {
    closed = true;
    // A connection that cannot roll back never returns to the pool.
    await withinLimit(connection, connection.rollback()).catch(() => closeNow(connection));
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * Commit when `operation` returns and roll back when it throws. MySQL may end
 * one of two saves that wait on each other, so that one runs again, once.
 * `operation` must be safe to run twice. If the answer to the commit is lost,
 * this throws although the save was kept, and saving again is safe.
 */
export async function progressTransaction<T>(
  operation: (transaction: ProgressTransaction) => Promise<T>,
): Promise<T> {
  try {
    return await attempt(operation);
  } catch (error) {
    const deadlock = error instanceof Error && "errno" in error && error.errno === 1213;
    if (!deadlock) throw error;
    return attempt(operation);
  }
}
