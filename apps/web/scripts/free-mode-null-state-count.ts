// Read-only aggregate probe. Lease the beta READER URL into BETA_DATABASE_URL.
// Never print the URL, connection options, customer rows or error payloads.
import mysql, { type RowDataPacket } from "mysql2/promise";
import { assertDatabaseUrlForRuntime, mysqlConnectionOptionsFromUrl } from "../src/db/local-docker";

async function main() {
  const raw = process.env["BETA_DATABASE_URL"];
  if (!raw) throw new Error("BETA_DATABASE_URL is required");
  process.env["EGGHEAD_RUNTIME"] = "beta";
  process.env["EGGHEAD_BETA_DB_APPROVED"] = "true";
  assertDatabaseUrlForRuntime(raw);
  const db = await mysql.createConnection(mysqlConnectionOptionsFromUrl(raw));
  try {
    await db.query("START TRANSACTION READ ONLY");
    const [rows] = await db.query<RowDataPacket[]>(`
      SELECT COUNT(*) AS literalJsonNullLessonRows,
             COALESCE(SUM(deletedAt IS NULL), 0) AS notDeletedRows
      FROM egghead_ContentResource
      WHERE (type = 'lesson' OR (type = 'post' AND JSON_UNQUOTE(JSON_EXTRACT(fields, '$.postType')) = 'lesson'))
        AND JSON_TYPE(JSON_EXTRACT(fields, '$.state')) = 'NULL'
    `);
    console.log(JSON.stringify({ readOnly: true, counts: rows[0] }));
    await db.rollback();
  } finally {
    await db.end();
  }
}

main().catch(() => {
  console.error("Beta reader count failed; connection details and rows withheld");
  process.exitCode = 1;
});
