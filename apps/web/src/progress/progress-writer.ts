import type { ResultSetHeader, RowDataPacket } from "mysql2";
import type mysql from "mysql2/promise";

import { closeNow } from "../db/close-connection";
import { getEggheadMysqlPool } from "../db/local-docker";
import { openWriterPool } from "../db/writer-login";
import { getEggheadRuntime } from "../runtime";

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
    SELECT COUNT(DISTINCT resourceId) AS completedCount,
      CAST(MAX(completedAt) AS CHAR) AS latestCompletedAt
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
  // The same with a time of its own: `latestCompletedAt`, just as `countCompleted` gave it.
  completeAt: `
    INSERT INTO egghead_ResourceProgress
      (userId, resourceId, completedAt, fields, createdAt, updatedAt)
    VALUES (?, ?, ?, CAST(? AS JSON), CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE
      completedAt = COALESCE(completedAt, VALUES(completedAt)),
      fields = JSON_MERGE_PATCH(COALESCE(fields, JSON_OBJECT()), VALUES(fields)),
      updatedAt = CURRENT_TIMESTAMP(3)
  `,
  // Takes the time in milliseconds since 1970, and never one the database hasn't reached yet.
  // Leaves a row that is already there exactly as it is.
  completeIfNew: `
    INSERT INTO egghead_ResourceProgress
      (userId, resourceId, completedAt, fields, createdAt, updatedAt)
    VALUES (?, ?, LEAST(FROM_UNIXTIME(CAST(? AS DECIMAL(13, 0)) / 1000), CURRENT_TIMESTAMP(3)),
      CAST(? AS JSON), CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))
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

let writer: mysql.Pool | undefined;

/** Local runs share the disposable database. Never fall back to the site's reader. */
function writerPool() {
  if (getEggheadRuntime() === "local") return getEggheadMysqlPool();
  writer ??= openWriterPool(
    "PROGRESS_WRITER_DATABASE_URL",
    "progress",
    "Progress writer configuration is unavailable",
  );
  return writer;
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
