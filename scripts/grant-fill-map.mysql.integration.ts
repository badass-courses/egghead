import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import mysql from "mysql2/promise";
import { fillGrantMapTransaction } from "../apps/web/src/subscriptions/grants/fill-map-transaction";
import { GrantMapTransactionError } from "../apps/web/src/subscriptions/grants/fill-map-error";
import { planGrantMapping } from "../apps/web/src/subscriptions/grants/mapping";
import type { GrantConnection } from "../apps/web/src/subscriptions/grants/mysql-store";

// A local server's Unix socket (as root), or a loopback URL such as CI's MySQL service.
const socketPath = process.env["GRANT_FILL_MYSQL_SOCKET"] ?? "";
const serverUrl = process.env["GRANT_FILL_MYSQL_URL"] ?? "";
if (!socketPath && !serverUrl)
  throw new Error("Explicit local GRANT_FILL_MYSQL_SOCKET or GRANT_FILL_MYSQL_URL required");
const server = serverUrl ? new URL(serverUrl) : undefined;
if (
  server &&
  (server.protocol !== "mysql:" ||
    !["127.0.0.1", "localhost"].includes(server.hostname) ||
    !["", "/"].includes(server.pathname) ||
    server.search)
)
  throw new Error("GRANT_FILL_MYSQL_URL must be a loopback MySQL server with no database");
const connectTo = server
  ? {
      host: server.hostname,
      port: Number(server.port || 3306),
      user: decodeURIComponent(server.username),
      password: decodeURIComponent(server.password),
    }
  : { socketPath, user: "root" };
const schema =
  (await readFile("apps/builder-egghead/test/fixtures/live-schema.sql", "utf8")).match(
    /^CREATE TABLE `GrantSubscriptionMap`[\s\S]*?;/m,
  )?.[0] ?? "";
if (!schema) throw new Error("Checked-in GrantSubscriptionMap fixture missing");
const rows = Array.from({ length: 501 }, (_, index) => ({
  sourceId: String(index + 1),
  stripeSubscriptionId: "sub_batch_" + String(index + 1).padStart(4, "0"),
}));
const plan = planGrantMapping(
  rows.map((row) => row.sourceId),
  rows,
);
async function fixture(run: (db: mysql.Connection) => Promise<void>) {
  const db = await mysql.createConnection({ ...connectTo, multipleStatements: false });
  const database = "grant_fill_" + randomBytes(8).toString("hex");
  await db.query("CREATE DATABASE `" + database + "`");
  try {
    await db.query("USE `" + database + "`");
    await db.query(schema);
    const [engine] = await db.query<mysql.RowDataPacket[]>(
      "SELECT VERSION() AS version, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'GrantSubscriptionMap'",
    );
    assert.equal(engine[0]?.["engine"], "InnoDB");
    const [indexes] = await db.query<mysql.RowDataPacket[]>("SHOW INDEX FROM GrantSubscriptionMap");
    const uniqueKeys = indexes
      .filter((row) => Number(row["Non_unique"]) === 0)
      .map((row) => String(row["Key_name"]) + ":" + String(row["Column_name"]));
    assert.deepEqual(
      new Set(uniqueKeys),
      new Set(["PRIMARY:stripeSubscriptionId", "grant_map_source_id:sourceId"]),
    );
    console.info(
      JSON.stringify({
        event: "grant-fill-native-engine",
        version: engine[0]?.["version"],
        engine: engine[0]?.["engine"],
        uniqueKeys,
      }),
    );
    await run(db);
  } finally {
    await db.query("DROP DATABASE `" + database + "`");
    await db.end();
  }
}
function observed(db: mysql.Connection) {
  const events: string[] = [];
  const sizes: number[] = [];
  const connection: Pick<GrantConnection, "execute" | "beginTransaction" | "commit" | "rollback"> =
    {
      execute: async (sql, values) => {
        if (sql.startsWith("INSERT")) {
          events.push("INSERT");
          sizes.push(values.length / 2);
          assert.equal((sql.match(/\?/g) ?? []).length, values.length);
          assert.ok(values.length <= 500);
          assert.ok(!sql.includes("sub_batch_"));
        }
        if (sql.startsWith("SELECT COUNT(*)")) events.push("COUNT");
        return db.execute(sql, values);
      },
      beginTransaction: async () => {
        events.push("BEGIN");
        await db.beginTransaction();
      },
      commit: async () => {
        events.push("COMMIT");
        await db.commit();
      },
      rollback: async () => {
        events.push("ROLLBACK");
        await db.rollback();
      },
    };
  return { connection, events, sizes };
}
for (const { total, batches } of [
  { total: 250, batches: [250] },
  { total: 251, batches: [250, 1] },
  { total: 500, batches: [250, 250] },
]) {
  void test(`${total} additions use exact batches ${batches.join("/")} and persist the complete total`, async () =>
    fixture(async (db) => {
      const additions = rows.slice(0, total);
      const expected = planGrantMapping(
        additions.map((row) => row.sourceId),
        additions,
      );
      const seen = observed(db);
      assert.equal(await fillGrantMapTransaction(seen.connection, expected), total);
      assert.deepEqual(seen.sizes, batches);
      assert.deepEqual(seen.events, ["BEGIN", ...batches.map(() => "INSERT"), "COUNT", "COMMIT"]);
      const [actual] = await db.query<mysql.RowDataPacket[]>(
        "SELECT stripeSubscriptionId, sourceId FROM GrantSubscriptionMap ORDER BY stripeSubscriptionId",
      );
      assert.equal(actual.length, total);
      assert.deepEqual(
        actual.map((row) => ({
          stripeSubscriptionId: row["stripeSubscriptionId"],
          sourceId: row["sourceId"],
        })),
        additions.map((row) => ({
          stripeSubscriptionId: row.stripeSubscriptionId,
          sourceId: row.sourceId,
        })),
      );
    }));
}
void test("501 parameterized additions use 250/250/1 inside one transaction and count existing rows correctly", async () =>
  fixture(async (db) => {
    await db.execute("INSERT INTO GrantSubscriptionMap VALUES (?, ?)", ["sub_retained", "9000"]);
    const complete = [...rows, { stripeSubscriptionId: "sub_retained", sourceId: "9000" }];
    const expected = planGrantMapping(
      complete.map((row) => row.sourceId),
      complete,
    );
    const seen = observed(db);
    assert.equal(await fillGrantMapTransaction(seen.connection, expected), 501);
    assert.deepEqual(seen.sizes, [250, 250, 1]);
    assert.deepEqual(seen.events, ["BEGIN", "INSERT", "INSERT", "INSERT", "COUNT", "COMMIT"]);
    const [actual] = await db.query<mysql.RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM GrantSubscriptionMap",
    );
    assert.equal(Number(actual[0]?.["n"]), 502);
    const replay = observed(db);
    assert.equal(await fillGrantMapTransaction(replay.connection, expected), 0);
    assert.deepEqual(replay.events, ["BEGIN", "COUNT", "COMMIT"]);
  }));
void test("conflicting existing identity refuses with no additions or rewrites", async () =>
  fixture(async (db) => {
    await db.execute("INSERT INTO GrantSubscriptionMap VALUES (?, ?)", ["sub_batch_0001", "9000"]);
    const [before] = await db.query("SELECT * FROM GrantSubscriptionMap");
    const seen = observed(db);
    await assert.rejects(fillGrantMapTransaction(seen.connection, plan), {
      name: "GrantMapTransactionError",
      stage: "read",
      batchIndex: null,
    });
    assert.deepEqual(seen.events, ["BEGIN", "ROLLBACK"]);
    const [after] = await db.query("SELECT * FROM GrantSubscriptionMap");
    assert.deepEqual(after, before);
  }));
for (const rollbackFails of [false, true]) {
  void test(`real batch-two duplicate sanitizes values and rolls back; rollback failure=${rollbackFails}`, async () =>
    fixture(async (db) => {
      const seen = observed(db);
      let inserts = 0;
      const connection = {
        ...seen.connection,
        rollback: async () => {
          await seen.connection.rollback();
          if (rollbackFails)
            throw Object.assign(new Error("rollback sub_batch_0251 source 9000"), {
              code: "ER_LOCK_WAIT_TIMEOUT",
              errno: 1205,
              sqlMessage: "sub_batch_0251 9000",
              sql: "sub_batch_0251 9000",
              cause: new Error("sub_batch_0251 9000"),
            });
        },
        execute: async (sql: string, values: (string | number | null)[]) => {
          if (sql.startsWith("INSERT") && ++inserts === 2)
            await db.execute("INSERT INTO GrantSubscriptionMap VALUES (?, ?)", [
              "sub_batch_0251",
              "9000",
            ]);
          return seen.connection.execute(sql, values);
        },
      };
      await assert.rejects(fillGrantMapTransaction(connection, plan), (error: unknown) => {
        assert.ok(error instanceof GrantMapTransactionError);
        assert.equal(error.stage, "insert");
        assert.equal(error.batchIndex, 1);
        assert.equal(error.code, "ER_DUP_ENTRY");
        assert.equal(error.errno, 1062);
        assert.deepEqual(
          error.rollback,
          rollbackFails ? { code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205 } : undefined,
        );
        assert.equal(error.stack?.split("\n")[0], error.name + ": " + error.message);
        for (const rendered of [
          error.message,
          JSON.stringify(error),
          String(error),
          error.stack ?? "",
        ]) {
          for (const value of ["sub_batch_0251", "251", "9000"])
            assert.ok(!rendered.includes(value));
        }
        for (const field of ["sql", "sqlMessage", "cause"]) assert.ok(!Object.hasOwn(error, field));
        return true;
      });
      assert.deepEqual(seen.events, ["BEGIN", "INSERT", "INSERT", "ROLLBACK"]);
      const [actual] = await db.query<mysql.RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM GrantSubscriptionMap",
      );
      assert.equal(Number(actual[0]?.["n"]), 0);
    }));
}
void test("an unexpected final COUNT rolls back every batch before commit", async () =>
  fixture(async (db) => {
    const seen = observed(db);
    const connection = {
      ...seen.connection,
      execute: async (sql: string, values: (string | number | null)[]) => {
        const result = await seen.connection.execute(sql, values);
        return sql.startsWith("SELECT COUNT(*)") ? [[{ rowCount: "0" }], []] : result;
      },
    };
    await assert.rejects(fillGrantMapTransaction(connection, plan), {
      name: "GrantMapTransactionError",
      stage: "count",
      batchIndex: null,
    });
    assert.deepEqual(seen.events, ["BEGIN", "INSERT", "INSERT", "INSERT", "COUNT", "ROLLBACK"]);
    const [actual] = await db.query<mysql.RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM GrantSubscriptionMap",
    );
    assert.equal(Number(actual[0]?.["n"]), 0);
  }));
void test("duplicate source mappings refuse before starting a native transaction", async () =>
  fixture(async (db) => {
    const seen = observed(db);
    const sources = ["9000000000004242", "9000000000004243"];
    const stripe = "sub_plan_private_fixture";
    const duplicates = planGrantMapping(
      sources,
      sources.map((sourceId) => ({ sourceId, stripeSubscriptionId: stripe })),
    );
    await assert.rejects(fillGrantMapTransaction(seen.connection, duplicates), (error: unknown) => {
      assert.ok(error instanceof GrantMapTransactionError);
      assert.equal(error.stage, "plan");
      assert.equal(error.batchIndex, null);
      assert.equal(error.code, undefined);
      assert.equal(error.errno, undefined);
      assert.equal(error.stack?.split("\n")[0], error.name + ": " + error.message);
      for (const rendered of [
        error.message,
        JSON.stringify(error),
        String(error),
        error.stack ?? "",
      ]) {
        for (const value of [stripe, ...sources]) assert.ok(!rendered.includes(value));
      }
      return true;
    });
    assert.deepEqual(seen.events, []);
    const [actual] = await db.query<mysql.RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM GrantSubscriptionMap",
    );
    assert.equal(Number(actual[0]?.["n"]), 0);
  }));
