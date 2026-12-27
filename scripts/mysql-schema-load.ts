// Load a checked-in schema file into an empty loopback *_test MySQL database:
//   MYSQL_SCHEMA_URL=mysql://root:root@127.0.0.1:3306/listing_test \
//     node --import tsx scripts/mysql-schema-load.ts apps/builder-egghead/test/fixtures/live-schema.sql
// It refuses any other host, a database not named *_test, or one that already has tables.
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";

const raw = process.env["MYSQL_SCHEMA_URL"] ?? "";
const file = process.argv[2] ?? "";
if (!raw || !file)
  throw new Error("Usage: MYSQL_SCHEMA_URL=<loopback *_test URL> mysql-schema-load.ts <file.sql>");
const url = new URL(raw);
if (
  url.protocol !== "mysql:" ||
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !/^\/\w+_test$/.test(url.pathname) ||
  url.search
)
  throw new Error("MYSQL_SCHEMA_URL must be a loopback *_test database");
const db = await mysql.createConnection({ uri: url.toString(), multipleStatements: true });
try {
  const [tables] = await db.query<mysql.RowDataPacket[]>(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()",
  );
  if (Number(tables[0]?.["n"]) !== 0) throw new Error("MYSQL_SCHEMA_URL must be an empty database");
  await db.query(await readFile(file, "utf8"));
  console.info(`[mysql-schema-load] ${file} into ${url.pathname.slice(1)}`);
} finally {
  await db.end();
}
