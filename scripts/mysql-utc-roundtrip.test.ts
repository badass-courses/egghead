import assert from "node:assert/strict";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { mysqlConnectionOptionsFromUrl } from "../apps/web/src/db/local-docker";
import { entitlements, resourceProgress } from "../apps/web/src/db/schema";
import { legacyFeedTokens } from "../apps/web/src/db/legacy-feed-tokens";
import { mysqlSuppressionLookup } from "../apps/web/src/access/erasure-suppression";
import { suppressionHmac } from "@egghead/core/erasure-suppression";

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
    const previousKey = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
    try {
      const key = "synthetic-pacific-lift-fixture-key";
      process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = key;
      await db.query("SET time_zone = '-08:00'");
      await db.query(
        "CREATE TEMPORARY TABLE egghead_ErasureSuppression (hmac varchar(64), liftedAt timestamp(3) NULL)",
      );
      const hash = await suppressionHmac("pacific-lift@example.test", key);
      // Local 07:45:12 is UTC 15:45:12 in this explicit Pacific-offset session.
      await db.execute("INSERT INTO egghead_ErasureSuppression VALUES (?, ?)", [
        hash,
        "2026-11-01 07:45:12.123",
      ]);
      const lookup = mysqlSuppressionLookup(db);
      assert.equal(
        await lookup.check("pacific-lift@example.test", "2026-11-01T15:45:12.123Z"),
        true,
      );
      assert.equal(
        await lookup.check("pacific-lift@example.test", "2026-11-01T15:45:12.124Z"),
        false,
      );
      await db.query("SET time_zone = '+00:00'");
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
      if (previousKey === undefined) delete process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
      else process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = previousKey;
      await db.end();
      if (previous === undefined) delete process.env["TZ"];
      else process.env["TZ"] = previous;
    }
  },
);
