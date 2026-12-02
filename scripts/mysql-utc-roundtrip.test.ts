import assert from "node:assert/strict";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { mysqlConnectionOptionsFromUrl } from "../apps/web/src/db/local-docker";
import { entitlements, resourceProgress } from "../apps/web/src/db/schema";
import { legacyFeedTokens } from "../apps/web/src/db/legacy-feed-tokens";

const raw = process.env["ACCESS_DELTA_MYSQL_URL"];
void test(
  "global UTC connection round-trips entitlement, progress and feed date types on a Pacific host",
  { skip: !raw },
  async () => {
    const url = new URL(raw ?? "mysql://localhost/invalid");
    assert.ok(["127.0.0.1", "localhost"].includes(url.hostname));
    assert.ok(url.pathname.endsWith("_test"));
    const previous = process.env["TZ"];
    process.env["TZ"] = "America/Los_Angeles";
    const at = new Date("2026-11-01T15:45:12.123Z");
    assert.notEqual(at.getTimezoneOffset(), 0);
    const options = mysqlConnectionOptionsFromUrl(url.toString());
    assert.equal(options.timezone, "Z");
    const db = await mysql.createConnection(options);
    try {
      // Use the real schema's SQL date types, not hand-picked stand-ins. These
      // session-temporary tables never mutate app rows and disappear on close.
      await Promise.all(
        (
          [
            ["entitlement", entitlements.expiresAt],
            ["progress", resourceProgress.completedAt],
            ["feed", legacyFeedTokens.importedAt],
          ] as const
        ).map(async ([name, column]) => {
          const table = `sieve_utc_${name}`;
          await db.query(`CREATE TEMPORARY TABLE \`${table}\` (value ${column.getSQLType()})`);
          await db.execute(`INSERT INTO \`${table}\` (value) VALUES (?)`, [at]);
          const [rows] = await db.query<Array<mysql.RowDataPacket & { value: Date }>>(
            `SELECT value FROM \`${table}\``,
          );
          assert.ok(rows[0]?.value instanceof Date);
          const precision = column.getSQLType().includes("(3)") ? 1 : 1000;
          assert.equal(
            rows[0].value.getTime(),
            Math.floor(at.getTime() / precision) * precision,
            name,
          );
        }),
      );
    } finally {
      await db.end();
      if (previous === undefined) delete process.env["TZ"];
      else process.env["TZ"] = previous;
    }
  },
);
