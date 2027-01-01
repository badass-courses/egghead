import { deliveryRow } from "../apps/web/src/old-mail/lookup";
import { oldMailStops, type DeliveryResult } from "../apps/web/src/old-mail/stops";
import { loadDeliveries } from "./marketing-old-mail";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { markerRow } from "../apps/web/src/marketing/marker";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, mock } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import { sql as marketingSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { saveMarketingOptOut } from "../apps/web/src/marketing/opt-out";
import { parseReport } from "../apps/web/src/marketing/report";
import { saveReport } from "../apps/web/src/marketing/report-save";
import { liftColumns } from "./marketing-lift-fixture";
import { copyAddressRefusals, copyAtSignup } from "../apps/web/src/marketing/copy";
import { releaseMarketing } from "./member-email-change-marketing";
import { z } from "zod";
import { ERASURE_SENTINEL_USER_ID } from "@egghead/core/erasure-sentinel";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { ERASURE_READ_INDEXES } from "@egghead/core/erasure-read-indexes";
import { sealPlan, openPlan, inspectSentinel, type CliDependencies } from "./erasure-cb-pass";
import { readCreationCensus } from "./erasure-cb-temporal";
import { keyed, sha, type Row } from "./erasure-cb-model";
import {
  appendNativeSuppressions,
  canonicalNativeRequests,
  checkNativePreflight,
  nativeRequestSha,
  parseNativeRequests,
} from "./erasure-cb-native-request";
import {
  inventory,
  identifier,
  queryRows,
  mutate,
  verifyChange,
  primaryKeyBatches,
  changeBatches,
  mutateBatch,
  verifyBatch,
} from "./erasure-cb-store";
import {
  schemaSql,
  discover,
  targeted,
  findingsFor,
  heldOwnSnapshot,
  lockPrimaryRows,
  walk,
} from "./erasure-cb-reads";
import { sequence } from "./erasure-cb-sequence";
import { AUTH_QUERY_FINGERPRINTS } from "../apps/web/src/db/auth-query-fingerprints";
import {
  identityTokenIdentifiers,
  isSendWindowRow,
  sendWindowIdentifier,
  signupCheckoutIdentifier,
} from "../apps/web/src/signup/native-signup-identifiers";
import { applyFixtureReadIndexes } from "./fixtures/erasure-cb/read-indexes";
import { fixture as clocklessFixture } from "./erasure-cb-preaxiom.fixtures";
import {
  ErasureError,
  ReadTimeoutError,
  errorCode,
  temporalEvidence,
  railsEvidenceSchema,
} from "./erasure-cb-evidence";
import { readAccess, afterKey, pageSql, nextScanPageSize, READ_PAGE_SIZE } from "./erasure-cb-page";
import { decryptTransport, transportLineFromCapture } from "./erasure-cb-transport";
import { collectAuthority } from "./erasure-cb-authority";
import { axiomAuthoritySchema, parseCompletedAuthority } from "./erasure-cb-authority-contract";
import { mergeCustodyAuthority } from "./erasure-cb-custody-authority";
import { fixtureAuthority } from "./fixtures/erasure-cb/completed-authority";
import { fixtureCustodyRecord, fixtureCustodyBytes } from "./fixtures/erasure-cb/custody-authority";
import { fixtureConnect as connect } from "./fixtures/erasure-cb/connection";
import { guardFixture, createGuardFixture } from "./fixtures/erasure-cb/guard-repo";
import { verifySentinelGuard, SENTINEL_GUARD_FILES, guardValueCalled } from "./erasure-cb-guard";
import {
  runCli,
  emptyHttp,
  chargeBilling,
  sharedBilling,
  key,
  wrappedEmails,
  fixture,
  emit,
  setup,
} from "./fixtures/erasure-cb/cli-fixture";
import { sealEvidence } from "./fixtures/erasure-cb/rails-evidence";

void test("heavy ContentResource discovery keeps every payload with smaller bounded pages", async () =>
  fixture(async (f) => {
    const payload = "x ".repeat(16_384);
    await sequence(
      Array.from({ length: 61 }, (_, index) => index),
      async (index) => {
        await f.db.query(
          "INSERT INTO egghead_ContentResource(id,type,createdById,fields) VALUES (?,'fixture','unrelated',?)",
          [
            "heavy_" + String(index).padStart(3, "0"),
            JSON.stringify({ payload, email: index === 60 ? "erase@example.invalid" : "none" }),
          ],
        );
      },
    );
    const columns = await inventory(f.db);
    const spy = mock.method(f.db, "query");
    try {
      const found = await discover(f.db, columns, key);
      assert.ok(
        found.hits.some(
          (hit) =>
            hit.table === "egghead_ContentResource" &&
            hit.key["id"] === "heavy_060" &&
            hit.column === "fields",
        ),
      );
      const pages = spy.mock.calls
        .map((call) => {
          const option = call.arguments[0];
          return typeof option === "string" ? option : option.sql;
        })
        .filter((sql) => sql.includes("FROM `egghead_ContentResource` FORCE INDEX"));
      assert.equal(pages.length, 3);
      assert.ok(pages.every((sql) => sql.includes("LIMIT 25") && sql.includes("`fields`")));
    } finally {
      spy.mock.restore();
    }
  }));
void test("ContentResource later-page timeout holds every census candidate and refuses apply", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await f.db.query(
      "INSERT INTO egghead_User(id,email,createdAt) VALUES ('second','second@example.invalid','2020-01-03')",
    );
    await f.db.query(
      "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-01')",
      [await suppressionHmac("second@example.invalid", key)],
    );
    await sequence(
      Array.from({ length: 31 }, (_, index) => index),
      async (index) => {
        await f.db.query(
          "INSERT INTO egghead_ContentResource(id,type,createdById,fields) VALUES (?,'fixture','unrelated',?)",
          [
            "late_" + String(index).padStart(3, "0"),
            JSON.stringify({
              email:
                index === 0
                  ? "erase@example.invalid"
                  : index === 30
                    ? "second@example.invalid"
                    : "none",
            }),
          ],
        );
      },
    );
    await refreshEvidence(f);
    const before = await queryRows(f.db, "SELECT id,email FROM egghead_User ORDER BY id");
    let payloadCalls = 0,
      injected = false,
      transactions = 0;
    let firstPage: string[] = [];
    const restore: (() => void)[] = [];
    const faultConnect: typeof connect = async (raw, mode) => {
      const reader = await connect(raw, mode);
      if (mode !== "read-only") return reader;
      const original = reader.query.bind(reader);
      const spy = mock.method(
        reader,
        "query",
        async (
          option: string | mysql.QueryOptions,
          values?: Parameters<typeof reader.query>[1],
        ) => {
          const sql = typeof option === "string" ? option : option.sql;
          const payload =
            !injected &&
            sql.includes("FROM `egghead_ContentResource` FORCE INDEX") &&
            sql.includes("`fields`");
          if (payload && ++payloadCalls === 2) {
            assert.equal(firstPage.length, 25);
            assert.ok(firstPage.includes("late_000"));
            assert.ok(!firstPage.includes("late_030"));
            injected = true;
            // The first page came from MySQL. Fault only the next transport read,
            // using an actual mysql2 client timeout, not a mocked discovery module.
            await original({ sql: "SELECT SLEEP(0.1)", timeout: 5 });
            assert.fail("expected genuine mysql2 timeout");
          }
          const result = await original(
            typeof option === "string" ? { sql: option } : option,
            values,
          );
          if (payload)
            firstPage = z
              .array(z.object({ id: z.string() }))
              .parse(result[0])
              .map((row) => row.id);
          return result;
        },
      );
      restore.push(() => spy.mock.restore());
      return reader;
    };
    try {
      assert.equal(
        await runCli([...f.args, "--out", f.out], f.env, {
          http: f.http,
          emit: f.emit,
          connect: faultConnect,
        }),
        2,
      );
      assert.equal(injected, true);
      assert.equal(payloadCalls, 2);
      assert.equal(firstPage.length, 25);
      const receipt = await receiptData(f.out);
      assert.equal(receipt.targets.length, 3);
      assert.equal(receipt.expectedDeleteCount, 0);
      assert.ok(
        receipt.targets.every(
          (target) =>
            target.group === "held: unresolved coverage" &&
            target.blockers.some((code) =>
              code.startsWith(
                "DISCOVERY_READ_BUDGET_EXCEEDED:DB_READ_TIMEOUT:walk.egghead_ContentResource.index_page",
              ),
            ),
        ),
      );
      assert.equal(
        z.object({ readyForApply: z.boolean() }).parse(JSON.parse(await readFile(f.out, "utf8")))
          .readyForApply,
        false,
      );
      const apply = await f.applyArgs();
      await assert.rejects(
        runCli(apply.argv, f.env, {
          http: f.http,
          emit: f.emit,
          beforeTransaction: async () => {
            transactions++;
          },
        }),
        (error: unknown) => error instanceof ErasureError && error.code === "NOTHING_DELETABLE",
      );
      assert.equal(transactions, 0);
      assert.deepEqual(
        await queryRows(f.db, "SELECT id,email FROM egghead_User ORDER BY id"),
        before,
      );
      console.info(
        JSON.stringify({
          event: "content-resource-late-page-hold",
          completedPageRows: firstPage.length,
          failedPage: 2,
          heldCandidates: receipt.targets.length,
          approvedDeletes: receipt.expectedDeleteCount,
          transactions,
        }),
      );
    } finally {
      restore.forEach((restoreQuery) => restoreQuery());
    }
  }));
void test("page SQL accepts only bounded integer sizes and preserves its default and lock", () => {
  const input = {
    table: "egghead_ContentResource",
    select: ["`id`"],
    order: ["id"],
    index: "PRIMARY",
    where: "TRUE",
  };
  assert.match(pageSql(input), /LIMIT 250$/);
  assert.match(pageSql({ ...input, pageSize: 1 }), /LIMIT 1$/);
  assert.match(pageSql({ ...input, pageSize: 25, lock: true }), /LIMIT 25 FOR UPDATE$/);
  assert.match(pageSql({ ...input, pageSize: 250 }), /LIMIT 250$/);
  for (const pageSize of [0, -1, 1.5, 251, NaN, Infinity])
    assert.throws(
      () => pageSql({ ...input, pageSize }),
      (error: unknown) => error instanceof ErasureError && error.code === "INVALID_READ_PAGE_SIZE",
    );
  for (const pageSize of [1, 250, 1000])
    assert.match(pageSql({ ...input, pageSize, scan: true }), new RegExp(`LIMIT ${pageSize}$`));
  for (const larger of [
    { pageSize: 1001, scan: true },
    { pageSize: 251, scan: true, lock: true },
    { pageSize: 0, scan: true },
  ])
    assert.throws(
      () => pageSql({ ...input, ...larger }),
      (error: unknown) => error instanceof ErasureError && error.code === "INVALID_READ_PAGE_SIZE",
    );
});
const pageAfter = (size: number, ms: number, characters: number) =>
  nextScanPageSize({ size, ms, characters });
void test("the scan's pages grow while they are fast and small, and shrink before one is slow", () => {
  assert.equal(pageAfter(250, 100, 50_000), 500);
  assert.equal(pageAfter(1000, 100, 50_000), 1000);
  assert.equal(pageAfter(750, 100, 50_000), 1000);
  assert.equal(pageAfter(1000, 700, 50_000), 1000);
  assert.equal(pageAfter(1000, 100, 1_500_000), 1000);
  assert.equal(pageAfter(1000, 1600, 50_000), 500);
  assert.equal(pageAfter(1000, 100, 4_500_000), 500);
  assert.equal(pageAfter(300, 1600, 50_000), 250);
});
const chargeName = (n: number) => String(n).padStart(6, "0");
void test("the scan reads every row once, whatever its pages' size, and says what each table cost", async () =>
  fixture(async (f) => {
    // Rows 250, 750, 1750, 2750 and so on are the last of a page, if the first two grow.
    const total = 9000;
    const planted = new Set([1, 249, 250, 251, 750, 751, 1750, 1751, 2750, 2751, 8750, 8751, 9000]);
    await sequence(
      Array.from({ length: total / 500 }, (_, batch) => batch),
      async (batch) => {
        const rows = Array.from({ length: 500 }, (_, index) => batch * 500 + index + 1);
        await f.db.query(
          "INSERT INTO egghead_MerchantCharge(id,userId,identifier,merchantAccountId,merchantProductId,merchantCustomerId) VALUES " +
            rows.map(() => "(?, 'unrelated', ?, 'fixture', 'fixture', 'fixture')").join(","),
          rows.flatMap((n) => [
            "charge_" + chargeName(n),
            planted.has(n) ? `note ${n} for erase@example.invalid` : "ch_" + chargeName(n),
          ]),
        );
      },
    );
    // Short ones, so only their table keeps the pages small.
    await f.db.query(
      "INSERT INTO egghead_ContentResourceVersion(id,resourceId,versionNumber,createdById,fields) SELECT CONCAT('version_',id),id,1,'unrelated','{}' FROM egghead_MerchantCharge LIMIT 1200",
    );
    const reader = await connect(f.raw);
    try {
      const sizes: number[] = [];
      const versionSizes: number[] = [];
      const plain = reader.query.bind(reader);
      Object.assign(reader, {
        query: (options: mysql.QueryOptions, values?: mysql.QueryValues) => {
          const size =
            /^SELECT .* FROM `egghead_MerchantCharge` FORCE INDEX \(`PRIMARY`\) WHERE (?:1=1|\(\(`id` > \?\)\)) .*LIMIT (\d+)$/.exec(
              options.sql,
            )?.[1];
          if (size && options.sql.includes("`identifier`")) sizes.push(Number(size));
          const versions =
            /^SELECT .*`fields`.* FROM `egghead_ContentResourceVersion` .*LIMIT (\d+)$/.exec(
              options.sql,
            )?.[1];
          if (versions) versionSizes.push(Number(versions));
          return plain(options, values);
        },
      });
      const found = await discover(reader, await inventory(reader), key);
      assert.deepEqual(
        found.hits
          .filter((hit) => hit.table === "egghead_MerchantCharge" && hit.kind === "email")
          .map((hit) => z.string().parse(hit.key["id"]))
          .toSorted((a, b) => a.localeCompare(b)),
        [...planted].map((n) => "charge_" + chargeName(n)),
      );
      const cost = found.scans.filter(({ table }) => table === "egghead_MerchantCharge");
      assert.equal(cost.length, 1);
      assert.equal(cost[0]?.rows, total);
      assert.equal(cost[0]?.pages, sizes.length);
      assert.ok(sizes.length < 20, `${sizes.length} pages`);
      assert.equal(sizes[0], 250);
      assert.ok(Math.max(...sizes) > 250);
      assert.ok(versionSizes.length >= 5);
      assert.deepEqual([...new Set(versionSizes)], [250]);
      assert.equal(
        found.scans.reduce((n, { rows }) => n + rows, 0),
        found.scannedRows,
      );
    } finally {
      await reader.end();
    }
  }));

void test("only the plain scan's pages grow, not those with long rows or a filter", async () =>
  fixture(async (f) => {
    await f.db.query(
      "CREATE TABLE egghead_PageProbe(z varchar(16) NOT NULL,a varchar(16) NOT NULL,owner varchar(16) NOT NULL,body mediumtext NOT NULL,PRIMARY KEY(a,z),KEY owner_only(owner))",
    );
    // The first two pages end with the last row, and four rows share each first key.
    const numbers = Array.from({ length: 750 }, (_, n) => String(n).padStart(6, "0"));
    await f.db.query(
      "INSERT INTO egghead_PageProbe(z,a,owner,body) VALUES " +
        numbers.map(() => "(?,?,'target','short')").join(","),
      numbers.flatMap((name, n) => [name, "part_" + String(Math.floor(n / 4)).padStart(4, "0")]),
    );
    const reader = await connect(f.raw);
    try {
      const columns = await inventory(reader);
      const limits: number[] = [];
      const plain = reader.query.bind(reader);
      Object.assign(reader, {
        query: (options: mysql.QueryOptions, values?: mysql.QueryValues) => {
          const limit = /FROM `egghead_PageProbe` .*LIMIT (\d+)$/.exec(options.sql)?.[1];
          if (limit) limits.push(Number(limit));
          return plain(options, values);
        },
      });
      const read = async (filter?: { filter: string; values: string[] }) => {
        limits.length = 0;
        const found: string[] = [];
        await walk({
          db: reader,
          columns,
          table: "egghead_PageProbe",
          select: ["z", "body"],
          grow: true,
          ...filter,
          page: async (rows) => {
            found.push(...rows.map((row) => z.string().parse(row["z"])));
          },
        });
        assert.deepEqual(found, numbers);
        return [...limits];
      };
      assert.deepEqual(await read(), [250, 500, 1000]);
      assert.deepEqual(
        await read({ filter: "`owner` IN (?)", values: ["target"] }),
        [250, 250, 250, 250],
      );
      await f.db.query("UPDATE egghead_PageProbe SET body=REPEAT('x',5000)");
      assert.deepEqual(await read(), [250, 250, 250, 250]);
    } finally {
      await reader.end();
    }
  }));

void test("all thirteen approved predicates use current secondary ranges and exclude old schema pins", async () =>
  fixture(async (f) => {
    // Opt in here; existing and shared-dry regressions retain their unindexed baseline.
    await applyFixtureReadIndexes(f.db);
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    const server = z
      .object({ version: z.string() })
      .parse((await queryRows(f.db, "SELECT VERSION() version"))[0]);
    assert.match(server.version, /^8\./);
    const tables = Object.keys(ERASURE_READ_INDEXES).map((name) => "egghead_" + name);
    const engines = z
      .array(z.object({ tableName: z.string(), engine: z.literal("InnoDB") }))
      .parse(
        await queryRows(
          f.db,
          "SELECT TABLE_NAME tableName,ENGINE engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (" +
            tables.map(() => "?").join(",") +
            ") ORDER BY TABLE_NAME",
          tables,
        ),
      );
    assert.equal(engines.length, 8);
    console.info(JSON.stringify({ event: "erasure-index-server", ...server, engines }));
    const templates: Record<string, Record<string, string | number>> = {
      Entitlement: {
        id: "ROW",
        entitlementType: "fixture",
        sourceType: "fixture",
        sourceId: "fixture",
      },
      OrganizationMembership: { id: "ROW" },
      ContentResourceVersion: { id: "ROW", resourceId: "ROW", versionNumber: 1 },
      DeviceAccessToken: { token: "ROW", userId: "fixture" },
      DeviceVerification: {
        deviceCode: "ROW",
        userCode: "fixture",
        expires: "2030-01-01 00:00:00",
      },
      Invite: { id: "ROW", inviteEmail: "fixture@example.invalid" },
      MerchantCharge: {
        id: "ROW",
        identifier: "ROW",
        merchantAccountId: "fixture",
        merchantProductId: "fixture",
      },
      PurchaseUserTransfer: { id: "ROW" },
    };
    const columns = await inventory(f.db);
    const before = sha(await schemaSql(f.db, columns));
    let proved = 0;
    await sequence(Object.entries(ERASURE_READ_INDEXES), async ([name, indexes]) => {
      const table = "egghead_" + name;
      const template = templates[name];
      assert.ok(template);
      const fields = {
        ...template,
        ...Object.fromEntries(Object.values(indexes).map((column) => [column, "REFERENCE"])),
      };
      const names = Object.keys(fields);
      await sequence([0, 1, 2, 3], async (batch) => {
        const values = Array.from({ length: 250 }, (_, offset) => {
          const suffix = String(batch * 250 + offset).padStart(6, "0");
          return Object.values(fields).map((value) =>
            value === "ROW"
              ? "fixture-" + suffix
              : value === "REFERENCE"
                ? "reference-" + suffix
                : value,
          );
        });
        await f.db.query(
          "INSERT INTO " +
            identifier(table) +
            " (" +
            names.map(identifier).join(",") +
            ") VALUES " +
            values.map(() => "(" + names.map(() => "?").join(",") + ")").join(","),
          values.flat(),
        );
      });
      await f.db.query("ANALYZE TABLE " + identifier(table));
      const keys = columns
        .filter((column) => column.table === table && column.primary)
        .map((column) => column.column);
      const expectedKey = Object.fromEntries(
        keys.map((primaryColumn) => {
          const value = fields[primaryColumn];
          assert.notEqual(value, undefined);
          return [
            primaryColumn,
            value === "ROW" ? "fixture-000001" : value === "REFERENCE" ? "reference-000001" : value,
          ];
        }),
      );
      const assertMatch = (rows: Row[], column: string) => {
        assert.equal(rows.length, 1);
        assert.deepEqual(
          Object.fromEntries(
            keys.map((primaryColumn) => [primaryColumn, rows[0]?.[primaryColumn]]),
          ),
          expectedKey,
        );
        assert.equal(rows[0]?.[column], "reference-000001");
      };
      await sequence(Object.entries(indexes), async ([indexName, column]) => {
        const filter = identifier(column) + " IN (?)";
        const access = await readAccess(f.db, table, keys, filter);
        assert.equal(access.windowed, false);
        assert.equal(access.index, indexName);
        const sql = pageSql({
          table,
          select: ["*"],
          order: access.order,
          index: access.index,
          where: filter + " AND 1=1",
        });
        const explain = await queryRows(f.db, "EXPLAIN " + sql, ["reference-000001"]);
        assert.equal(explain[0]?.["key"], indexName);
        const accessType = z.enum(["range", "ref"]).parse(explain[0]?.["type"]);
        const rows = await queryRows(f.db, sql, ["reference-000001"]);
        assertMatch(rows, column);
        await f.db.beginTransaction();
        try {
          const lockedSql = pageSql({
            table,
            select: ["*"],
            order: access.order,
            index: access.index,
            where: filter + " AND 1=1",
            lock: true,
          });
          const lockedPlan = await queryRows(f.db, "EXPLAIN " + lockedSql, ["reference-000001"]);
          assert.equal(lockedPlan[0]?.["key"], indexName);
          z.enum(["range", "ref"]).parse(lockedPlan[0]?.["type"]);
          assertMatch(await queryRows(f.db, lockedSql, ["reference-000001"]), column);
        } finally {
          await f.db.rollback();
        }
        console.info(
          JSON.stringify({
            event: "erasure-index-proof",
            lockedRangeVerified: true,
            ordinaryPrimaryKeyAndReferenceVerified: true,
            lockedPrimaryKeyAndReferenceVerified: true,
            table,
            column,
            index: access.index,
            type: accessType,
            rows: rows.length,
          }),
        );
        proved++;
      });
    });
    assert.equal(proved, 13);
    await f.dry();
    // The approved indexed pin must reject the exact pre-deployment key layout.
    await sequence(Object.entries(ERASURE_READ_INDEXES), async ([name, indexes]) => {
      await sequence(Object.keys(indexes), async (indexName) => {
        await f.db.query(
          "ALTER TABLE " + identifier("egghead_" + name) + " DROP INDEX " + identifier(indexName),
        );
      });
    });
    assert.notEqual(sha(await schemaSql(f.db, columns)), before);
    await assert.rejects(
      runCli([...f.args, "--out", path.join(f.dir, "undeployed-layout.json")], f.env, {
        http: f.http,
        emit: f.emit,
      }),
      (error: unknown) => error instanceof ErasureError && error.code === "SCHEMA_MISMATCH",
    );
  }));

void test("old receipts and sealed plans cannot cross indexed schema deployment or reversal", async () =>
  fixture(async (f) => {
    const databaseContents = async () => {
      const tables = await queryRows(
        f.db,
        "SELECT TABLE_NAME AS tableName FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME",
      );
      const contents: { table: string; rowCount: number; sha256: string }[] = [];
      await sequence(tables, async (entry) => {
        const table = z.string().parse(entry["tableName"]);
        const count = await queryRows(
          f.db,
          "SELECT COUNT(*) AS rowCount FROM " + identifier(table),
        );
        const rowCount = z.coerce.number().int().nonnegative().parse(count[0]?.["rowCount"]);
        const rows = await queryRows(f.db, "SELECT * FROM " + identifier(table));
        assert.equal(rows.length, rowCount);
        // Canonical row hashes are sorted, retaining duplicates and every cell,
        // so the content checksum does not depend on physical row order or a PK.
        contents.push({ table, rowCount, sha256: sha(rows.map((row) => sha(row)).toSorted()) });
      });
      assert.ok(contents.length > 0);
      return contents;
    };
    await f.dry();
    const oldReceipt = await readFile(f.out, "utf8");
    const oldPlan = await readFile(f.out + ".sealed-plan", "utf8");
    const oldSchema = await readFile(f.schemaPath, "utf8");
    const oldApply = await f.applyArgs();
    await applyFixtureReadIndexes(f.db);
    const indexedSchema = await schemaSql(f.db, await inventory(f.db));
    assert.notEqual(sha(oldSchema), sha(indexedSchema));
    // Supply the correct CURRENT schema; it is the old authenticated artifacts that must fail.
    await writeFile(f.schemaPath, indexedSchema);
    let transactions = 0;
    const noTransaction = async () => {
      transactions++;
    };
    const indexedBefore = await databaseContents();
    await assert.rejects(
      runCli(oldApply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeTransaction: noTransaction,
      }),
      (error: unknown) => error instanceof ErasureError && error.code === "SCHEMA_MISMATCH",
    );
    const indexedAfter = await databaseContents();
    assert.deepEqual(indexedAfter, indexedBefore);
    assert.equal(await readFile(f.out, "utf8"), oldReceipt);
    assert.equal(await readFile(f.out + ".sealed-plan", "utf8"), oldPlan);
    assert.equal(transactions, 0);
    console.info(
      JSON.stringify({
        event: "erasure-index-old-artifacts",
        direction: "old-to-indexed",
        code: "SCHEMA_MISMATCH",
        transactions,
        databaseBefore: indexedBefore,
        databaseAfter: indexedAfter,
        allTablesUnchanged: true,
      }),
    );
    const indexedOut = path.join(f.dir, "indexed.json");
    assert.equal(
      await runCli([...f.args, "--out", indexedOut], f.env, { http: f.http, emit: f.emit }),
      0,
    );
    const indexedReceipt = await readFile(indexedOut, "utf8");
    const indexedPlan = await readFile(indexedOut + ".sealed-plan", "utf8");
    const indexedApply = await f.applyArgs(indexedOut);
    await sequence(Object.entries(ERASURE_READ_INDEXES), async ([name, indexes]) => {
      await sequence(Object.keys(indexes), async (indexName) => {
        await f.db.query(
          "ALTER TABLE " + identifier("egghead_" + name) + " DROP INDEX " + identifier(indexName),
        );
      });
    });
    const revertedSchema = await schemaSql(f.db, await inventory(f.db));
    assert.equal(sha(revertedSchema), sha(oldSchema));
    await writeFile(f.schemaPath, revertedSchema);
    const revertedBefore = await databaseContents();
    await assert.rejects(
      runCli(indexedApply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeTransaction: noTransaction,
      }),
      (error: unknown) => error instanceof ErasureError && error.code === "SCHEMA_MISMATCH",
    );
    const revertedAfter = await databaseContents();
    assert.deepEqual(revertedAfter, revertedBefore);
    assert.equal(await readFile(indexedOut, "utf8"), indexedReceipt);
    assert.equal(await readFile(indexedOut + ".sealed-plan", "utf8"), indexedPlan);
    assert.equal(transactions, 0);
    console.info(
      JSON.stringify({
        event: "erasure-index-old-artifacts",
        direction: "indexed-to-old",
        code: "SCHEMA_MISMATCH",
        transactions,
        databaseBefore: revertedBefore,
        databaseAfter: revertedAfter,
        allTablesUnchanged: true,
      }),
    );
  }));

async function subjectFixture(f: Awaited<ReturnType<typeof setup>>) {
  await f.db.execute("DELETE FROM egghead_Purchase WHERE id='money'");
  await addCleanSubject(f);
  await f.db.execute(
    "INSERT INTO egghead_User(id,email,createdAt) VALUES ('second','second@example.invalid','2020-01-04 00:00:00')",
  );
  const peerHmacs = await Promise.all(
    ["clean@example.invalid", "second@example.invalid"].map((email) => suppressionHmac(email, key)),
  );
  assert.ok(peerHmacs[1]);
  await f.db.execute(
    "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-02 00:00:00')",
    [peerHmacs[1]],
  );
  const hmacs = [f.hmac, ...peerHmacs].toSorted();
  const fullEvidence = {
    ...f.evidence,
    candidateSha256: sha(JSON.stringify({ version: 2, hmacs }) + "\n"),
    facts: hmacs.map((hmac) => ({ hmac, evidence: f.evidence.facts[0]?.evidence })),
  };
  const setEvidence = async (selected: boolean, claimedOnly = false) => {
    const bytes = sealEvidence(
      {
        ...fullEvidence,
        ...(selected
          ? {
              candidateSha256: sha(JSON.stringify({ version: 2, hmacs: [f.hmac] }) + "\n"),
              facts: claimedOnly
                ? fullEvidence.facts
                : fullEvidence.facts.filter((row) => row.hmac === f.hmac),
            }
          : {}),
      },
      key,
    );
    await writeFile(f.railsPath, bytes);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
  };
  const subjectPath = path.join(f.dir, "subjects.json");
  const subjectBytes = JSON.stringify({ version: 1, hmacs: [f.hmac, f.hmac] }) + "\n";
  await writeFile(subjectPath, subjectBytes);
  const filterArgs = ["--subject-file", subjectPath, "--subject-sha", sha(subjectBytes)];
  await setEvidence(false);
  return { setEvidence, filterArgs, subjectSha: sha(subjectBytes), hmacs };
}

async function subjectChecksums(f: Awaited<ReturnType<typeof setup>>, excludeTarget: boolean) {
  const tables = await queryRows(
    f.db,
    "SELECT TABLE_NAME AS tableName FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME",
  );
  const contents: { table: string; rowCount: number; sha256: string }[] = [];
  await sequence(tables, async (entry) => {
    const table = z.string().parse(entry["tableName"]);
    const rows = (await queryRows(f.db, "SELECT * FROM " + identifier(table))).filter(
      (row) =>
        !excludeTarget ||
        (!(table === "egghead_User" && row["id"] === "target") &&
          !(table === "egghead_Account" && row["userId"] === "target")),
    );
    contents.push({
      table,
      rowCount: rows.length,
      sha256: sha(rows.map((row) => sha(row)).toSorted()),
    });
  });
  return contents;
}

void test("subject filtered handoff reports the full artifact hash separately from the selected hash", async () =>
  fixture(async (f) => {
    const scoped = await subjectFixture(f);
    const args = [...f.args];
    args.splice(args.indexOf("--schema-file"), 2);
    await sequence([[], scoped.filterArgs], async (filter) => {
      const out = path.join(f.dir, `handoff-${filter.length}.json`);
      assert.equal(
        await runCli([...args, ...filter, "--out", out], f.env, { http: emptyHttp, emit: f.emit }),
        2,
      );
      const report = z
        .object({
          mode: z.literal("evidence-required"),
          candidateSha: z.string(),
          selectedCandidateSha: z.string().optional(),
        })
        .parse(JSON.parse(await readFile(out, "utf8")));
      const bytes = await readFile(out + ".candidates.json");
      assert.equal(report.candidateSha, createHash("sha256").update(bytes).digest("hex"));
      assert.equal(
        report.candidateSha,
        sha(JSON.stringify({ version: 2, hmacs: scoped.hmacs }) + "\n"),
      );
      if (filter.length) {
        assert.equal(
          report.selectedCandidateSha,
          sha(JSON.stringify({ version: 2, hmacs: [f.hmac] }) + "\n"),
        );
        assert.notEqual(report.selectedCandidateSha, report.candidateSha);
      } else assert.equal(report.selectedCandidateSha, undefined);
    });
  }));

void test("subject filtered and unfiltered plans preserve shared provider and retained-owner conflicts", async (t) => {
  await sequence(["shared-provider", "overlapping-closure"] as const, async (mode) =>
    t.test(mode, async () =>
      fixture(async (f) => {
        const scoped = await subjectFixture(f);
        await scoped.setEvidence(false);
        let pairedHttp: typeof fetch = emptyHttp;
        if (mode === "shared-provider") {
          const full = railsEvidenceSchema.parse(
            openPlan(await readFile(f.railsPath, "utf8"), key, "rails-evidence"),
          );
          const peer = await suppressionHmac("second@example.invalid", key);
          const bytes = sealEvidence(
            {
              ...full,
              facts: full.facts.map((row) =>
                [f.hmac, peer].includes(row.hmac)
                  ? {
                      hmac: row.hmac,
                      evidence: Object.assign({}, row.evidence, {
                        customerIds: ["cus_subjectShared"],
                      }),
                    }
                  : row,
              ),
            },
            key,
          );
          await writeFile(f.railsPath, bytes);
          f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
          pairedHttp = async (raw) => {
            const url = new URL(raw instanceof Request ? raw.url : raw);
            if (url.searchParams.has("customer"))
              assert.equal(url.searchParams.get("customer"), "cus_subjectShared");
            return Response.json(
              url.pathname === "/v1/subscriptions"
                ? {
                    data: [
                      {
                        id: "sub_sharedFixture",
                        customer: "cus_subjectShared",
                        created: 100,
                        status: "active",
                      },
                    ],
                    has_more: false,
                  }
                : { data: [], has_more: false },
            );
          };
        } else {
          await f.db.execute(
            "INSERT INTO egghead_ContentResource(id,type,createdById,fields,createdAt,updatedAt) VALUES ('shared-retained-row','lesson','second',?,'2020-01-01','2020-01-01')",
            [JSON.stringify({ copiedIdentity: "erase@example.invalid" })],
          );
        }
        const before = await subjectChecksums(f, false);
        const outcomes: {
          group: string;
          blockers: string[];
          commitment: string;
          holdReasons: Record<string, number>;
        }[] = [];
        await sequence([[], scoped.filterArgs], async (filter) => {
          const out = path.join(f.dir, `paired-${mode}-${filter.length}.json`);
          const exit = await runCli([...f.args, ...filter, "--out", out], f.env, {
            http: pairedHttp,
            emit: f.emit,
          });
          assert.equal(exit, mode === "shared-provider" ? 4 : filter.length ? 3 : 0);
          const report = z
            .object({
              holdReasons: z.record(z.string(), z.number()),
              targets: z.array(
                z.object({
                  subject: z.string(),
                  group: z.string(),
                  blockers: z.array(z.string()),
                  commitment: z.string(),
                }),
              ),
            })
            .parse(JSON.parse(await readFile(out, "utf8")));
          const target = report.targets.find(
            (row) => row.subject === keyed("target", key).slice(0, 16),
          );
          assert.ok(target);
          // Commitment binds the full selected Candidate, including its private holdReason.
          outcomes.push({
            group: target.group,
            blockers: target.blockers,
            commitment: target.commitment,
            holdReasons: report.holdReasons,
          });
          assert.deepEqual(
            report.holdReasons,
            {},
            "These clocked fixtures have no pre-Axiom hold reason to conflate with peer totals",
          );
        });
        assert.equal(outcomes.length, 2);
        assert.deepEqual(outcomes[1], outcomes[0]);
        const selected = outcomes[1];
        assert.ok(selected);
        if (mode === "shared-provider") assert.equal(selected.group, "paid");
        else {
          assert.equal(selected.group, "held: unresolved coverage");
          assert.ok(
            selected.blockers.includes("shared content ownership: egghead_ContentResource"),
          );
          assert.ok(selected.blockers.includes("authored content requires individual review"));
        }
        console.log(
          JSON.stringify({
            event: "subject_r8_pair",
            mode,
            unfiltered: outcomes[0],
            filtered: selected,
            identical: true,
          }),
        );
        assert.deepEqual(await subjectChecksums(f, false), before);
      }),
    ),
  );
});

void test("subject filter native plans and applies exactly one of three candidates", async () =>
  fixture(async (f) => {
    const scoped = await subjectFixture(f);
    const before = await subjectChecksums(f, true);
    assert.equal(
      await runCli([...f.args, ...scoped.filterArgs, "--out", f.out], f.env, {
        http: emptyHttp,
        emit: f.emit,
      }),
      0,
    );
    const receipt = z
      .object({
        subjectSha256: z.string(),
        expectedDeleteCount: z.number(),
        targets: z.array(z.object({ subject: z.string(), prefix: z.string() })),
      })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.equal(receipt.subjectSha256, scoped.subjectSha);
    assert.equal(receipt.expectedDeleteCount, 1);
    assert.deepEqual(
      receipt.targets.map((row) => row.subject),
      [keyed("target", key).slice(0, 16)],
    );
    const sealed = z
      .object({ subjectSha256: z.string(), targets: z.array(z.object({ id: z.string() })) })
      .parse(openPlan(await readFile(f.out + ".sealed-plan", "utf8"), key));
    assert.equal(sealed.subjectSha256, scoped.subjectSha);
    assert.deepEqual(
      sealed.targets.map((row) => row.id),
      ["target"],
    );
    assert.deepEqual(JSON.parse(await readFile(f.out + ".candidates.json", "utf8")), {
      version: 2,
      hmacs: scoped.hmacs,
    });
    const apply = await f.applyArgs();
    assert.equal(
      await runCli([...apply.argv, ...scoped.filterArgs], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    assert.deepEqual(
      (await queryRows(f.db, "SELECT id FROM egghead_User ORDER BY id")).map((row) => row["id"]),
      ["clean", "second"],
    );
    assert.deepEqual(
      await subjectChecksums(f, true),
      before,
      "whole-table canonical checksums prove every non-subject row and every untouched table unchanged",
    );
    console.log(
      JSON.stringify({
        event: "subject_filter_apply",
        candidates: 3,
        selected: 1,
        remaining: 2,
        untouchedTableChecksums: before.length,
      }),
    );
  }));

void test("subject filter native refuses non-candidates, subset Rails sets and apply pin drift without writes", async (t) => {
  await sequence(
    [
      "noncandidate",
      "subset-evidence",
      "lying-full-evidence",
      "apply-changed",
      "apply-removed",
      "sealed-changed",
      "missing-pin",
      "empty",
      "malformed",
    ] as const,
    async (mode) => {
      await t.test(mode, async () =>
        fixture(async (f) => {
          const scoped = await subjectFixture(f);
          const before = await subjectChecksums(f, false);
          let argv = [...f.args, ...scoped.filterArgs, "--out", f.out],
            code = "SUBJECT_FILE_INVALID";
          if (mode === "noncandidate") {
            const p = path.join(f.dir, "noncandidate.json"),
              bytes = JSON.stringify({ version: 1, hmacs: [sha("not-a-candidate")] });
            await writeFile(p, bytes);
            argv = [...f.args, "--subject-file", p, "--subject-sha", sha(bytes), "--out", f.out];
            code = "SUBJECT_NOT_CANDIDATE";
          } else if (mode === "subset-evidence" || mode === "lying-full-evidence") {
            await scoped.setEvidence(true, mode === "lying-full-evidence");
            argv = [...f.args, ...scoped.filterArgs, "--out", f.out];
            code = "RAILS_CANDIDATE_SET_MISMATCH";
          } else if (mode.startsWith("apply-") || mode === "sealed-changed") {
            assert.equal(await runCli(argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
            argv = (await f.applyArgs()).argv;
            if (mode !== "apply-removed") argv.push(...scoped.filterArgs);
            if (mode === "apply-changed") {
              const p = path.join(f.dir, "changed.json"),
                bytes = JSON.stringify({ version: 1, hmacs: [f.hmac] });
              await writeFile(p, bytes);
              argv[argv.indexOf("--subject-file") + 1] = p;
              argv[argv.indexOf("--subject-sha") + 1] = sha(bytes);
            }
            if (mode === "sealed-changed") {
              const p = f.out + ".sealed-plan",
                value = z
                  .record(z.string(), z.unknown())
                  .parse(openPlan(await readFile(p, "utf8"), key));
              await writeFile(p, sealPlan({ ...value, subjectSha256: sha("different") }, key));
            }
            code = "SUBJECT_SHA_MISMATCH";
          } else if (mode === "missing-pin") {
            argv = [...f.args, "--subject-file", scoped.filterArgs[1] ?? "", "--out", f.out];
            code = "SUBJECT_FILE_PIN_REQUIRED";
          } else {
            const p = path.join(f.dir, "invalid.json"),
              bytes = mode === "empty" ? '{"version":1,"hmacs":[]}' : "not-json";
            await writeFile(p, bytes);
            argv = [...f.args, "--subject-file", p, "--subject-sha", sha(bytes), "--out", f.out];
          }
          await assert.rejects(
            runCli(argv, f.env, { http: emptyHttp, emit: f.emit }),
            (error: unknown) => error instanceof ErasureError && error.code === code,
          );
          assert.deepEqual(await subjectChecksums(f, false), before);
        }),
      );
    },
  );
});

void test("subject full fact set refusals leave no handoffs, and readback rejects unused Rails evidence", async (t) => {
  await sequence(["schema", "no-schema", "readback"] as const, async (pathMode) => {
    await sequence(["missing", "extra", "duplicate"] as const, async (mode) => {
      await t.test(`${pathMode}:${mode}`, async () =>
        fixture(async (f) => {
          const scoped = await subjectFixture(f);
          const full = railsEvidenceSchema.parse(
            openPlan(await readFile(f.railsPath, "utf8"), key, "rails-evidence"),
          );
          const first = full.facts[0];
          assert.ok(first);
          const facts =
            mode === "missing"
              ? full.facts.slice(1)
              : mode === "extra"
                ? [...full.facts, { ...first, hmac: sha("extra-subject") }]
                : [...full.facts, first];
          const bytes = sealEvidence({ ...full, facts }, key);
          await writeFile(f.railsPath, bytes);
          const argv = [...f.args];
          argv[argv.indexOf("--rails-sha") + 1] = sha(bytes);
          if (pathMode === "no-schema") argv.splice(argv.indexOf("--schema-file"), 2);
          if (pathMode === "readback")
            argv.push(
              "--readback-only",
              path.join(f.dir, "unused-readback.sealed"),
              "--readback-sha",
              sha("unused"),
            );
          const before = await subjectChecksums(f, false);
          await assert.rejects(
            runCli([...argv, ...scoped.filterArgs, "--out", f.out], f.env, {
              http: emptyHttp,
              emit: f.emit,
            }),
            pathMode === "readback"
              ? /READBACK_RAILS_EVIDENCE_NOT_USED/
              : /RAILS_CANDIDATE_SET_MISMATCH/,
          );
          assert.deepEqual(await subjectChecksums(f, false), before);
          await assert.rejects(readFile(f.out + ".candidates.json"), { code: "ENOENT" });
          await assert.rejects(readFile(f.out + ".live-schema.sql"), { code: "ENOENT" });
          await assert.rejects(readFile(f.out), { code: "ENOENT" });
        }),
      );
    });
  });
});

void test("subject filter native preserves global payload discovery and its holds", async () =>
  fixture(async (f) => {
    const scoped = await subjectFixture(f);
    await f.db.execute(
      "INSERT INTO egghead_ContentResource(id,type,createdById,fields,createdAt,updatedAt) VALUES ('outside-target','lesson','second',?,'2020-01-01','2020-01-01')",
      [JSON.stringify({ copiedIdentity: "erase@example.invalid" })],
    );
    const before = await subjectChecksums(f, false);
    assert.equal(
      await runCli([...f.args, ...scoped.filterArgs, "--out", f.out], f.env, {
        http: emptyHttp,
        emit: f.emit,
      }),
      3, // Existing all-held outcome: this is a candidate-local payload hold.
    );
    const receipt = await receiptData(f.out);
    assert.equal(receipt.expectedDeleteCount, 0);
    assert.equal(receipt.targets.length, 1);
    assert.ok(receipt.targets[0]?.blockers.includes("authored content requires individual review"));
    assert.deepEqual(await subjectChecksums(f, false), before);
  }));

void test("subject r2 filtered guard matrix", async (t) => {
  await sequence(
    [
      "authority-allowed",
      "authority-held",
      "preaxiom-allowed",
      "preaxiom-held",
      "returned-payer",
      "activity",
      "schema",
      "budget",
      "sentinel",
      "max-delete",
    ] as const,
    async (mode) => {
      await t.test(mode, async () =>
        fixture(async (f) => {
          const scoped = await subjectFixture(f);
          let filter = scoped.filterArgs;
          const rewriteFacts = async (evidence: unknown) => {
            const current = railsEvidenceSchema.parse(
              openPlan(await readFile(f.railsPath, "utf8"), key, "rails-evidence"),
            );
            const bytes = sealEvidence(
              {
                ...current,
                facts: current.facts.map((row) =>
                  row.hmac === f.hmac ? { hmac: row.hmac, evidence } : row,
                ),
              },
              key,
            );
            await writeFile(f.railsPath, bytes);
            f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
          };
          const known = f.evidence.facts[0]?.evidence;
          assert.ok(known);
          if (mode === "authority-held")
            await rewriteFacts({
              ...known,
              subscriptions: [{ createdAt: "2020-01-01T00:00:00.000Z", live: true }],
            });
          if (mode.startsWith("preaxiom") || mode === "budget") {
            await f.db.execute("UPDATE egghead_User SET fields=? WHERE id='target'", [
              '{"legacyRailsUserId":"17"}',
            ]);
            await rewriteFacts((await clocklessFixture()).facts);
            if (mode === "preaxiom-held")
              await f.db.execute(
                "INSERT INTO egghead_Session(sessionToken,userId,expires) VALUES ('subject-r2-session','target','2030-01-01')",
              );
          }
          if (mode === "returned-payer") {
            await f.db.execute(
              "UPDATE egghead_User SET emailVerified='2024-01-01' WHERE id='target'",
            );
            await rewriteFacts({
              ...known,
              subscriptions: [{ createdAt: "2020-01-01T00:00:00.000Z", live: true }],
            });
          }
          if (mode === "activity")
            await f.db.execute(
              "UPDATE egghead_User SET emailVerified='2024-01-01' WHERE id='target'",
            );
          if (mode === "schema")
            await writeFile(
              f.schemaPath,
              (await readFile(f.schemaPath, "utf8")) + "\n-- stale pin\n",
            );
          if (mode === "sentinel")
            await f.db.execute(
              "INSERT INTO egghead_Invite(id,inviteEmail,invitedById,createdAt) VALUES ('subject-sentinel','other@example.invalid','target','2020-01-01')",
            );
          if (mode === "max-delete" || mode === "budget") {
            if (mode === "max-delete") await scoped.setEvidence(false);
            const p = path.join(f.dir, "all-subjects.json"),
              bytes = JSON.stringify({ version: 1, hmacs: scoped.hmacs });
            await writeFile(p, bytes);
            filter = [
              "--subject-file",
              p,
              "--subject-sha",
              sha(bytes),
              ...(mode === "max-delete" ? ["--max-delete-users", "1"] : []),
            ];
          }
          const before = await subjectChecksums(f, false);
          const argv = [...f.args, ...filter, "--out", f.out];
          const beforeRead: NonNullable<CliDependencies["beforeRead"]> = async (phase, id, db) => {
            if (mode === "budget" && phase === "initial" && id === "target")
              await db.query("SELECT SLEEP(0.03)");
          };
          const deps: CliDependencies = {
            http: emptyHttp,
            emit: f.emit,
            beforeRead,
            ...(mode === "budget" ? { readBudgetMs: 1 } : {}),
          };
          if (mode.startsWith("preaxiom")) {
            await assert.rejects(runCli(argv, f.env, deps), /PRE_AXIOM_UNSELECTED_CLOSURES_UNREAD/);
            assert.deepEqual(await subjectChecksums(f, false), before);
            await assert.rejects(readFile(f.out), { code: "ENOENT" });
            console.log(
              JSON.stringify({
                event: "subject_r7_guard",
                guard: mode,
                refused: "PRE_AXIOM_UNSELECTED_CLOSURES_UNREAD",
                rowsChanged: 0,
              }),
            );
            return;
          }
          if (mode === "schema") {
            await assert.rejects(runCli(argv, f.env, deps), /SCHEMA_MISMATCH/);
            assert.deepEqual(await subjectChecksums(f, false), before);
            console.log(
              JSON.stringify({
                event: "subject_r2_guard",
                guard: mode,
                refused: "SCHEMA_MISMATCH",
                rowsChanged: 0,
              }),
            );
            return;
          }
          const exit = await runCli(argv, f.env, deps),
            receipt = await receiptData(f.out);
          const allowed = mode.endsWith("allowed") || mode === "sentinel" || mode === "max-delete";
          assert.equal(receipt.expectedDeleteCount, allowed ? 1 : 0);
          assert.equal(exit, allowed ? 0 : mode === "budget" ? 2 : 3);
          assert.equal(receipt.targets.length, mode === "max-delete" || mode === "budget" ? 3 : 1);
          if (mode === "authority-held") assert.equal(receipt.targets[0]?.group, "paid");
          const authority = z
            .object({
              holdReasons: z.record(z.string(), z.number()),
              authoritySources: z.record(z.string(), z.number()),
            })
            .parse(JSON.parse(await readFile(f.out, "utf8")));
          if (mode === "authority-allowed" || mode === "authority-held")
            assert.equal(authority.authoritySources["axiom-completed-deletion-start"], 1);
          if (mode === "returned-payer") assert.equal(receipt.targets[0]?.group, "paid");
          if (mode === "activity") assert.equal(receipt.targets[0]?.group, "returned");
          if (mode === "budget")
            assert.ok(receipt.targets[0]?.blockers.includes("PRE_AXIOM_PARTIAL_READ"));
          assert.deepEqual(await subjectChecksums(f, false), before);
          if (mode === "sentinel") {
            const apply = await f.applyArgs();
            await f.db.execute(
              "INSERT INTO egghead_User(id,email,createdAt) VALUES ('erased','collision@example.invalid','2020-01-01')",
            );
            const collisionBefore = await subjectChecksums(f, false);
            await assert.rejects(
              runCli([...apply.argv, ...filter], f.env, deps),
              /SENTINEL_COLLISION/,
            );
            assert.deepEqual(await subjectChecksums(f, false), collisionBefore);
          }
          if (mode === "max-delete") {
            assert.equal(
              receipt.targets.filter((row) => row.blockers.includes("BATCH_DEFERRED")).length,
              2,
            );
            const apply = await f.applyArgs();
            assert.equal(await runCli([...apply.argv, ...filter], f.env, deps), 0);
            assert.equal((await queryRows(f.db, "SELECT id FROM egghead_User")).length, 2);
          }
          console.log(
            JSON.stringify({
              event: "subject_r2_guard",
              guard: mode,
              expectedDeleteCount: receipt.expectedDeleteCount,
              groups: receipt.groups,
              blockers: receipt.targets.map((row) => row.blockers),
              authoritySources: authority.authoritySources,
              holdReasons: authority.holdReasons,
              sentinelApplyRefused: mode === "sentinel",
              selectedCapEnforced: mode === "max-delete",
            }),
          );
        }),
      );
    },
  );
});

void test("subject filter refuses unread clockless peers even for a clocked target; full selection keeps batch coverage", async () =>
  fixture(async (f) => {
    const scoped = await subjectFixture(f);
    await scoped.setEvidence(false);
    const full = railsEvidenceSchema.parse(
      openPlan(await readFile(f.railsPath, "utf8"), key, "rails-evidence"),
    );
    const peerHmac = await suppressionHmac("second@example.invalid", key);
    await f.db.execute("UPDATE egghead_User SET fields=? WHERE id='second'", [
      '{"legacyRailsUserId":"17"}',
    ]);
    const clockless = (await clocklessFixture()).facts;
    const bytes = sealEvidence(
      {
        ...full,
        facts: full.facts.map((row) =>
          row.hmac === peerHmac ? { hmac: row.hmac, evidence: clockless } : row,
        ),
      },
      key,
    );
    await writeFile(f.railsPath, bytes);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
    const before = await subjectChecksums(f, false);
    await assert.rejects(
      runCli([...f.args, ...scoped.filterArgs, "--out", f.out], f.env, {
        http: emptyHttp,
        emit: f.emit,
      }),
      /PRE_AXIOM_UNSELECTED_CLOSURES_UNREAD/,
    );
    await assert.rejects(readFile(f.out), { code: "ENOENT" });
    await assert.rejects(readFile(f.out + ".candidates.json"), { code: "ENOENT" });
    assert.deepEqual(await subjectChecksums(f, false), before);
    const file = path.join(f.dir, "full-selection.json"),
      manifest = JSON.stringify({ version: 1, hmacs: scoped.hmacs });
    await writeFile(file, manifest);
    assert.equal(
      await runCli(
        [...f.args, "--subject-file", file, "--subject-sha", sha(manifest), "--out", f.out],
        f.env,
        { http: emptyHttp, emit: f.emit },
      ),
      0,
    );
    assert.equal((await receiptData(f.out)).targets.length, 3);
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 3);
    assert.deepEqual(await subjectChecksums(f, false), before);
  }));

void test("subject creation census validates multiple batches, duplicate identities and a late final result", async (t) => {
  await sequence(["complete", "duplicate", "late-final"] as const, async (mode) =>
    t.test(mode, async () =>
      fixture(async (f) => {
        const ids = Array.from(
          { length: 101 },
          (_, i) => `census-${i.toString().padStart(3, "0")}`,
        );
        await f.db.execute(
          `INSERT INTO egghead_User(id,email,createdAt) VALUES ${ids.map(() => "(?,?,'2020-01-01')").join(",")}`,
          ids.flatMap((id) => [id, `${id}@example.invalid`]),
        );
        const matches = new Map(ids.map((id) => [id, { hmac: f.hmac, rawEmails: [] }]));
        const original = f.db.query.bind(f.db),
          deadlineAt = performance.now() + 10000;
        let clock = deadlineAt - 10000,
          calls = 0;
        const sizes: number[] = [];
        const timer = mock.method(performance, "now", () => clock);
        const spy = mock.method(
          f.db,
          "query",
          async (
            option: string | mysql.QueryOptions,
            values?: Parameters<typeof f.db.query>[1],
          ) => {
            calls++;
            sizes.push(Array.isArray(values) ? values.length : 0);
            const result =
              mode === "duplicate" && calls === 2
                ? await original("SELECT id,createdAt FROM egghead_User WHERE id='census-000'")
                : await original(typeof option === "string" ? { sql: option } : option, values);
            if (mode === "late-final" && calls === 2) clock = deadlineAt + 1;
            return result;
          },
        );
        try {
          if (mode === "complete")
            assert.equal(
              (await readCreationCensus(f.db, matches, deadlineAt))["egghead_User"]?.length,
              101,
            );
          else
            await assert.rejects(
              readCreationCensus(f.db, matches, deadlineAt),
              mode === "duplicate"
                ? /TEMPORAL_CENSUS_INCOMPLETE/
                : /TEMPORAL_CENSUS_READ_BUDGET_EXCEEDED/,
            );
          assert.equal(calls, 2);
          assert.deepEqual(sizes, [100, 1]);
        } finally {
          spy.mock.restore();
          timer.mock.restore();
        }
      }),
    ),
  );
});

void test("subject filter SOURCE_DATE_MISSING includes an unselected malformed census date", async () =>
  fixture(async (f) => {
    const scoped = await subjectFixture(f);
    await f.db.query("ALTER TABLE egghead_User MODIFY createdAt varchar(40) NULL");
    await f.db.execute("UPDATE egghead_User SET createdAt='unparseable-date' WHERE id='second'");
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    const before = await subjectChecksums(f, false);
    await sequence([[], scoped.filterArgs], async (filter) => {
      const out = path.join(f.dir, `missing-census-${filter.length}.json`);
      assert.equal(
        await runCli([...f.args, ...filter, "--out", out], f.env, {
          http: emptyHttp,
          emit: f.emit,
        }),
        2,
      );
      const result = z.object({ code: z.string() }).parse(JSON.parse(await readFile(out, "utf8")));
      assert.equal(result.code, "SOURCE_DATE_MISSING");
      await assert.rejects(readFile(out + ".sealed-plan"), { code: "ENOENT" });
    });
    assert.deepEqual(await subjectChecksums(f, false), before);
  }));

void test("subject creation census refuses expired budgets and missing discovered users", async () =>
  fixture(async (f) => {
    await subjectFixture(f);
    const census = await discover(f.db, await inventory(f.db), key);
    await assert.rejects(
      readCreationCensus(f.db, census.matches, -1),
      /TEMPORAL_CENSUS_READ_BUDGET_EXCEEDED/,
    );
    const complete = await readCreationCensus(f.db, census.matches, performance.now() + 10000);
    assert.equal(complete["egghead_User"]?.length, 3);
    assert.ok(
      complete["egghead_User"]?.every(
        (row) => Object.keys(row).toSorted().join(",") === "createdAt,id",
      ),
    );
    await f.db.execute("DELETE FROM egghead_User WHERE id='second'");
    await assert.rejects(
      readCreationCensus(f.db, census.matches, performance.now() + 10000),
      /TEMPORAL_CENSUS_INCOMPLETE/,
    );
  }));

void test("subject filter keeps global creation clusters while reviewing only selected subjects", async () =>
  fixture(async (f) => {
    const scoped = await subjectFixture(f);
    await f.db.execute("UPDATE egghead_User SET createdAt='2020-01-02 00:00:00'");
    const before = await subjectChecksums(f, false);
    await sequence([1, 2, 3], async (count) => {
      const selected =
        count === 1
          ? [f.hmac]
          : count === 2
            ? [f.hmac, scoped.hmacs.find((hmac) => hmac !== f.hmac)]
            : scoped.hmacs;
      const bytes = JSON.stringify({ version: 1, hmacs: selected });
      const file = path.join(f.dir, `cluster-subjects-${count}.json`),
        out = path.join(f.dir, `cluster-${count}.json`);
      await writeFile(file, bytes);
      assert.equal(
        await runCli(
          [...f.args, "--subject-file", file, "--subject-sha", sha(bytes), "--out", out],
          f.env,
          { http: emptyHttp, emit: f.emit },
        ),
        2,
      );
      const result = z
        .object({ code: z.string(), mode: z.string() })
        .parse(JSON.parse(await readFile(out, "utf8")));
      assert.equal(result.code, "IMPORT_SHAPED_DATES_REQUIRE_REVIEW");
      assert.equal(result.mode, "dates-refused");
      await assert.rejects(readFile(out + ".sealed-plan"), { code: "ENOENT" });
    });
    const unfiltered = path.join(f.dir, "cluster-unfiltered.json");
    assert.equal(
      await runCli([...f.args, "--out", unfiltered], f.env, { http: emptyHttp, emit: f.emit }),
      2,
    );
    assert.ok((await readFile(unfiltered, "utf8")).includes("IMPORT_SHAPED_DATES_REQUIRE_REVIEW"));
    const exceptions = path.join(f.dir, "cluster-reviewed.json"),
      bytes = JSON.stringify({
        version: 1,
        approval: "desk-fixture-review",
        subjects: [keyed("target", key).slice(0, 16)],
      });
    await writeFile(exceptions, bytes);
    const reviewed = [
      ...f.args,
      ...scoped.filterArgs,
      "--creation-exceptions",
      exceptions,
      "--creation-exceptions-sha",
      sha(bytes),
    ];
    assert.equal(
      await runCli([...reviewed, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    const audit = await receiptData(f.out);
    assert.equal(audit.expectedDeleteCount, 1);
    assert.equal(audit.targets.length, 1);
    assert.deepEqual(await subjectChecksums(f, false), before);
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(
        [
          ...apply.argv,
          ...scoped.filterArgs,
          "--creation-exceptions",
          exceptions,
          "--creation-exceptions-sha",
          sha(bytes),
        ],
        f.env,
        { http: emptyHttp, emit: f.emit },
      ),
      0,
    );
    assert.deepEqual(
      (await queryRows(f.db, "SELECT id FROM egghead_User ORDER BY id")).map((row) => row["id"]),
      ["clean", "second"],
    );
  }));

void test("subject filter apply freshly catches a creation cluster formed after dry run", async () =>
  fixture(async (f) => {
    const scoped = await subjectFixture(f);
    await f.db.execute(
      "UPDATE egghead_User SET createdAt='2020-01-02 00:00:00' WHERE id IN ('target','clean')",
    );
    assert.equal(
      await runCli([...f.args, ...scoped.filterArgs, "--out", f.out], f.env, {
        http: emptyHttp,
        emit: f.emit,
      }),
      0,
    );
    await f.db.execute(
      "INSERT INTO egghead_User(id,email,createdAt) VALUES ('new-peer','new-peer@example.invalid','2020-01-02 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-01')",
      [await suppressionHmac("new-peer@example.invalid", key)],
    );
    await refreshEvidence(f);
    const before = await subjectChecksums(f, false),
      apply = await f.applyArgs();
    await assert.rejects(
      runCli([...apply.argv, ...scoped.filterArgs], f.env, { http: emptyHttp, emit: f.emit }),
      /IMPORT_SHAPED_DATES_REQUIRE_REVIEW/,
    );
    assert.deepEqual(await subjectChecksums(f, false), before);
  }));

void test("subject filter native unfiltered output remains the complete original three-subject plan", async () =>
  fixture(async (f) => {
    const scoped = await subjectFixture(f);
    await scoped.setEvidence(false);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    const receipt = z
      .object({
        expectedDeleteCount: z.number(),
        candidateSha256: z.string(),
        targets: z.array(z.object({ subject: z.string() })),
      })
      .passthrough()
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.equal(receipt.expectedDeleteCount, 3);
    assert.equal("subjectSha256" in receipt, false);
    assert.deepEqual(
      receipt.targets.map((row) => row.subject).toSorted(),
      ["target", "clean", "second"].map((id) => keyed(id, key).slice(0, 16)).toSorted(),
    );
    const sealed = z
      .object({ targets: z.array(z.object({ id: z.string() })) })
      .passthrough()
      .parse(openPlan(await readFile(f.out + ".sealed-plan", "utf8"), key));
    assert.equal("subjectSha256" in sealed, false);
    assert.equal(sealed.targets.length, 3);
    assert.equal(
      receipt.candidateSha256,
      sha(JSON.stringify({ version: 2, hmacs: scoped.hmacs }) + "\n"),
    );
  }));

void test("preaxiom r4 native plan to apply refuses incomplete closure and batch blockers with zero deletes", async (t) => {
  await sequence(["closure", "stripe"] as const, async (mode) => {
    await t.test(mode, async () =>
      fixture(async (f) => {
        await f.db.execute("DELETE FROM egghead_Purchase WHERE id='money'");
        await addCleanSubject(f);
        await f.db.execute("UPDATE egghead_User SET fields=? WHERE id='target'", [
          '{"legacyRailsUserId":"17"}',
        ]);
        await f.db.execute("UPDATE egghead_User SET fields=? WHERE id='clean'", [
          '{"legacyRailsUserId":"18"}',
        ]);
        const peerHmac = await suppressionHmac("clean@example.invalid", key);
        const clockless = await clocklessFixture(),
          binding = clockless.facts.preAxiomBindings?.[0];
        assert.ok(binding);
        const subjects = [
          { hmac: f.hmac, railsId: "17" },
          { hmac: peerHmac, railsId: "18" },
        ];
        const bytes = sealEvidence(
          {
            ...f.evidence,
            capturedAt: new Date().toISOString(),
            candidateSha256: sha(
              JSON.stringify({
                version: 2,
                hmacs: subjects.map((subject) => subject.hmac).toSorted(),
              }) + "\n",
            ),
            facts: subjects.map((subject) => ({
              hmac: subject.hmac,
              evidence: {
                ...clockless.facts,
                resolvedRailsUserId: subject.railsId,
                preAxiomBindings: [{ ...binding, railsUserId: subject.railsId }],
              },
            })),
          },
          key,
        );
        await writeFile(f.railsPath, bytes);
        f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
        assert.equal(
          await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
          0,
        );
        assert.equal(
          (await receiptData(f.out)).expectedDeleteCount,
          2,
          "real clean baseline approves both clockless subjects",
        );
        const apply = await f.applyArgs();
        const before = await queryRows(
          f.db,
          "SELECT id,email,fields FROM egghead_User WHERE id IN ('target','clean') ORDER BY id",
        );
        let mutationCalls = 0,
          closureFailures = 0;
        const deps: CliDependencies = {
          emit: f.emit,
          http: async (raw, init) => {
            assert.equal(init?.method, "GET");
            const url = new URL(raw instanceof Request ? raw.url : raw);
            if (mode === "stripe" && url.pathname === "/v1/disputes")
              return Response.json({}, { status: 403 });
            return Response.json({ data: [], has_more: false });
          },
          beforeRead: async (phase, id) => {
            if (mode === "closure" && phase === "initial" && id === "target") {
              closureFailures++;
              throw new ReadTimeoutError("r4.incomplete_closure");
            }
          },
          beforeMutations: async () => {
            mutationCalls++;
          },
        };
        const heldOut = path.join(f.dir, `${mode}-held.json`);
        assert.equal(await runCli([...f.args, "--out", heldOut], f.env, deps), 2);
        const held = await receiptData(heldOut),
          diagnostic = z
            .object({ blockers: z.array(z.string()), readyForApply: z.boolean() })
            .parse(JSON.parse(await readFile(heldOut, "utf8")));
        assert.equal(held.expectedDeleteCount, 0);
        assert.equal(held.targets.length, 2);
        assert.ok(
          held.targets.every(
            (target) =>
              target.group !== "delete" && target.blockers.includes("PRE_AXIOM_PARTIAL_READ"),
          ),
        );
        assert.ok(diagnostic.blockers.includes("PRE_AXIOM_PARTIAL_READ"));
        assert.equal(diagnostic.readyForApply, false);
        await assert.rejects(
          runCli(apply.argv, f.env, deps),
          mode === "closure" ? /COVERAGE_UNRESOLVED/ : /NOTHING_DELETABLE/,
        );
        const after = await queryRows(
          f.db,
          "SELECT id,email,fields FROM egghead_User WHERE id IN ('target','clean') ORDER BY id",
        );
        assert.equal(before.length, 2);
        assert.deepEqual(after, before);
        assert.equal(mutationCalls, 0);
        assert.equal(closureFailures, mode === "closure" ? 2 : 0);
        console.log(
          JSON.stringify({
            event: "preaxiom_r4_native_apply_guard",
            mode,
            baselineDeletes: 2,
            heldDeletes: held.expectedDeleteCount,
            batchBlockers: diagnostic.blockers,
            mutationCalls,
            deletedRows: before.length - after.length,
            retainedUsers: after.length,
            applyRefused: true,
          }),
        );
      }),
    );
  });
});

void test("bounded pages use actual live indexes and visit composite and empty-filter windows without gaps", async () =>
  fixture(async (f) => {
    const count = 4000;
    await sequence(
      Array.from({ length: count / 250 }, (_, batch) => batch),
      async (batch) => {
        const ids = Array.from({ length: 250 }, (_, index) =>
          String(batch * 250 + index).padStart(6, "0"),
        );
        await f.db.query(
          "INSERT INTO egghead_MerchantCharge(id,userId,identifier,merchantAccountId,merchantProductId,merchantCustomerId) VALUES " +
            ids.map(() => "(?, 'unrelated', ?, 'fixture', 'fixture', 'fixture')").join(","),
          ids.flatMap((id) => ["charge_" + id, "ch_" + id]),
        );
        await f.db.query(
          "INSERT INTO egghead_Account(provider,providerAccountId,userId,type) VALUES " +
            ids.map(() => "(?,?,?,'oauth')").join(","),
          ids.flatMap((id) => ["provider_" + (Number(id) % 3), id, "unrelated"]),
        );
        await f.db.query(
          "INSERT INTO egghead_Purchase(id,userId,productId,totalAmount,status) VALUES " +
            ids.map(() => "(?,?,?,0,?)").join(","),
          ids.flatMap((id) => [
            "purchase_" + id,
            Number(id) % 2 ? "unrelated" : "TaRgEt",
            "product_" + (Number(id) % 7),
            Number(id) % 3 ? "Valid" : "Refunded",
          ]),
        );
      },
    );
    const columns = await inventory(f.db);
    const slow = await readAccess(f.db, "egghead_MerchantCharge", ["id"], "`userId` IN (?)");
    assert.equal(slow.windowed, true);
    const boundary = afterKey(["id"], ["charge_000250"]);
    const windowSql = pageSql({
      table: "egghead_MerchantCharge",
      select: ["id"],
      order: ["id"],
      index: "PRIMARY",
      where: boundary.where,
    });
    const windowPlan = await queryRows(f.db, "EXPLAIN " + windowSql, boundary.values);
    assert.equal(windowPlan[0]?.["key"], "PRIMARY");
    assert.equal(windowPlan[0]?.["type"], "range");
    const keys = await queryRows(f.db, windowSql, boundary.values);
    assert.equal(keys.length, READ_PAGE_SIZE);
    const batches = primaryKeyBatches(columns, "egghead_MerchantCharge", keys);
    const filterSql = pageSql({
      table: "egghead_MerchantCharge",
      select: ["id"],
      order: ["id"],
      index: "PRIMARY",
      where: "(" + batches.map((batch) => batch.where).join(" OR ") + ") AND `userId` IN (?)",
    });
    const filteredPlan = await queryRows(f.db, "EXPLAIN " + filterSql, [
      ...batches.flatMap((batch) => batch.values),
      "missing",
    ]);
    assert.equal(filteredPlan[0]?.["key"], "PRIMARY");
    assert.equal(filteredPlan[0]?.["type"], "range");
    assert.ok(Number(filteredPlan[0]?.["rows"]) <= READ_PAGE_SIZE * 2);
    let empty = 0;
    await walk({
      db: f.db,
      columns,
      table: "egghead_MerchantCharge",
      select: ["id"],
      filter: "`userId` IN (?)",
      values: ["missing"],
      page: async (rows) => {
        empty += rows.length;
      },
    });
    assert.equal(empty, 0);
    const ids: string[] = [];
    await walk({
      db: f.db,
      columns,
      table: "egghead_Account",
      select: ["providerAccountId"],
      page: async (rows) => {
        ids.push(...rows.map((row) => z.string().parse(row["providerAccountId"])));
      },
    });
    assert.equal(ids.length, count);
    assert.equal(new Set(ids).size, count);
    const composite = afterKey(["provider", "providerAccountId"], ["provider_1", "000100"]);
    const compositePlan = await queryRows(
      f.db,
      "EXPLAIN " +
        pageSql({
          table: "egghead_Account",
          select: ["provider", "providerAccountId"],
          index: "PRIMARY",
          order: ["provider", "providerAccountId"],
          where: composite.where,
        }),
      composite.values,
    );
    assert.equal(compositePlan[0]?.["type"], "range");
    assert.equal(compositePlan[0]?.["key"], "PRIMARY");
    assert.ok(Number(compositePlan[0]?.["key_len"]) > 1000);
    const fast = await readAccess(f.db, "egghead_Purchase", ["id"], "`userId` IN (?)");
    assert.equal(fast.windowed, false);
    assert.equal(fast.index, "idx_Purchase_on_userId_status_productId");
    const fastSql = pageSql({
      table: "egghead_Purchase",
      select: ["id", ...fast.order.map(identifier)],
      order: fast.order,
      index: fast.index,
      where: "`userId` IN (?)",
    });
    const fastPlan = await queryRows(f.db, "EXPLAIN " + fastSql, ["target"]);
    assert.equal(fastPlan[0]?.["key"], fast.index);
    assert.equal(z.string().parse(fastPlan[0]?.["Extra"]).includes("filesort"), false);
    const purchases: string[] = [];
    await walk({
      db: f.db,
      columns,
      table: "egghead_Purchase",
      select: ["id"],
      filter: "`userId` IN (?)",
      values: ["target"],
      page: async (rows) => {
        purchases.push(...rows.map((row) => z.string().parse(row["id"])));
      },
    });
    assert.equal(purchases.length, count / 2 + 1);
    assert.equal(new Set(purchases).size, purchases.length);
    assert.deepEqual(afterKey(["a", "b"], ["x", null]), {
      where: "((`a` > ?) OR (`a` <=> ? AND `b` IS NOT NULL))",
      values: ["x", "x"],
    });
  }));
void test("composite keysets replace a forty-thousand-row tuple scan with a true primary range", async () =>
  fixture(async (f) => {
    await sequence(
      Array.from({ length: 40 }, (_, batch) => batch),
      async (batch) => {
        const values = Array.from({ length: 1000 }, (_, index) => batch * 1000 + index);
        await f.db.query(
          "INSERT INTO egghead_ResourceProgress(userId,resourceId,fields) VALUES " +
            values.map(() => "(?,?,'{}')").join(","),
          values.flatMap((value) => [
            "scan_" + String(Math.floor(value / 400)).padStart(4, "0"),
            "resource_" + String(value).padStart(6, "0"),
          ]),
        );
      },
    );
    await f.db.query(
      "INSERT INTO egghead_ContentResourceResource(resourceOfId,resourceId) SELECT userId,resourceId FROM egghead_ResourceProgress",
    );
    await sequence(
      [
        {
          table: "egghead_ResourceProgress",
          keys: ["userId", "resourceId"],
          select: ["userId", "resourceId", "fields", "organizationId", "organizationMembershipId"],
        },
        {
          table: "egghead_ContentResourceResource",
          keys: ["resourceOfId", "resourceId"],
          select: ["resourceOfId", "resourceId", "metadata", "organizationId"],
        },
      ],
      async ({ table, keys, select }) => {
        const cursor = ["scan_0075", "resource_030100"];
        const oldSql =
          "SELECT " +
          select.map(identifier).join(",") +
          " FROM " +
          identifier(table) +
          " WHERE 1=1 AND (" +
          keys.map(identifier).join(",") +
          ") > (?,?) ORDER BY " +
          keys.map(identifier).join(",") +
          " LIMIT 250";
        const oldPlan = await queryRows(f.db, "EXPLAIN " + oldSql, cursor);
        // Red control: the old production shape scans PRIMARY, rather than seeking a range.
        assert.equal(oldPlan[0]?.["key"], "PRIMARY");
        assert.equal(oldPlan[0]?.["type"], "index");
        const boundary = afterKey(keys, cursor);
        const sql = pageSql({
          table,
          select: select.map(identifier),
          index: "PRIMARY",
          order: keys,
          where: "1=1 AND " + boundary.where,
        });
        const plan = await queryRows(f.db, "EXPLAIN " + sql, boundary.values);
        assert.equal(plan[0]?.["type"], "range");
        assert.equal(plan[0]?.["key"], "PRIMARY");
        assert.ok(Number(plan[0]?.["key_len"]) > 1000);
        // Insights normalizes the original literal 1=1 to ?=?. It is not a hidden filter.
        const parameterSql = pageSql({
          table,
          select: select.map(identifier),
          index: "PRIMARY",
          order: keys,
          where: "? = ? AND " + boundary.where,
        });
        const constantPlan = await queryRows(f.db, "EXPLAIN " + parameterSql, [
          1,
          1,
          ...boundary.values,
        ]);
        assert.equal(constantPlan[0]?.["type"], "range");
        assert.equal(constantPlan[0]?.["key"], "PRIMARY");
        const reads = async () =>
          Number(
            (await queryRows(f.db, "SHOW SESSION STATUS LIKE 'Handler_read_next'"))[0]?.["Value"],
          );
        const beforeOld = await reads();
        const oldRows = await queryRows(f.db, oldSql, cursor);
        const oldNext = (await reads()) - beforeOld;
        const beforeNew = await reads();
        const newRows = await queryRows(f.db, sql, boundary.values);
        const newNext = (await reads()) - beforeNew;
        assert.deepEqual(newRows, oldRows);
        assert.equal(newRows.length, READ_PAGE_SIZE);
        assert.ok(oldNext > 20_000, "red control must actually advance over the old prefix");
        assert.ok(
          newNext <= READ_PAGE_SIZE + 4,
          "the replacement must seek, not merely claim PRIMARY while rescanning",
        );
        console.log(
          JSON.stringify({
            event: "keyset_range_probe",
            table,
            syntheticRows: 40_000,
            oldAccess: oldPlan[0]?.["type"],
            newAccess: plan[0]?.["type"],
            oldHandlerNext: oldNext,
            newHandlerNext: newNext,
            constantTrueAccess: constantPlan[0]?.["type"],
          }),
        );
      },
    );
  }));
void test("bounded pages honor physical primary order and nullable secondary cursors", async () =>
  fixture(async (f) => {
    await f.db.query(
      "CREATE TABLE egghead_PageProbe(z varchar(16) NOT NULL,a varchar(16) NOT NULL,owner varchar(16) NOT NULL,maybe varchar(16) NULL,PRIMARY KEY(a,z),KEY owner_sort(owner,maybe))",
    );
    await sequence([0, 1, 2], async (batch) => {
      const values = Array.from({ length: 200 }, (_, index) => batch * 200 + index);
      await f.db.query(
        "INSERT INTO egghead_PageProbe(z,a,owner,maybe) VALUES " +
          values.map(() => "(?,?,'target',?)").join(","),
        values.flatMap((value) => [
          String(value).padStart(6, "0"),
          value % 2 ? "b" : "a",
          value < 300 ? null : "later",
        ]),
      );
    });
    const columns = await inventory(f.db);
    const keys = columns
      .filter((column) => column.table === "egghead_PageProbe" && column.primary)
      .map((column) => column.column);
    assert.deepEqual(keys, ["z", "a"]);
    const access = await readAccess(f.db, "egghead_PageProbe", keys, "`owner` IN (?)");
    assert.deepEqual(access.primary, ["a", "z"]);
    assert.deepEqual(access.order, ["owner", "maybe", "a", "z"]);
    const visited: string[] = [];
    await walk({
      db: f.db,
      columns,
      table: "egghead_PageProbe",
      select: ["z", "a", "maybe"],
      filter: "`owner` IN (?)",
      values: ["target"],
      page: async (rows) => {
        visited.push(...rows.map((row) => JSON.stringify([row["a"], row["z"]])));
      },
    });
    assert.equal(visited.length, 600);
    assert.equal(new Set(visited).size, 600);
    const full: string[] = [];
    await walk({
      db: f.db,
      columns,
      table: "egghead_PageProbe",
      select: ["z", "a"],
      page: async (rows) => {
        full.push(...rows.map((row) => JSON.stringify([row["a"], row["z"]])));
      },
    });
    assert.equal(full.length, 600);
    assert.equal(new Set(full).size, 600);
  }));
void test("named timeout strips SQL and parameters from the real mysql2 failure", async () =>
  fixture(async (f) => {
    const reader = await connect(f.raw);
    try {
      await assert.rejects(
        queryRows(
          reader,
          "SELECT IF(? IS NULL,0,SLEEP(0.1)) AS waitValue",
          ["sensitive@example.invalid"],
          5,
          "probe.slow_read",
        ),
        (error: unknown) => {
          assert.ok(error instanceof ReadTimeoutError);
          assert.equal(errorCode(error), "DB_READ_TIMEOUT:probe.slow_read");
          assert.equal(JSON.stringify(error).includes("sensitive"), false);
          assert.equal(error.message.includes("SELECT"), false);
          return true;
        },
      );
    } finally {
      await reader.end().catch(() => undefined);
    }
  }));
void test("named timeout holds one candidate and reconnects so another candidate finishes", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await refreshEvidence(f);
    const events: unknown[] = [];
    let injected = false;
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, {
        http: f.http,
        emit: (event) => {
          events.push(event);
        },
        beforeRead: async (phase, id, db) => {
          if (phase === "initial" && id === "target" && !injected) {
            injected = true;
            await queryRows(db, "SELECT SLEEP(0.1) AS waitValue", [], 5, "probe.candidate_read");
          }
        },
      }),
      0,
    );
    assert.equal(injected, true);
    const receipt = await receiptData(f.out);
    assert.equal(receipt.expectedDeleteCount, 1);
    assert.equal(receipt.blockerCounts["TRANSACTION_READ_BUDGET_EXCEEDED"], 1);
    assert.ok(
      events
        .map((event) => JSON.stringify(event))
        .join("\n")
        .includes("DB_READ_TIMEOUT:probe.candidate_read"),
    );
    assert.equal(
      (await queryRows(f.db, "SELECT id FROM egghead_User WHERE id IN ('target','clean')")).length,
      2,
    );
  }));
void test("named discovery timeout holds established candidates instead of claiming an unread page is empty", async () =>
  fixture(async (f) => {
    const reader = await connect(f.raw);
    const columns = await inventory(reader);
    await readAccess(reader, "egghead_MerchantCharge", ["id"], "`userId` IN (?)");
    await f.db.query("LOCK TABLES egghead_MerchantCharge WRITE");
    try {
      const errors: string[] = [];
      const result = await discover(reader, columns, key, {
        onReadTimeout: async (error) => {
          errors.push(errorCode(error));
        },
      });
      assert.equal(result.matches.size, 1);
      assert.equal(errors.length, 1);
      assert.match(errors[0] ?? "", /^DB_READ_TIMEOUT:walk.egghead_MerchantCharge.window$/);
      assert.ok(
        result.userBlockers.get("target")?.some((code) => code.includes(errors[0] ?? "missing")),
      );
      assert.ok(result.blockers.some((code) => code.startsWith("DISCOVERY_READ_BUDGET_EXCEEDED:")));
    } finally {
      await f.db.query("UNLOCK TABLES");
      await reader.end().catch(() => undefined);
    }
  }));
void test("named timeout during an incomplete census writes an explicit zero-delete non-approval diagnostic", async () =>
  fixture(async (f) => {
    await f.db.query("LOCK TABLES egghead_Account WRITE");
    try {
      assert.equal(await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit }), 3);
      const diagnostic = JSON.parse(await readFile(f.out, "utf8"));
      assert.equal(diagnostic.mode, "held: incomplete read");
      assert.equal(diagnostic.expectedDeleteCount, 0);
      assert.equal(diagnostic.readyForApply, false);
      assert.match(diagnostic.code, /^DB_READ_TIMEOUT:/);
      await assert.rejects(readFile(f.out + ".sealed-plan"), /ENOENT/);
    } finally {
      await f.db.query("UNLOCK TABLES");
    }
  }));
void test("retained metadata, Invite fields, and other membership fields hold only their user; malformed JSON is local", async () => {
  await sequence(["money", "invite", "membership", "malformed"], async (kind) =>
    fixture(async (f) => {
      await f.db.execute(
        "INSERT INTO egghead_User (id,email,createdAt) VALUES ('clean','clean@example.invalid','2020-01-03 00:00:00')",
      );
      const cleanHmac = await suppressionHmac("clean@example.invalid", key);
      await f.db.execute(
        "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 00:00:00')",
        [cleanHmac],
      );
      if (kind === "money") {
        await f.db.query("ALTER TABLE egghead_Purchase ADD metadata JSON");
        await f.db.execute("UPDATE egghead_Purchase SET metadata=? WHERE id='money'", [
          JSON.stringify({ email: "erase@example.invalid", stripeCustomerId: "cus_metadata" }),
        ]);
      }
      if (kind === "invite") {
        await f.db.query("ALTER TABLE egghead_Invite ADD fields JSON");
        await f.db.execute(
          "INSERT INTO egghead_Invite(id,inviteEmail,userId,fields) VALUES ('invite','erase@example.invalid','target',?)",
          [JSON.stringify({ email: "erase@example.invalid" })],
        );
      }
      if (kind === "membership")
        await f.db.execute(
          "INSERT INTO egghead_OrganizationMembership(id,userId,invitedById,fields) VALUES ('member','someone','target',?)",
          [JSON.stringify({ email: "erase@example.invalid" })],
        );
      if (kind === "malformed") {
        await f.db.query("ALTER TABLE egghead_Purchase MODIFY fields LONGTEXT");
        await f.db.execute("UPDATE egghead_Purchase SET fields='not-json' WHERE id='money'");
      }
      // Identity-only money metadata is scrubbed; unresolved retained copies and malformed data hold.
      await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
      await refreshEvidence(f);
      await f.dry();
      const receipt = await receiptData(f.out);
      const target = receipt.targets.find(
        (row) => row.subject === keyed("target", key).slice(0, 16),
      );
      assert.ok(target);
      assert.equal(target.group, kind === "money" ? "delete" : "held: unresolved coverage");
      assert.equal(
        receipt.targets.find((row) => row.subject === keyed("clean", key).slice(0, 16))?.group,
        "delete",
      );
      if (kind === "malformed")
        assert.ok(
          Object.keys(receipt.blockerCounts).some((code) => code.startsWith("MALFORMED_JSON")),
        );
      const apply = await f.applyArgs();
      assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
      if (kind === "money")
        assert.equal(
          (await queryRows(f.db, "SELECT metadata FROM egghead_Purchase WHERE id='money'"))[0]?.[
            "metadata"
          ],
          '{"stripeCustomerId": "cus_metadata"}',
        );
      else
        assert.equal(
          (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.[
            "n"
          ],
          1,
        );
    }),
  );
});
void test("post-apply rediscovery catches an unplanned retained email and does not certify clean readback", async () =>
  fixture(async (f) => {
    await f.db.query(
      "CREATE TABLE egghead_OpaqueArchive (id varchar(32) PRIMARY KEY, payload JSON)",
    );
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    await f.dry();
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeTransaction: async (_candidate, db) => {
          await sequence(
            [...wrappedEmails, "erase@example.invalid."].map((email, index) => ({ email, index })),
            async ({ email, index }) => {
              await db.execute("INSERT INTO egghead_OpaqueArchive(id,payload) VALUES (?,?)", [
                String(index),
                JSON.stringify({ note: `Contact ${email}` }),
              ]);
            },
          );
        },
      }),
      /FINAL_SUPPRESSION_REDISCOVERY_FAILED/,
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.ok(journal.includes("user_committed"));
    assert.ok(journal.includes("FINAL_SUPPRESSION_REDISCOVERY_FAILED"));
    const scans = journal
      .trim()
      .split("\n")
      .map((line) =>
        z
          .object({ event: z.string(), remainingEmailHits: z.number().optional() })
          .parse(JSON.parse(line)),
      )
      .find((event) => event.event === "rediscovery");
    assert.equal(scans?.remainingEmailHits, wrappedEmails.length + 1);
    assert.equal(journal.includes("clean_readback"), false);
  }));
void test("paid charges after erasure on a canceled subscription are held, never a return; unpaid charges do not count", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_MerchantCustomer(id,userId,merchantAccountId,identifier,createdAt) VALUES ('mc','target','account','cus_saved','2020-01-01 00:00:00')",
    );

    const faults: unknown[] = [];
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, {
        http: chargeBilling,
        emit: (entry) => {
          faults.push(entry);
        },
      }),
      4,
    );
    const faultsFile = await readFile(`${f.out}.faults.jsonl`, "utf8");
    assert.ok(faultsFile.includes("charge_after_erasure"));
    assert.ok(
      z
        .object({ supportFaults: z.array(z.unknown()) })
        .parse(JSON.parse(await readFile(f.out, "utf8"))).supportFaults.length > 0,
    );
    const receipt = await receiptData(f.out);
    assert.equal(receipt.groups["charged after erasure"], 1);
    assert.equal(receipt.groups["returned"], 0);
    assert.equal(receipt.paidChargesAfterErasure, 1);
    assert.equal(receipt.expectedDeleteCount, 0);
    assert.equal(
      faults.filter((entry) => JSON.stringify(entry).includes("charge_after_erasure")).length,
      1,
    );
  }));
async function refreshEvidence(f: Awaited<ReturnType<typeof setup>>, erasureAt?: string) {
  const discovery = await discover(f.db, await inventory(f.db), key);
  const hmacs = [...new Set([...discovery.matches.values()].map((match) => match.hmac))].toSorted();
  const template = f.evidence.facts[0];
  assert.ok(template);
  const evidence = { ...template.evidence, ...(erasureAt === undefined ? {} : { erasureAt }) };
  const bytes = sealEvidence(
    {
      ...f.evidence,
      capturedAt: new Date().toISOString(),
      candidateSha256: sha(JSON.stringify({ version: 2, hmacs }) + "\n"),
      facts: hmacs.map((hmac) => ({ hmac, evidence })),
    },
    key,
  );
  await writeFile(f.railsPath, bytes);
  f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
}
const receiptData = async (file: string) =>
  z
    .object({
      expectedDeleteCount: z.number(),
      blockerCounts: z.record(z.string(), z.number()),
      unprovenMarketingProfileRows: z.number().optional(),
      unprovenSavedChoices: z.number().optional(),
      paidChargesAfterErasure: z.number(),
      unfinishedEmailChanges: z.number(),
      groups: z.record(z.string(), z.number()),
      targets: z.array(
        z.object({
          unfinishedEmailChanges: z.number(),
          subject: z.string(),
          group: z.string(),
          liveSubscriptions: z.number(),
          blockers: z.array(z.string()),
        }),
      ),
    })
    .parse(JSON.parse(await readFile(file, "utf8")));
void test("fresh v2 authority through the real Ruby exporter and native CB pass preserves a returner active during deletion", async () =>
  fixture(async (f) => {
    const candidateBytes = JSON.stringify({ version: 2, hmacs: [f.hmac] }) + "\n";
    const rows = [
      {
        _time: "2026-02-06T00:00:00Z",
        event_time: "2026-02-06T00:00:00Z",
        email: "erase@example.invalid",
        event: "user.deletion_started",
        user_id: 42,
      },
      {
        _time: "2026-02-06T01:00:00Z",
        event_time: "2026-02-06T01:00:00Z",
        email: null,
        event: "user.deletion_completed",
        user_id: 42,
      },
    ];
    const authority = await collectAuthority({
      candidateBytes,
      candidateSha: sha(candidateBytes),
      endTime: "2026-03-01T00:00:00.000Z",
      key,
      token: "synthetic-token",
      http: (_url, options) => {
        const { apl } = z
          .object({ apl: z.string() })
          .parse(JSON.parse(typeof options?.body === "string" ? options.body : "null"));
        const counted = apl.includes("summarize row_count");
        const fields = counted
          ? ["row_count"]
          : ["_time", "event_time", "email", "event", "user_id"];
        const data: Record<string, unknown>[] = counted ? [{ row_count: rows.length }] : rows;
        return Promise.resolve(
          Response.json({
            format: "tabular",
            status: { isPartial: false },
            tables: [
              {
                fields: fields.map((name) => ({ name })),
                columns: fields.map((name) => data.map((row) => row[name])),
              },
            ],
          }),
        );
      },
    });
    const parsed = parseCompletedAuthority(authority.authorityBytes);
    const record = parsed.records[0];
    assert.ok(record);
    const recipient = generateKeyPairSync("rsa", {
      modulusLength: 3072,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const candidatePath = path.join(f.dir, "fresh-candidates.json");
    const authorityPath = path.join(f.dir, "fresh-authority.json");
    const modelsPath = path.join(f.dir, "fresh-rails-models.json");
    const exportedPath = path.join(f.dir, "fresh-ruby-export.sealed");
    await writeFile(candidatePath, candidateBytes);
    await writeFile(authorityPath, authority.authorityBytes);
    // Only ActiveRecord/model access is stubbed: execute the actual exporter,
    // authority validation, read-only transaction and recipient encryption.
    await writeFile(
      modelsPath,
      JSON.stringify({
        User: [
          {
            id: 42,
            email: "erase@example.invalid",
            created_at: "2020-01-01T00:00:00.000Z",
            current_sign_in_at: null,
            last_sign_in_at: null,
          },
        ],
        "Mailkick::OptOut": [],
        Contact: [],
        Subscription: [],
        Account: [],
        AccountSubscription: [],
        SellablePurchase: [],
        Gift: [],
        LessonView: [],
        SeriesProgress: [],
        SessionActivation: [],
        "Doorkeeper::AccessToken": [],
        "Doorkeeper::AccessGrant": [],
      }),
    );
    const result = await promisify(execFile)(
      "ruby",
      [fileURLToPath(new URL("fixtures/erasure-cb/rails-runner.rb", import.meta.url))],
      {
        env: {
          ...process.env,
          ERASURE_SUPPRESSION_HMAC_KEY: key,
          EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
          ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
          ERASURE_CANDIDATE_FILE: candidatePath,
          ERASURE_DATE_AUTHORITY_FILE: authorityPath,
          ERASURE_DATE_AUTHORITY_SHA256: sha(authority.authorityBytes),
          ERASURE_RAILS_EVIDENCE_OUT: exportedPath,
          ERASURE_FIXTURE_MODELS: modelsPath,
          ERASURE_FIXTURE_RAISE: "0",
        },
      },
    );
    assert.equal(result.stderr, "");
    const bytes = await readFile(exportedPath, "utf8");
    assert.equal(
      decryptTransport(transportLineFromCapture(result.stdout), recipient.privateKey).toString(),
      bytes,
    );
    const evidence = railsEvidenceSchema.parse(openPlan(bytes, key, "rails-evidence"));
    assert.equal(evidence.erasureAuthoritySha256, sha(authority.authorityBytes));
    assert.equal(evidence.candidateSha256, sha(candidateBytes));
    assert.equal(evidence.facts[0]?.evidence.erasureAt, record.erasedAt);
    assert.equal(evidence.facts[0]?.evidence.coverage, "complete");
    await f.db.execute(
      "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyRailsUserId', '42') WHERE id = 'target'",
    );
    await writeFile(f.railsPath, bytes);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
    await f.db.query("ALTER TABLE egghead_Account ADD createdAt timestamp NULL");
    // Activity during deletion is after the selected start but before completion.
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId,createdAt) VALUES ('target','oauth','fixture','returner','2026-02-06 00:30:00')",
    );
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    const receipt = await receiptData(f.out);
    assert.equal(receipt.expectedDeleteCount, 0);
    assert.equal(receipt.groups["returned"], 1);
    assert.equal(
      (await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'")).length,
      1,
    );
  }));
void test("OAuth holds use Axiom erasure plus Account creation; the production closures classify before and after dates", async () =>
  fixture(async (f) => {
    await f.db.query("ALTER TABLE egghead_Account ADD createdAt timestamp NULL");
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId,createdAt) VALUES ('target','oauth','fixture','opaque-before','2020-01-01 00:00:00')",
    );
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    await f.dry();
    let receipt = await receiptData(f.out);
    assert.equal(receipt.groups["delete"], 1);
    assert.equal(receipt.blockerCounts["OAUTH_ACCOUNT_CREATION_UNKNOWN"], undefined);
    await f.db.execute(
      "UPDATE egghead_Account SET createdAt='2024-01-01 00:00:00' WHERE userId='target'",
    );
    const after = path.join(f.dir, "after.json");
    assert.equal(
      await runCli([...f.args, "--out", after], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    receipt = await receiptData(after);
    assert.equal(receipt.groups["returned"], 1);
    await f.db.execute("UPDATE egghead_Account SET createdAt=NULL WHERE userId='target'");
    const unknown = path.join(f.dir, "unknown-account.json");
    assert.equal(
      await runCli([...f.args, "--out", unknown], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    receipt = await receiptData(unknown);
    assert.equal(receipt.groups["held: unresolved coverage"], 1);
    assert.equal(receipt.blockerCounts["OAUTH_ACCOUNT_CREATION_UNKNOWN"], 1);
  }));
void test("CLI deletes a person whose GitHub link holds nothing from a sign-in, and holds one with a token", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyRailsUserId', '42') WHERE id = 'target'",
    );
    // As the user import and the links tool write it.
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','github','4242')",
    );
    const holds = async (name: string) => {
      const out = path.join(f.dir, name);
      assert.equal(
        await runCli([...f.args, "--out", out], f.env, { http: emptyHttp, emit: f.emit }),
        3,
      );
      const held = await receiptData(out);
      assert.equal(held.expectedDeleteCount, 0);
      assert.equal(held.blockerCounts["OAUTH_ACCOUNT_CREATION_UNKNOWN"], 1);
    };
    // Deleted before the rule's date: the link alone still holds.
    await refreshEvidence(f, "2026-06-08T23:59:59.000Z");
    await holds("deleted-before.json");
    await refreshEvidence(f, "2026-06-09T00:00:00.000Z");
    await f.db.execute("UPDATE egghead_Account SET access_token='synthetic'");
    await holds("signed-in.json");

    await f.db.execute("UPDATE egghead_Account SET access_token=NULL");
    await f.dry();
    const receipt = await receiptData(f.out);
    assert.equal(receipt.expectedDeleteCount, 1);
    assert.equal(receipt.blockerCounts["OAUTH_ACCOUNT_CREATION_UNKNOWN"], undefined);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.equal((await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Account"))[0]?.["n"], 0);
  }));
void test("CLI holds a person who signed in through such a link after the deletion, not before it", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyRailsUserId', '42') WHERE id = 'target'",
    );
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','github','4242')",
    );
    const erasureAt = "2026-06-10T00:05:00.000Z";
    await refreshEvidence(f, erasureAt);
    // The site's own statement writes the time, and the command reads it back.
    const signIn = async (minutes: number) =>
      f.db.execute(AUTH_QUERY_FINGERPRINTS.noteGithubSignIn, [
        new Date(Date.parse(erasureAt) + minutes * 60_000).toISOString(),
        "target",
      ]);
    await signIn(1);
    const later = path.join(f.dir, "signed-in-later.json");
    assert.equal(
      await runCli([...f.args, "--out", later], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    const held = await receiptData(later);
    assert.equal(held.expectedDeleteCount, 0);
    assert.equal(held.groups["returned"], 1);

    await signIn(-1);
    await f.dry();
    const receipt = await receiptData(f.out);
    assert.equal(receipt.expectedDeleteCount, 1);
    assert.equal(receipt.groups["returned"], 0);

    // Back between the dry run and the apply: the apply reads it again.
    const apply = await f.applyArgs();
    await signIn(1);
    await assert.rejects(runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), {
      code: "NOTHING_DELETABLE",
    });
    assert.equal((await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Account"))[0]?.["n"], 1);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("shared tombstone holds both CB users and keeps candidate-specific Stripe evidence", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('second','different@example.invalid','2020-01-03 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_Account (userId,type,provider,providerAccountId) VALUES ('second','oauth','fixture','erase@example.invalid')",
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,createdAt) VALUES ('mc','target','account','cus_saved','2020-01-01 00:00:00')",
    );

    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: sharedBilling, emit: f.emit }),
      4,
    );
    const receipt = await receiptData(f.out);
    assert.equal(receipt.groups["held: unresolved coverage"], 2);
    assert.equal(receipt.blockerCounts["SHARED_TOMBSTONE_HMAC"], 2);
    assert.equal(
      receipt.targets.find((target) => target.subject === keyed("target", key).slice(0, 16))
        ?.liveSubscriptions,
      1,
    );
    assert.equal(
      receipt.targets.find((target) => target.subject === keyed("second", key).slice(0, 16))
        ?.liveSubscriptions,
      0,
    );
    assert.equal(receipt.expectedDeleteCount, 0);
    const fixtureReceipt = process.env["ERASURE_CLI_FIXTURE_RECEIPT"];
    if (fixtureReceipt)
      await writeFile(
        fixtureReceipt,
        JSON.stringify(
          { proof: "native MySQL shared-HMAC fixture only; NOT a production dry run", ...receipt },
          null,
          2,
        ) + "\n",
        { mode: 0o600, flag: "wx" },
      );
  }));
void test("native apply executes Organization, target Invite, target transfer, invited membership and money organization writes", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_Organization (id,name,fields,image,personalOrganizationUserId,createdAt) VALUES ('org','Private name','{}','private.png','target','2020-01-01 00:00:00')",
    );
    await f.db.execute("UPDATE egghead_Purchase SET organizationId='org' WHERE id='money'");
    await f.db.execute(
      "INSERT INTO egghead_Invite (id,inviteEmail,acceptedEmail,userId,invitedById) VALUES ('invite','erase@example.invalid','erase@example.invalid','target','target')",
    );
    await f.db.execute(
      "INSERT INTO egghead_PurchaseUserTransfer (id,purchaseId,sourceUserId,targetUserId) VALUES ('transfer','money','someone','target')",
    );
    await f.db.execute(
      "INSERT INTO egghead_OrganizationMembership (id,userId,invitedById,fields) VALUES ('member','someone','target','{}')",
    );
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    const org = (await queryRows(f.db, "SELECT * FROM egghead_Organization WHERE id='org'"))[0];
    assert.ok(org);
    assert.equal(org["personalOrganizationUserId"], null);
    assert.equal(org["image"], null);
    assert.equal(org["name"], "erased");
    const invite = (await queryRows(f.db, "SELECT * FROM egghead_Invite WHERE id='invite'"))[0];
    assert.ok(invite);
    assert.equal(invite["userId"], null);
    assert.equal(invite["inviteEmail"], "erased@users.invalid");
    assert.equal(invite["acceptedEmail"], null);
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT targetUserId FROM egghead_PurchaseUserTransfer WHERE id='transfer'",
        )
      )[0]?.["targetUserId"],
      null,
    );
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT invitedById FROM egghead_OrganizationMembership WHERE id='member'",
        )
      )[0]?.["invitedById"],
      "erased",
    );
    assert.equal(
      (await queryRows(f.db, "SELECT organizationId FROM egghead_Purchase WHERE id='money'"))[0]?.[
        "organizationId"
      ],
      null,
    );
    assert.ok(
      (await readFile(path.join(f.dir, "apply.jsonl"), "utf8")).includes('"remainingEmailHits":0'),
    );
  }));
void test("partial commit refuses old receipt and recovers only the remainder under a new reviewed plan", async () =>
  fixture(async (f) => {
    const secondHmac = await suppressionHmac("second@example.invalid", key);
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,name,createdAt) VALUES ('second','second@example.invalid','Synthetic','2020-01-03 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 00:00:00')",
      [secondHmac],
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantCustomer(id,userId,merchantAccountId,identifier,createdAt) VALUES ('mc1','target','account','cus_saved','2020-01-01 00:00:00'),('mc2','second','account','cus_second','2020-01-02 00:00:00')",
    );
    await refreshEvidence(f);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    const original = await receiptData(f.out);
    assert.equal(original.expectedDeleteCount, 2);
    const apply = await f.applyArgs();
    let attempts = 0;
    let failedId = "";
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeTransaction: async (candidate, db) => {
          attempts++;
          if (attempts === 2) {
            failedId = candidate.id;
            await db.execute("UPDATE egghead_User SET name=? WHERE id=?", ["drift", candidate.id]);
          }
        },
      }),
      2,
    );
    const journal = z
      .array(
        z.object({ event: z.string(), prefix: z.string().optional(), code: z.string().optional() }),
      )
      .parse(
        (await readFile(path.join(f.dir, "apply.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      );
    const committed = journal.filter((entry) => entry.event === "user_committed");
    assert.equal(committed.length, 1);
    assert.ok(journal.some((entry) => entry.code === "PER_USER_DELETE_DRIFT"));
    const remaining = await discover(f.db, await inventory(f.db), key);
    assert.deepEqual([...remaining.matches.keys()], [failedId]);
    assert.equal(
      (
        await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id IN ('target','second')")
      )[0]?.["n"],
      1,
    );
    await assert.rejects(
      runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }),
      /RAILS_CANDIDATE_SET_MISMATCH/,
    );
    await f.db.execute("UPDATE egghead_User SET name=? WHERE id=?", ["Synthetic", failedId]);
    await refreshEvidence(f);
    const remainderOut = path.join(f.dir, "remainder.json");
    assert.equal(
      await runCli([...f.args, "--out", remainderOut], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    const remainder = await receiptData(remainderOut);
    assert.equal(remainder.expectedDeleteCount + committed.length, original.expectedDeleteCount);
    const next = [...apply.argv];
    next[next.indexOf("--rails-sha") + 1] = f.args[f.args.indexOf("--rails-sha") + 1] ?? "";
    next[next.indexOf("--receipt") + 1] = remainderOut;
    next[next.indexOf("--receipt-sha") + 1] = sha(await readFile(remainderOut, "utf8"));
    next[next.indexOf("--sealed-plan") + 1] = remainderOut + ".sealed-plan";
    next[next.indexOf("--out") + 1] = path.join(f.dir, "remainder-apply.jsonl");
    const retried: string[] = [];
    assert.equal(
      await runCli(next, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeTransaction: async (candidate) => {
          retried.push(candidate.id);
        },
      }),
      0,
    );
    assert.deepEqual(retried, [failedId]);
    const finalDiscovery = await discover(f.db, await inventory(f.db), key);
    assert.equal(finalDiscovery.matches.size, 0);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='erased'"))[0]?.["n"],
      1,
    );
    assert.ok(
      (await readFile(path.join(f.dir, "apply.jsonl"), "utf8")).includes(
        '"sentinelEffect":"created"',
      ),
    );
    assert.ok(
      (await readFile(path.join(f.dir, "remainder-apply.jsonl"), "utf8")).includes(
        '"sentinelEffect":"verified"',
      ),
    );
  }));
void test("native CLI end to end: pinned backup, transaction, money readback and seven-day retention", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,createdAt) VALUES ('mc','target','account','cus_saved','2020-01-01 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantCharge (id,userId,merchantAccountId,merchantProductId,merchantCustomerId,identifier,createdAt) VALUES ('charge','target','account','product','mc','ch_saved','2020-01-01 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantSubscription (id,merchantAccountId,merchantProductId,merchantCustomerId,identifier,label,createdAt) VALUES ('ms','account','product','mc','sub_saved','Personal label','2020-01-01 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_Subscription (id,productId,merchantSubscriptionId,status,fields,createdAt) VALUES ('sub','product','ms','canceled','{}','2020-01-01 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantSession (id,merchantAccountId,identifier) VALUES ('session','account','cs_saved')",
    );
    await f.db.execute(
      "UPDATE egghead_Purchase SET merchantChargeId='charge',merchantSessionId='session' WHERE id='money'",
    );
    await f.dry();
    const apply = await f.applyArgs();
    const preload = path.join(f.dir, "fake-stripe.mjs");
    await writeFile(
      preload,
      'globalThis.fetch = async (raw, init) => { const u = new URL(raw); if (u.origin !== "https://api.stripe.com" || init.method !== "GET") throw new Error("unexpected network"); return u.pathname === "/v1/subscriptions/sub_saved" ? Response.json({ id: "sub_saved", customer: "cus_saved", created: 100, status: "canceled" }) : Response.json({ data: [], has_more: false }); };',
    );
    const child = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        preload,
        fileURLToPath(new URL("fixtures/erasure-cb/cli-runner.ts", import.meta.url)),
        ...apply.argv,
      ],
      { env: { ...f.env, ERASURE_TEST_GUARD_REPO: (await guardFixture()).dir }, timeout: 30000 },
    );
    assert.equal(child.stderr, "");
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      0,
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT userId,totalAmount FROM egghead_Purchase WHERE id='money'")
      )[0]?.["userId"],
      null,
    );
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT identifier,userId FROM egghead_MerchantCustomer WHERE id='mc'",
        )
      )[0]?.["identifier"],
      "cus_saved",
    );
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT identifier,userId FROM egghead_MerchantCustomer WHERE id='mc'",
        )
      )[0]?.["userId"],
      "erased",
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT identifier FROM egghead_MerchantCharge WHERE id='charge'")
      )[0]?.["identifier"],
      "ch_saved",
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT identifier FROM egghead_MerchantSubscription WHERE id='ms'")
      )[0]?.["identifier"],
      "sub_saved",
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT identifier FROM egghead_MerchantSession WHERE id='session'")
      )[0]?.["identifier"],
      "cs_saved",
    );
    const lines = (await readFile(path.join(f.dir, "apply.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    assert.ok(JSON.stringify(lines).includes("clean_readback"));
    assert.ok(JSON.stringify(lines).includes("fixture-writer"));
    assert.equal(JSON.stringify(lines).includes("erase@example"), false);
  }));
void test("CLI grant receipt liveness enforces strict backup time, emptiness and both unit errors", async () =>
  sequence(["newer", "older", "equal", "empty", "seconds", "multiplied"] as const, async (kind) =>
    fixture(async (f) => {
      const backupAt = Math.floor(Date.now() / 1000) * 1000 - 3600000;
      const stamps = {
        newer: backupAt + 1,
        older: backupAt - 1,
        equal: backupAt,
        empty: null,
        seconds: backupAt / 1000,
        multiplied: backupAt * 1000,
      };
      const stamp = stamps[kind];
      await f.db.execute("DELETE FROM GrantEventReceipt");
      if (stamp !== null)
        await f.db.execute(
          "INSERT INTO GrantEventReceipt(stripeEventId,observedAt,receipt) VALUES ('evt_fixture_liveness',?,JSON_OBJECT())",
          [stamp],
        );
      await f.dry();
      const apply = await f.applyArgs();
      const backup = JSON.stringify({
        ...apply.backup,
        createdAt: new Date(backupAt).toISOString(),
      });
      await writeFile(apply.backupPath, backup);
      apply.argv[apply.argv.indexOf("--backup-sha") + 1] = sha(backup);
      const before = await queryRows(f.db, "SELECT * FROM egghead_User WHERE id='target'");
      const receiptBefore = await queryRows(f.db, "SELECT * FROM GrantEventReceipt");
      if (kind === "newer") {
        assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
        assert.equal(
          (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.[
            "n"
          ],
          0,
        );
      } else {
        const code =
          kind === "empty"
            ? "PRODUCTION_LIVENESS_UNKNOWN"
            : "PRODUCTION_LIVENESS_NOT_NEWER_THAN_BACKUP";
        await assert.rejects(
          runCli(apply.argv, f.env, { http: f.http, emit: f.emit }),
          (error: unknown) => error instanceof ErasureError && error.code === code,
        );
        assert.deepEqual(
          await queryRows(f.db, "SELECT * FROM egghead_User WHERE id='target'"),
          before,
        );
      }
      assert.deepEqual(await queryRows(f.db, "SELECT * FROM GrantEventReceipt"), receiptBefore);
      console.log(
        JSON.stringify({
          event: "grant_receipt_liveness_fixture",
          kind,
          outcome: kind === "newer" ? "applied" : "refused",
        }),
      );
    }),
  ));
/** Tells `seen` about every statement a run sends, before it is sent. Nothing before the scan names an index to use. */
const connectSeeing =
  (seen: (sql: string) => Promise<void> | void): typeof connect =>
  async (raw, mode) => {
    const db = await connect(raw, mode);
    const original = db.query.bind(db);
    mock.method(
      db,
      "query",
      async (option: string | mysql.QueryOptions, values?: Parameters<typeof db.query>[1]) => {
        await seen(typeof option === "string" ? option : option.sql);
        return original(typeof option === "string" ? { sql: option } : option, values);
      },
    );
    return db;
  };
const readsWitness = (sql: string) => sql.startsWith("SELECT MAX(");
const scans = (sql: string) => sql.includes(" FORCE INDEX ");
void test("CLI reads the backup's witness before the scan, so a row from during the scan changes nothing", async () =>
  fixture(async (f) => {
    await f.dry();
    const apply = await f.applyArgs();
    const order: ("witness" | "scan")[] = [];
    const exit = await runCli(apply.argv, f.env, {
      http: f.http,
      emit: f.emit,
      connect: connectSeeing(async (sql) => {
        if (readsWitness(sql)) order.push("witness");
        if (!scans(sql) || order.includes("scan")) return;
        order.push("scan");
        // Ten minutes ahead, as in a scan that takes longer than the five allowed.
        await f.db.execute(
          "INSERT INTO GrantEventReceipt(stripeEventId,observedAt,receipt) VALUES ('evt_during_scan',?,JSON_OBJECT())",
          [Date.now() + 600000],
        );
      }),
    });
    assert.deepEqual(order, ["witness", "scan"]);
    assert.equal(exit, 0);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      0,
    );
  }));
void test("CLI dry run takes a reader proof that names no witness", async () =>
  fixture(async (f) => {
    const { livenessTable: _none, ...reader } = f.sourceProof;
    const bytes = JSON.stringify(reader);
    await writeFile(f.sourcePath, bytes);
    f.args[f.args.indexOf("--source-sha") + 1] = sha(bytes);
    await f.dry();
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 1);
  }));
void test("CLI refuses a wrong backup proof before the scan and before Stripe", async () =>
  fixture(async (f) => {
    await f.dry();
    const apply = await f.applyArgs();
    const refusal = async (change: Record<string, unknown>, code: string, witness: boolean) => {
      const bytes = JSON.stringify({ ...apply.backup, ...change });
      await writeFile(apply.backupPath, bytes);
      const argv = [...apply.argv];
      argv[argv.indexOf("--backup-sha") + 1] = sha(bytes);
      const sent: string[] = [];
      await assert.rejects(
        runCli(argv, f.env, {
          http: async (...request) => {
            sent.push("stripe");
            return f.http(...request);
          },
          emit: f.emit,
          connect: connectSeeing((sql) => {
            sent.push(sql);
          }),
        }),
        (error: unknown) => errorCode(error) === code,
      );
      assert.equal(sent.some(readsWitness), witness);
      assert.equal(sent.some(scans), false);
      assert.equal(sent.includes("stripe"), false);
    };
    await refusal({ sourceCredentialId: "wrong" }, "BACKUP_BRANCH_BINDING_MISMATCH", true);
    await refusal(
      { createdAt: new Date(Date.now() - 1).toISOString() },
      "PRODUCTION_LIVENESS_NOT_NEWER_THAN_BACKUP",
      true,
    );
    await refusal({ destroyPolicy: "later" }, "BOUNDARY_DATA_INVALID", false);
  }));
void test("CLI refuses when the backup proof's hour is too short for the deletions", async () =>
  fixture(async (f) => {
    await f.dry();
    const apply = await f.applyArgs();
    const bytes = JSON.stringify({
      ...apply.backup,
      verifiedAt: new Date(Date.now() - 3600000 + 20000).toISOString(),
    });
    await writeFile(apply.backupPath, bytes);
    apply.argv[apply.argv.indexOf("--backup-sha") + 1] = sha(bytes);
    await assert.rejects(
      runCli(apply.argv, f.env, { http: f.http, emit: f.emit }),
      (error: unknown) => errorCode(error) === "APPLY_WINDOW_PROJECTION_EXCEEDED",
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("CLI refuses a backup that gets too old during the run, before the journal and before a person's transaction", async () =>
  sequence(["preflight", "transaction"] as const, async (when) =>
    fixture(async (f) => {
      await f.dry();
      const apply = await f.applyArgs();
      const bytes = JSON.stringify({
        ...apply.backup,
        createdAt: new Date(Date.now() - (23 * 60 + 55) * 60000).toISOString(),
      });
      await writeFile(apply.backupPath, bytes);
      apply.argv[apply.argv.indexOf("--backup-sha") + 1] = sha(bytes);
      const realNow = Date.now.bind(Date);
      const restore: (() => void)[] = [];
      const sixMinutesLater = () => {
        const clock = mock.method(Date, "now", () => realNow() + 6 * 60000);
        restore.push(() => clock.mock.restore());
      };
      try {
        await assert.rejects(
          runCli(apply.argv, f.env, {
            http: f.http,
            emit: f.emit,
            beforeRead: async (phase) => {
              if (phase === when && !restore.length) sixMinutesLater();
            },
            beforeTransaction: async () => {
              if (when === "transaction") sixMinutesLater();
            },
          }),
          (error: unknown) => errorCode(error) === "BACKUP_TOO_OLD",
        );
      } finally {
        restore.forEach((undo) => undo());
      }
      assert.equal(restore.length, 1);
      const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8").catch(() => null);
      assert.equal(journal !== null, when === "transaction");
      assert.equal(
        (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
        1,
      );
    }),
  ));
void test("CLI apply takes the provider events as the backup's witness too, and leaves them", async () =>
  fixture(async (f) => {
    await f.db.query("DELETE FROM GrantEventReceipt");
    await f.db.execute(
      "INSERT INTO egghead_MerchantEvents (id,merchantAccountId,identifier,payload,createdAt) VALUES ('event','account','evt_fixture','{}',UTC_TIMESTAMP(3))",
    );
    const count = async (table: string) =>
      (await queryRows(f.db, `SELECT COUNT(*) n FROM ${table}`))[0]?.["n"];
    const users = Number(await count("egghead_User"));
    await f.dry();
    const apply = await f.applyArgs();
    const writer = JSON.stringify({
      ...f.sourceProof,
      credentialId: "fixture-writer",
      role: "readwriter",
      livenessTable: "egghead_MerchantEvents",
    });
    await writeFile(apply.writerPath, writer);
    const argv = [...apply.argv];
    argv[argv.indexOf("--source-sha") + 1] = sha(writer);
    assert.equal(await runCli(argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.equal(await count("egghead_User"), users - 1);
    assert.equal(await count("egghead_MerchantEvents"), 1);
  }));
void test("CLI gates operator, receipt expiry/future, source/schema and backup identity/liveness", async () =>
  fixture(async (f) => {
    await f.dry();
    const expectCode = async (argv: string[], env: NodeJS.ProcessEnv, code: string) =>
      assert.rejects(
        runCli(argv, env, { http: f.http, emit: f.emit }),
        (e: unknown) => e instanceof ErasureError && e.code === code,
      );
    const apply = await f.applyArgs();
    await expectCode(
      apply.argv,
      { ...f.env, EGGHEAD_ERASURE_OPERATOR: "other" },
      "LOCKJAW_OPERATOR_REQUIRED",
    );
    const original = await readFile(f.out, "utf8");
    await sequence(
      [
        new Date(Date.now() - 2 * 86400000).toISOString(),
        new Date(Date.now() + 3600000).toISOString(),
      ],
      async (value) => {
        const changed: Record<string, unknown> = JSON.parse(original);
        changed["asOf"] = value;
        const bytes = JSON.stringify(changed);
        await writeFile(f.out, bytes);
        const argv = [...apply.argv];
        argv[argv.indexOf("--receipt-sha") + 1] = sha(bytes);
        await expectCode(argv, f.env, "RECEIPT_EXPIRED_OR_FUTURE");
      },
    );
    await writeFile(f.out, original);
    // Before it connects, so also for a run with slow people, which skips the second check.
    const otherReceipt = [...apply.argv];
    otherReceipt[otherReceipt.indexOf("--receipt-sha") + 1] = sha("another receipt");
    await assert.rejects(
      runCli(otherReceipt, f.env, {
        http: f.http,
        emit: f.emit,
        connect: () => assert.fail("connected before the receipt was checked"),
      }),
      (error: unknown) => errorCode(error) === "RECEIPT_SHA_MISMATCH",
    );
    await sequence(
      [
        [{ credentialBinding: sha("wrong-credential") }, "CREDENTIAL_BINDING_MISMATCH"],
        [{ verifiedAt: "2020-01-01T00:00:00.000Z" }, "SOURCE_ATTESTATION_EXPIRED"],
        [{ expiresAt: "2020-01-01T00:00:00.000Z" }, "SOURCE_ATTESTATION_EXPIRED"],
        [{ role: "reader" }, "WRITER_ROLE_REQUIRED"],
        // Their time has no index. The last one is also what a proof that names none gets.
        [{ livenessTable: "egghead_User" }, "LIVENESS_TABLE_NOT_ALLOWED"],
        [{ livenessTable: "egghead_ResourceProgress" }, "LIVENESS_TABLE_NOT_ALLOWED"],
        [{ livenessTable: undefined }, "LIVENESS_TABLE_NOT_ALLOWED"],
      ] as const,
      async ([change, code]) => {
        const bytes = JSON.stringify({
          ...f.sourceProof,
          credentialId: "fixture-writer",
          role: "readwriter",
          ...change,
        });
        await writeFile(apply.writerPath, bytes);
        const argv = [...apply.argv];
        argv[argv.indexOf("--source-sha") + 1] = sha(bytes);
        await expectCode(argv, f.env, code);
      },
    );
    const writerBytes = JSON.stringify({
      ...f.sourceProof,
      credentialId: "fixture-writer",
      branch: "wrong",
      role: "readwriter",
    });
    await writeFile(apply.writerPath, writerBytes);
    const sourceArgs = [...apply.argv];
    sourceArgs[sourceArgs.indexOf("--source-sha") + 1] = sha(writerBytes);
    await expectCode(sourceArgs, f.env, "SOURCE_MISMATCH");
    await writeFile(
      apply.writerPath,
      JSON.stringify({ ...f.sourceProof, credentialId: "fixture-writer", role: "readwriter" }),
    );
    const originalSchema = await readFile(f.schemaPath, "utf8");
    await writeFile(f.schemaPath, "wrong");
    await expectCode(apply.argv, f.env, "SCHEMA_MISMATCH");
    await writeFile(f.schemaPath, originalSchema);
    await sequence(
      [
        [{ sourceCredentialId: "wrong" }, "BACKUP_BRANCH_BINDING_MISMATCH"],
        [{ verifiedAt: "2020-01-01T00:00:00.000Z" }, "BACKUP_PROOF_EXPIRED"],
        [{ createdAt: new Date(Date.now() - 25 * 3600000).toISOString() }, "BACKUP_TOO_OLD"],
        [{ createdAt: new Date(Date.now() + 3600000).toISOString() }, "BACKUP_PROOF_EXPIRED"],
        [
          { createdAt: new Date(Date.now() - 1).toISOString() },
          "PRODUCTION_LIVENESS_NOT_NEWER_THAN_BACKUP",
        ],
      ] as const,
      async ([change, code]) => {
        const bytes = JSON.stringify({ ...apply.backup, ...change });
        await writeFile(apply.backupPath, bytes);
        const argv = [...apply.argv];
        argv[argv.indexOf("--backup-sha") + 1] = sha(bytes);
        await expectCode(argv, f.env, code);
      },
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("native CLI holds a person whose rows drifted and journals cause before rollback", async () =>
  fixture(async (f) => {
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeTransaction: async (_candidate, db) => {
          await db.execute("UPDATE egghead_User SET name='changed' WHERE id='target'");
        },
      }),
      2,
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.equal(journal.includes("clean_readback"), false);
    assert.ok(journal.includes('"event":"held_data_changed"'));
    assert.ok(journal.includes('"code":"PER_USER_DELETE_DRIFT"'));
    assert.ok(journal.includes('"rollbackRequested":true'));
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("held Stripe changes are journaled, not fatal; held CB rows remain unchanged", async () =>
  fixture(async (f) => {
    const heldHmac = await suppressionHmac("held@example.invalid", key);
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('held','held@example.invalid','2020-02-02 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'fixture','2023-02-01 00:00:00')",
      [heldHmac],
    );
    const original = f.evidence.facts[0];
    assert.ok(original);
    const evidence = {
      ...f.evidence,
      candidateSha256: sha(
        JSON.stringify({ version: 2, hmacs: [f.hmac, heldHmac].toSorted() }) + "\n",
      ),
      facts: [
        original,
        {
          hmac: heldHmac,
          evidence: { ...original.evidence, erasureAt: "2023-02-01T00:00:00.000Z" },
        },
      ],
    };
    const bytes = sealEvidence(evidence, key);
    await writeFile(f.railsPath, bytes);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
    let phase: "dry" | "apply" = "dry";
    const billingHttp: typeof fetch = async (request) => {
      const url = new URL(request instanceof Request ? request.url : request);
      if (url.pathname === "/v1/customers" || url.pathname === "/v1/customers/search")
        return Response.json({
          data:
            url.searchParams.get("email") === "held@example.invalid" ||
            url.searchParams.get("query") === "email:" + JSON.stringify("held@example.invalid")
              ? [{ id: "cus_held", email: "held@example.invalid" }]
              : [],
          has_more: false,
        });
      if (url.pathname === "/v1/charges") return Response.json({ data: [], has_more: false });
      assert.equal(url.pathname, "/v1/subscriptions");
      return Response.json({
        data: Array.from({ length: phase === "dry" ? 1 : 2 }, (_, i) => ({
          id: `sub_held${i}`,
          created: 100,
          status: "active",
        })),
        has_more: false,
      });
    };
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: billingHttp, emit: f.emit }),
      4,
    );
    const apply = await f.applyArgs(),
      before = await queryRows(f.db, "SELECT * FROM egghead_User WHERE id='held'");
    phase = "apply";
    assert.equal(await runCli(apply.argv, f.env, { http: billingHttp, emit: f.emit }), 4);
    assert.deepEqual(await queryRows(f.db, "SELECT * FROM egghead_User WHERE id='held'"), before);
    assert.ok(
      (await readFile(path.join(f.dir, "apply.jsonl"), "utf8")).includes("held_billing_changed"),
    );
  }));
void test("sentinel collision and incomplete Rails billing coverage refuse without deleting", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_Invite (id,inviteEmail,invitedById,createdAt) VALUES ('sentinel-needed','other@example.invalid','target','2020-01-01 00:00:00')",
    );
    await f.dry();
    const apply = await f.applyArgs();
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('erased','other@example.invalid','2020-01-01 00:00:00')",
    );
    await assert.rejects(
      runCli(apply.argv, f.env, { http: f.http, emit: f.emit }),
      /SENTINEL_COLLISION/,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
    const facts = f.evidence.facts.map((row) => ({
      ...row,
      evidence: { ...row.evidence, coverage: "partial" },
    }));
    const sealed = sealEvidence({ ...f.evidence, facts }, key);
    await writeFile(f.railsPath, sealed);
    const argv = [...f.args];
    argv[argv.indexOf("--rails-sha") + 1] = sha(sealed);
    const out = path.join(f.dir, "partial.json");
    assert.equal(await runCli([...argv, "--out", out], f.env, { http: f.http, emit: f.emit }), 3);
    assert.ok((await readFile(out, "utf8")).includes("Stripe evidence missing"));
  }));
void test("unknown erasure time is a held fourth group with aggregate activity facts", async () =>
  fixture(async (f) => {
    await f.db.execute("DELETE FROM egghead_Purchase WHERE id='money'");
    const facts = f.evidence.facts.map((row) => ({
      hmac: row.hmac,
      evidence: { ...row.evidence, erasureAt: null },
    }));
    const bytes = sealEvidence({ ...f.evidence, facts }, key);
    await writeFile(f.railsPath, bytes);
    const argv = [...f.args];
    argv[argv.indexOf("--rails-sha") + 1] = sha(bytes);
    assert.equal(await runCli([...argv, "--out", f.out], f.env, { http: f.http, emit: f.emit }), 3);
    const receipt: Record<string, unknown> = JSON.parse(await readFile(f.out, "utf8"));
    assert.deepEqual(receipt["groups"], {
      returned: 0,
      paid: 0,
      delete: 0,
      "erasure-time-unknown": 1,
      "held: unresolved coverage": 0,
      "charged after erasure": 0,
    });
    assert.deepEqual(receipt["unknownTimeActivity"], {
      anyCbActivity: 0,
      noneSinceImport: 1,
      importBoundaryOrActivityTimeUnknown: 0,
    });
  }));
void test("late payload pages are scanned without loading unrelated progress into the target closure", async () =>
  fixture(async (f) => {
    const values = Array.from({ length: 501 }, (_, i) => [
      "unrelated",
      `resource-${String(i).padStart(4, "0")}`,
      JSON.stringify({ note: i === 500 ? "erase@example.invalid" : "fixture" }),
    ]);
    await f.db.query(
      `INSERT INTO egghead_ResourceProgress (userId,resourceId,fields) VALUES ${values.map(() => "(?,?,?)").join(",")}`,
      values.flat(),
    );
    const columns = await inventory(f.db),
      discovery = await discover(f.db, columns, key);
    assert.ok(discovery.scannedRows >= 502);
    assert.ok(discovery.hits.some((hit) => hit.key["resourceId"] === "resource-0500"));
    const match = discovery.matches.get("target");
    assert.ok(match);
    const data = await targeted({
      marketingKey: undefined,
      db: f.db,
      columns,
      id: "target",
      match,
      discovery,
    });
    // Only the matched payload key is loaded for review, never all 501 other-person rows.
    assert.equal(data["egghead_ResourceProgress"]?.length, 1);
  }));
void test("Rails-only provider references reach merchant event review; unknown JSON keys and no-key tables block", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_MerchantEvents (id,merchantAccountId,identifier,payload,createdAt) VALUES ('event','account','evt_fixture',?,'2020-01-01 00:00:00')",
      [JSON.stringify({ customer: "cus_fromRails", billing_details: { name: "Synthetic" } })],
    );
    const facts = f.evidence.facts.map((row) => ({
      hmac: row.hmac,
      evidence: { ...row.evidence, customerIds: ["cus_fromRails"] },
    }));
    const bytes = sealEvidence({ ...f.evidence, facts }, key);
    await writeFile(f.railsPath, bytes);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    assert.ok((await readFile(f.out, "utf8")).includes("provider event financial payload"));
    await f.db.query("CREATE TABLE egghead_ErasureCopy (id varchar(32) PRIMARY KEY,payload JSON)");
    await f.db.execute("INSERT INTO egghead_ErasureCopy (id,payload) VALUES ('copy',?)", [
      JSON.stringify({ target: true }),
    ]);
    const discovery = await discover(f.db, await inventory(f.db), key);
    assert.ok(
      discovery.hits.some(
        (hit) => hit.table === "egghead_ErasureCopy" && hit.kind === "user-reference",
      ),
    );
    assert.ok(
      findingsFor(discovery)
        .get(f.hmac)
        ?.some((finding) => finding.includes("egghead_ErasureCopy")),
    );
    await f.db.query("CREATE TABLE egghead_CopyWithoutKey (payload JSON)");
    await assert.rejects(
      discover(f.db, await inventory(f.db), key),
      (error: unknown) =>
        error instanceof ErasureError && error.code === "UNSCANNABLE_TABLE:egghead_CopyWithoutKey",
    );
  }));
async function addCleanSubject(f: Awaited<ReturnType<typeof setup>>) {
  await f.db.execute(
    "INSERT INTO egghead_User(id,email,createdAt) VALUES ('clean','clean@example.invalid','2020-01-03 00:00:00')",
  );
  await f.db.execute(
    "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 00:00:00')",
    [await suppressionHmac("clean@example.invalid", key)],
  );
}
async function heavyProgress(f: Awaited<ReturnType<typeof setup>>) {
  await sequence(
    Array.from({ length: 500 }, (_, n) => n),
    async (n) => {
      await f.db.execute(
        "INSERT INTO egghead_ResourceProgress(userId,resourceId,createdAt) VALUES ('target',?,'2020-01-01 00:00:00')",
        [`heavy-${n}`],
      );
    },
  );
}
for (const missing of ["customer-identifier", "charge-identifier", "user-row"])
  void test(`CLI ${missing} holds only its owner and clean user applies`, async () =>
    fixture(async (f) => {
      await addCleanSubject(f);
      if (missing === "user-row") {
        await f.db.execute(
          "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','fixture','erase@example.invalid')",
        );
        await f.db.execute("DELETE FROM egghead_User WHERE id='target'");
      } else if (missing === "customer-identifier") {
        await f.db.execute(
          "ALTER TABLE egghead_MerchantCustomer MODIFY identifier varchar(191) NULL",
        );
        await f.db.execute(
          "INSERT INTO egghead_MerchantCustomer(id,userId,merchantAccountId,identifier,createdAt) VALUES ('null-customer','target','fixture',NULL,'2020-01-01 00:00:00')",
        );
      } else {
        await f.db.execute(
          "ALTER TABLE egghead_MerchantCharge MODIFY identifier varchar(191) NULL",
        );
        await f.db.execute(
          "INSERT INTO egghead_MerchantCharge(id,userId,merchantAccountId,merchantProductId,merchantCustomerId,identifier,createdAt) VALUES ('null-charge','target','fixture','product','customer',NULL,'2020-01-01 00:00:00')",
        );
      }
      await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
      await refreshEvidence(f);
      await f.dry();
      const audit = await receiptData(f.out);
      assert.equal(audit.expectedDeleteCount, 1);
      assert.equal(
        audit.blockerCounts[missing === "user-row" ? "USER_ROW_MISSING" : "STRIPE_ID_UNRESOLVED"],
        1,
      );
      const apply = await f.applyArgs();
      assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
      assert.equal(
        (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='clean'"))[0]?.["n"],
        0,
      );
      if (missing === "user-row")
        assert.equal(
          (
            await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Account WHERE userId='target'")
          )[0]?.["n"],
          1,
        );
      else
        assert.equal(
          (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.[
            "n"
          ],
          1,
        );
    }));
void test("composite PK batches stay within 100 keys, detect drift and leave unrelated rows writable", async () =>
  fixture(async (f) => {
    await heavyProgress(f);
    await f.db.execute(
      "INSERT INTO egghead_ResourceProgress(userId,resourceId,createdAt) VALUES ('other','unrelated','2020-01-01 00:00:00')",
    );
    const columns = await inventory(f.db),
      rows = await queryRows(
        f.db,
        "SELECT * FROM egghead_ResourceProgress WHERE userId='target' ORDER BY userId,resourceId",
      );
    const batches = primaryKeyBatches(columns, "egghead_ResourceProgress", rows);
    assert.equal(batches.length, 5);
    assert.ok(batches.every((batch) => batch.rows.length === 100 && batch.values.length === 200));
    assert.ok(batches.every((batch) => batch.where.startsWith("(`userId`,`resourceId`) IN (")));
    const first = rows[0],
      second = rows[100];
    assert.ok(first);
    assert.ok(second);
    assert.throws(
      () => primaryKeyBatches(columns, "egghead_ResourceProgress", [{ userId: "target" }]),
      /PRIMARY_KEY_VALUE_MISSING/,
    );
    assert.throws(
      () => primaryKeyBatches(columns, "egghead_ResourceProgress", [first, first]),
      /DUPLICATE_PRIMARY_KEY/,
    );
    const other = await connect(f.raw);
    await other.query("SET SESSION innodb_lock_wait_timeout=1");
    await f.db.beginTransaction();
    try {
      assert.deepEqual(
        await lockPrimaryRows(f.db, columns, "egghead_ResourceProgress", rows),
        rows,
      );
      await other.execute(
        "UPDATE egghead_ResourceProgress SET fields=JSON_OBJECT('other',true) WHERE userId='other' AND resourceId='unrelated'",
      );
      await assert.rejects(
        lockPrimaryRows(f.db, columns, "egghead_ResourceProgress", [
          { ...first, fields: '{"changed":true}' },
        ]),
        /LOCKED_PRIMARY_KEY_DRIFT/,
      );
      await assert.rejects(
        lockPrimaryRows(f.db, columns, "egghead_ResourceProgress", [
          { ...first, resourceId: "missing" },
        ]),
        /LOCKED_PRIMARY_KEY_DRIFT/,
      );
      const deletes = changeBatches(
        rows.slice(0, 100).map((row) => ({
          table: "egghead_ResourceProgress",
          key: { userId: row["userId"] ?? null, resourceId: row["resourceId"] ?? null },
          before: row,
          set: null,
        })),
      );
      const batch = deletes[0];
      assert.ok(batch);
      await assert.rejects(verifyBatch(f.db, columns, batch), /DELETE_READBACK_FAILED/);
      await mutateBatch(f.db, columns, batch);
      await verifyBatch(f.db, columns, batch);
      const mismatch = changeBatches(
        [second, { ...second, resourceId: "missing" }].map((row) => ({
          table: "egghead_ResourceProgress",
          key: { userId: row["userId"] ?? null, resourceId: row["resourceId"] ?? null },
          before: row,
          set: null,
        })),
      )[0];
      assert.ok(mismatch);
      await assert.rejects(mutateBatch(f.db, columns, mismatch), /AFFECTED_ROW_COUNT_DRIFT/);
    } finally {
      await f.db.rollback();
      await other.end();
    }
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT COUNT(*) n FROM egghead_ResourceProgress WHERE userId='target'",
        )
      )[0]?.["n"],
      500,
    );
  }));
void test("individual retained-row updates still consume round-trip budget even when locks batch", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await sequence(
      Array.from({ length: 60 }, (_, n) => n),
      async (n) => {
        await f.db.execute(
          "INSERT INTO egghead_Invite(id,userId,inviteEmail,createdAt) VALUES (?,'target','erase@example.invalid','2020-01-01 00:00:00')",
          [`invite-${n}`],
        );
      },
    );
    await refreshEvidence(f);
    await f.dry();
    const audit = await receiptData(f.out);
    assert.equal(audit.expectedDeleteCount, 1);
    assert.equal(audit.blockerCounts["TOO_LARGE_FOR_ONE_TRANSACTION"], 1);
    const receipt = z
      .object({
        maxLockRoundTrips: z.number(),
        timings: z.array(
          z.object({
            subject: z.string(),
            lockingRoundTrips: z.number(),
            mutationRoundTrips: z.number(),
          }),
        ),
      })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    const timing = receipt.timings.find((row) => row.subject === keyed("target", key).slice(0, 16));
    assert.ok(timing);
    assert.ok(timing.lockingRoundTrips < receipt.maxLockRoundTrips);
    assert.ok(timing.mutationRoundTrips > receipt.maxLockRoundTrips);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT COUNT(*) n FROM egghead_Invite WHERE userId='target' AND inviteEmail='erase@example.invalid'",
        )
      )[0]?.["n"],
      60,
    );
  }));
void test("500 progress rows pass batched dry and actual apply within round-trip cap", async () =>
  fixture(async (f) => {
    await heavyProgress(f);
    await f.dry();
    const receipt = z
      .object({
        maxLockRoundTrips: z.number(),
        primaryKeyBatchSize: z.number(),
        maxLockRowsUpperBound: z.number(),
        timings: z.array(
          z.object({
            lockedRows: z.number(),
            lockingRoundTrips: z.number(),
            mutationRoundTrips: z.number(),
          }),
        ),
      })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 1);
    assert.equal(receipt.primaryKeyBatchSize, 100);
    assert.equal(receipt.maxLockRowsUpperBound, receipt.maxLockRoundTrips * 100);
    const timing = receipt.timings[0];
    assert.ok(timing);
    assert.ok(timing.lockedRows >= 500);
    assert.ok(timing.lockingRoundTrips < 20);
    assert.ok(timing.mutationRoundTrips < 20);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_ResourceProgress"))[0]?.["n"],
      0,
    );
    const commit = (await readFile(path.join(f.dir, "apply.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) =>
        z
          .object({
            event: z.string(),
            lockingRoundTrips: z.number().optional(),
            mutationRoundTrips: z.number().optional(),
          })
          .parse(JSON.parse(line)),
      )
      .find((event) => event.event === "user_committed");
    assert.equal(commit?.lockingRoundTrips, timing.lockingRoundTrips);
    assert.equal(commit?.mutationRoundTrips, timing.mutationRoundTrips);
  }));
void test("round-trip cap holds 500 progress rows while a clean user applies, with cap pinned", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await heavyProgress(f);
    await refreshEvidence(f);
    assert.equal(
      await runCli([...f.args, "--max-lock-round-trips", "5", "--out", f.out], f.env, {
        http: f.http,
        emit: f.emit,
      }),
      0,
    );
    const audit = await receiptData(f.out);
    assert.equal(audit.expectedDeleteCount, 1);
    assert.equal(audit.blockerCounts["TOO_LARGE_FOR_ONE_TRANSACTION"], 1);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli([...apply.argv, "--max-lock-round-trips", "6"], f.env, { http: f.http, emit: f.emit }),
      /LOCK_ROUND_TRIP_CAP_CHANGED/,
    );
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_ResourceProgress"))[0]?.["n"],
      500,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='clean'"))[0]?.["n"],
      0,
    );
  }));
void test("a user growing heavy during Stripe preflight refuses before the first commit", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await refreshEvidence(f);
    await f.dry(["--max-lock-round-trips", "5"]);
    let grew = false;
    const growingHttp: typeof fetch = async (raw) => {
      if (!grew) {
        grew = true;
        await heavyProgress(f);
      }
      return f.http(raw);
    };
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, { http: growingHttp, emit: f.emit }),
      /TOO_LARGE_FOR_ONE_TRANSACTION/,
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id IN ('clean','target')")
      )[0]?.["n"],
      2,
    );
  }));
void test("global held-billing failure after an acknowledged commit still prevents clean certification", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','fixture','account')",
    );
    await refreshEvidence(f);
    await f.dry();
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 1);
    let committed = false;
    const failingHttp: typeof fetch = async (raw) =>
      committed ? new Response("", { status: 503 }) : f.http(raw);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: failingHttp,
        emit: f.emit,
        commit: async (db, timeout) => {
          await db.query({ sql: "COMMIT", timeout });
          committed = true;
        },
      }),
      /STRIPE_READ_FAILED_HTTP_503/,
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.match(journal, /user_committed/);
    assert.match(journal, /held_billing_unavailable/);
    assert.match(journal, /apply_stopped/);
    assert.equal(journal.includes("clean_readback"), false);
  }));
void test("fresh heavy later user refuses whole apply before the first commit", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await refreshEvidence(f);
    await f.dry(["--max-lock-round-trips", "5"]);
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 2);
    await heavyProgress(f);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, { http: f.http, emit: f.emit }),
      /TOO_LARGE_FOR_ONE_TRANSACTION/,
    );
    assert.equal(
      (
        await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id IN ('clean','target')")
      )[0]?.["n"],
      2,
    );
  }));
void test("encoded plus-tags and wrapped mapped Invite emails rewrite before commit and pass rediscovery", async () =>
  fixture(async (f) => {
    const hmac = await suppressionHmac("erase+tag@example.invalid", key);
    await f.db.execute(
      "UPDATE egghead_User SET email='erase+tag@example.invalid' WHERE id='target'",
    );
    await f.db.execute("UPDATE egghead_ErasureSuppression SET hmac=?", [hmac]);
    await f.db.execute(
      "INSERT INTO egghead_Invite(id,userId,inviteEmail,acceptedEmail,createdAt) VALUES ('wrapped','target',?,?, '2020-01-01 00:00:00')",
      ["[ERASE%2Btag%40example.invalid]", "“erase+tag@example.invalid”"],
    );
    await refreshEvidence(f);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 1);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    const row = (
      await queryRows(
        f.db,
        "SELECT inviteEmail,acceptedEmail,userId FROM egghead_Invite WHERE id='wrapped'",
      )
    )[0];
    assert.equal(row?.["inviteEmail"], "erased@users.invalid");
    assert.equal(row?.["acceptedEmail"], null);
    assert.equal(row?.["userId"], null);
    assert.match(await readFile(path.join(f.dir, "apply.jsonl"), "utf8"), /clean_readback/);
  }));
void test("null userId payload entitlement is OWNERSHIP_UNPROVEN and remains while clean user applies", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await f.db.execute(
      "INSERT INTO egghead_Entitlement(id,entitlementType,userId,sourceType,sourceId,metadata,createdAt) VALUES ('unowned','fixture',NULL,'fixture','fixture',?,'2020-01-01 00:00:00')",
      [JSON.stringify({ email: "erase@example.invalid" })],
    );
    await refreshEvidence(f);
    await f.dry();
    assert.equal((await receiptData(f.out)).blockerCounts["OWNERSHIP_UNPROVEN"], 1);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT COUNT(*) n FROM egghead_Entitlement WHERE id='unowned' AND userId IS NULL",
        )
      )[0]?.["n"],
      1,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
function checkReceiptDatePrivacy(value: unknown, keys: string[] = []): void {
  if (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    keys.join(".") !== "asOf"
  )
    assert.equal(Date.parse(value) % 3600000, 0, keys.join("."));
  if (Array.isArray(value)) for (const entry of value) checkReceiptDatePrivacy(entry, keys);
  else if (value !== null && typeof value === "object")
    for (const [name, entry] of Object.entries(value)) {
      checkReceiptDatePrivacy(name, [...keys, "$key"]);
      checkReceiptDatePrivacy(entry, [...keys, name]);
    }
}
void test("public receipt user histograms and cluster times never expose finer than hour precision", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "UPDATE egghead_User SET createdAt='2020-01-02 12:34:56.123' WHERE id='target'",
    );
    await f.db.execute(
      "INSERT INTO egghead_User(id,email,createdAt) VALUES ('b','b@example.invalid','2020-01-02 12:34:56.456'),('c','c@example.invalid','2020-01-02 12:34:56.789')",
    );
    await sequence(["b@example.invalid", "c@example.invalid"], async (email) => {
      await f.db.execute(
        "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 14:15:16.123')",
        [await suppressionHmac(email, key)],
      );
    });
    await refreshEvidence(f);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: f.http, emit: f.emit }),
      2,
    );
    const audit: unknown = JSON.parse(await readFile(f.out, "utf8"));
    checkReceiptDatePrivacy(audit);
    const temporal = z
      .object({
        dates: z.object({
          importClusters: z.object({
            users: z.array(z.object({ hour: z.string(), count: z.number() })),
          }),
        }),
      })
      .parse(audit);
    assert.deepEqual(temporal.dates.importClusters.users, [
      { hour: "2020-01-02T12:00:00.000Z", count: 3 },
    ]);
  }));
void test("dry connection is session read-only even with fixture writer grants; apply connection stays writable", async () =>
  fixture(async (f) => {
    const reader = await connect(f.raw, "read-only");
    try {
      assert.equal(
        z.coerce
          .number()
          .parse(
            (await queryRows(reader, "SELECT @@session.transaction_read_only AS mode"))[0]?.[
              "mode"
            ],
          ),
        1,
      );
      await assert.rejects(
        reader.execute("UPDATE egghead_User SET name='forbidden' WHERE id='target'"),
        (error: unknown) =>
          z.object({ code: z.string() }).parse(error).code ===
          "ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION",
      );
    } finally {
      await reader.end();
    }
    const writer = await connect(f.raw, "read-write");
    try {
      assert.equal(
        z.coerce
          .number()
          .parse(
            (await queryRows(writer, "SELECT @@session.transaction_read_only AS mode"))[0]?.[
              "mode"
            ],
          ),
        0,
      );
      await writer.beginTransaction();
      await writer.execute("UPDATE egghead_User SET name='allowed' WHERE id='target'");
      await writer.rollback();
    } finally {
      await writer.end();
    }
  }));

for (const failure of ["timeout", "503", "pagination"] as const)
  void test(`guest ledger dry receipt preserves ${failure} cause and reports unchecked unattributed counts as null`, async () =>
    fixture(async (f) => {
      await addCleanSubject(f);
      await refreshEvidence(f);
      const cursors: string[] = [],
        waits: number[] = [];
      const guestFailureHttp: typeof fetch = async (raw, init) => {
        const url = new URL(raw instanceof Request ? raw.url : raw);
        if (url.pathname !== "/v1/charges" || url.searchParams.has("customer"))
          return f.http(raw, init);
        // Two of the three stretches are read whole, and the last one fails.
        if (url.searchParams.has("created[lt]"))
          return Response.json({ data: [], has_more: false });
        const cursor = url.searchParams.get("starting_after") ?? "";
        cursors.push(cursor);
        if (!cursor)
          return Response.json({
            data: [
              {
                id: "ch_partial",
                customer: null,
                created: Math.floor(Date.now() / 1000),
                paid: true,
                refunded: false,
              },
            ],
            has_more: true,
          });
        if (failure === "timeout") throw new DOMException("private fixture detail", "TimeoutError");
        if (failure === "503") return new Response("private body", { status: 503 });
        return Response.json({ data: [], has_more: true });
      };
      await runCli([...f.args, "--out", f.out], f.env, {
        http: guestFailureHttp,
        emit: f.emit,
        wait: async (ms) => {
          waits.push(ms);
        },
      });
      const audit = z
        .object({
          unattributedPaidGuestCharges: z.null(),
          guestFullScans: z.number(),
          guestDeltaScans: z.number(),
          guestMaxPageMs: z.number(),
          guestFullScanMs: z.number(),
          guestCursorSeconds: z.null(),
          guestFailure: z.object({
            code: z.enum(["timeout", "http", "pagination_invalid"]),
            status: z.number().optional(),
            pagesRead: z.number(),
            elapsedMs: z.number(),
            failingPageMs: z.number(),
          }),
        })
        .parse(JSON.parse(await readFile(f.out, "utf8")));
      assert.equal(audit.unattributedPaidGuestCharges, null);
      assert.equal(audit.guestFullScans, 1);
      assert.equal(audit.guestDeltaScans, 0);
      assert.equal(
        audit.guestFailure.code,
        failure === "503" ? "http" : failure === "timeout" ? "timeout" : "pagination_invalid",
      );
      assert.equal(audit.guestFailure.status, failure === "503" ? 503 : undefined);
      assert.equal(audit.guestFailure.pagesRead, 3);
      assert.ok(audit.guestFailure.elapsedMs >= audit.guestFailure.failingPageMs);
      assert.ok(audit.guestMaxPageMs >= audit.guestFailure.failingPageMs);
      assert.ok(audit.guestFullScanMs >= audit.guestFailure.elapsedMs);
      assert.deepEqual(
        cursors,
        failure === "pagination"
          ? ["", "ch_partial"]
          : ["", "ch_partial", "ch_partial", "ch_partial", "ch_partial"],
      );
      assert.deepEqual(waits, failure === "pagination" ? [] : [250, 500, 1000]);
      const receipt = await receiptData(f.out);
      assert.equal(receipt.expectedDeleteCount, 0);
      assert.equal(receipt.targets.length, 2);
      assert.ok(
        receipt.targets.every(
          (target) =>
            target.group !== "delete" && target.blockers.includes("GUEST_CHARGES_UNCHECKED"),
        ),
      );
      assert.doesNotMatch(JSON.stringify(audit), /private|ch_partial|example.invalid/);
    }));

void test("unattributed paid guests are a global receipt count, never universal holds or repeated history scans", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_User(id,email,createdAt) VALUES ('clean','clean@example.invalid','2020-01-03 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 00:00:00')",
      [await suppressionHmac("clean@example.invalid", key)],
    );
    await refreshEvidence(f);
    const created = Math.floor(Date.now() / 1000),
      since: number[] = [];
    const guestHttp: typeof fetch = async (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      if (url.pathname === "/v1/charges" && !url.searchParams.has("customer")) {
        since.push(Number(url.searchParams.get("created[gte]")));
        return Response.json({
          data: [{ id: "ch_unknown", customer: null, created, paid: true, refunded: false }],
          has_more: false,
        });
      }
      return f.http(raw);
    };
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: guestHttp, emit: f.emit }),
      0,
    );
    const audit = z
      .object({
        unattributedPaidGuestCharges: z.number(),
        guestFullScans: z.number(),
        stripeMs: z.number(),
        discoveryMs: z.number(),
        projectedApplyMs: z.number(),
      })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.equal(audit.unattributedPaidGuestCharges, 1);
    assert.equal(audit.guestFullScans, 1);
    assert.equal((await receiptData(f.out)).groups["delete"], 2);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: guestHttp, emit: f.emit }), 0);
    const clean = (await readFile(path.join(f.dir, "apply.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) =>
        z
          .object({
            event: z.string(),
            guestFullScans: z.number().optional(),
            guestDeltaScans: z.number().optional(),
            unattributedPaidGuestCharges: z.number().optional(),
          })
          .parse(JSON.parse(line)),
      )
      .find((event) => event.event === "clean_readback");
    assert.equal(clean?.guestFullScans, 1);
    assert.equal(clean?.guestDeltaScans, 2);
    assert.equal(clean?.unattributedPaidGuestCharges, 1);
    // The whole time once for each command, in three stretches.
    const whole = since.filter((from) => from < created - 86400);
    assert.deepEqual([whole.length, new Set(whole.slice(0, 3)).size], [6, 3]);
  }));
const RENEWAL_CLAIM_MIGRATION =
  "../apps/web/src/subscriptions/renewal/migrations/0001-renewal-notice-claim.sql";
const RECEIPT_CLAIM_MIGRATION =
  "../apps/web/src/subscriptions/receipt/migrations/0001-subscription-receipt-claim.sql";
async function writerTables(
  f: Awaited<ReturnType<typeof setup>>,
  migrations = [RENEWAL_CLAIM_MIGRATION, RECEIPT_CLAIM_MIGRATION],
) {
  await sequence(migrations, async (file) => {
    const sql = await readFile(new URL(file, import.meta.url), "utf8");
    await sequence(
      sql
        .replace(/^--.*$/gm, "")
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean),
      async (statement) => {
        await f.db.query(statement);
      },
    );
  });
  await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
}
// --- Native signup (CB sign-up slice 2): the intent table and its sign-in tokens ---
/** Applies the reviewed intent migration and re-pins the fixture's schema file to it. */
const addNativeSignup = (f: Awaited<ReturnType<typeof setup>>) =>
  applyMigration(f, "0002-native-signup-intent.sql");
async function applyMigration(f: Awaited<ReturnType<typeof setup>>, name: string) {
  const sql = await readFile(
    new URL(`../apps/web/src/signup/migrations/${name}`, import.meta.url),
    "utf8",
  );
  await sequence(
    sql
      .replace(/^--.*$/gm, "")
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean),
    async (statement) => {
      await f.db.query(statement);
    },
  );
  await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
}
async function plantIntent(
  f: Awaited<ReturnType<typeof setup>>,
  row: { identityHmac: string; email: string | null; userId: string | null; state: string },
) {
  await f.db.execute(
    "INSERT INTO egghead_NativeSignupIntent (identityHmac,intentId,email,state,userId,expiresAt,createdAt,updatedAt) VALUES (?,?,?,?,?,'2022-06-02','2022-06-01','2022-06-01')",
    [row.identityHmac, randomUUID(), row.email, row.state, row.userId],
  );
}
/** A checkout token under the identity HMAC and a sign-in link holding the user id. */
async function plantSignupTokens(
  f: Awaited<ReturnType<typeof setup>>,
  identityHmac: string,
  userId: string,
) {
  const rows: [string, string][] = [
    [signupCheckoutIdentifier(identityHmac), sha(`checkout-${identityHmac}`)],
    [`signup-link:${sha(`link-${identityHmac}-${userId}`)}`, userId],
  ];
  await sequence(rows, async ([tokenIdentifier, token]) => {
    await f.db.execute(
      "INSERT INTO egghead_VerificationToken (identifier,token,expires,createdAt) VALUES (?,?,'2022-06-02','2022-06-01')",
      [tokenIdentifier, token],
    );
  });
}
const intentRows = async (f: Awaited<ReturnType<typeof setup>>) =>
  (
    await queryRows(
      f.db,
      "SELECT identityHmac FROM egghead_NativeSignupIntent ORDER BY identityHmac",
    )
  ).map((row) => z.object({ identityHmac: z.string() }).parse(row).identityHmac);
const signupTokenRows = async (f: Awaited<ReturnType<typeof setup>>) =>
  (
    await queryRows(
      f.db,
      "SELECT identifier FROM egghead_VerificationToken WHERE identifier LIKE 'signup-%' ORDER BY identifier",
    )
  ).map((row) => z.object({ identifier: z.string() }).parse(row).identifier);
const tableCounts = async (out: string) =>
  z
    .object({
      tables: z.record(z.string(), z.object({ delete: z.number(), anonymize: z.number() })),
    })
    .parse(JSON.parse(await readFile(out, "utf8"))).tables;

void test("native signup absent: before the DDL the pass plans no intent table and applies unchanged", async () =>
  fixture(async (f) => {
    await f.dry();
    assert.equal((await tableCounts(f.out))["egghead_NativeSignupIntent"], undefined);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
  }));

void test("native signup: deletes the subject's intents (by HMAC and by user id) and both token namespaces; keeps others; value-free", async () =>
  fixture(async (f) => {
    await addNativeSignup(f);
    const bystander = await suppressionHmac("clean@example.invalid", key);
    const oldAddress = await suppressionHmac("old-address@example.invalid", key);
    // An open guest checkout under the erased address, carrying the plaintext email.
    await plantIntent(f, {
      identityHmac: f.hmac,
      email: "erase@example.invalid",
      userId: null,
      state: "session_open",
    });
    // A fulfilled intent from another address that created this CB user.
    await plantIntent(f, {
      identityHmac: oldAddress,
      email: null,
      userId: "target",
      state: "fulfilled",
    });
    await plantIntent(f, {
      identityHmac: bystander,
      email: "clean@example.invalid",
      userId: null,
      state: "started",
    });
    await plantSignupTokens(f, f.hmac, "target");
    await plantSignupTokens(f, bystander, "someone-else");
    await f.dry();
    const tables = await tableCounts(f.out);
    assert.deepEqual(tables["egghead_NativeSignupIntent"], { delete: 2, anonymize: 0 });
    assert.deepEqual(tables["egghead_VerificationToken"], { delete: 2, anonymize: 0 });
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.deepEqual(await intentRows(f), [bystander]);
    assert.deepEqual(
      (await signupTokenRows(f)).toSorted(),
      [
        signupCheckoutIdentifier(bystander),
        `signup-link:${sha(`link-${bystander}-someone-else`)}`,
      ].toSorted(),
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.ok(journal.includes("clean_readback"));
    for (const text of [await readFile(f.out, "utf8"), journal])
      for (const value of [f.hmac, oldAddress, bystander, "erase@example.invalid"])
        assert.equal(text.includes(value), false);
  }));

for (const late of ["intent", "token"] as const)
  void test(`native signup: a ${late} re-added for the erased subject after commit fails the readback`, async () =>
    fixture(async (f) => {
      await addNativeSignup(f);
      await plantIntent(f, {
        identityHmac: f.hmac,
        email: null,
        userId: null,
        state: "started",
      });
      await f.dry();
      const apply = await f.applyArgs();
      await assert.rejects(
        runCli(apply.argv, f.env, {
          http: f.http,
          emit: f.emit,
          beforeRead: async (phase) => {
            if (phase !== "deleted-readback") return;
            if (late === "intent")
              await plantIntent(f, {
                identityHmac: f.hmac,
                email: null,
                userId: null,
                state: "started",
              });
            else await plantSignupTokens(f, f.hmac, "target");
          },
        }),
        // The same primary key coming back fails the planned-key readback first.
        late === "intent"
          ? /^ErasureError: DELETE_READBACK_FAILED$/
          : /^ErasureError: NATIVE_SIGNUP_READBACK_FAILED$/,
      );
    }));
async function plantCheckoutToken(f: Awaited<ReturnType<typeof setup>>, identityHmac: string) {
  await f.db.execute(
    "INSERT INTO egghead_VerificationToken (identifier,token,expires,createdAt) VALUES (?,?,'2022-06-02','2022-06-01')",
    [signupCheckoutIdentifier(identityHmac), sha(`checkout-${identityHmac}`)],
  );
}

const MARKERS = [
  ["team-invite-send", "sent"],
  ["signup-held-send", "sent"],
  ["checkout-link-send", "sent-2"],
  ["signin-link-send", "sent-1"],
  ["signin-link-send", "sent-3"],
  ["payment-note-send", "sent-1"],
  // A press of the form names its own, and one whose email went has two.
  ["signup-form-send", sha("held:one-press")],
  ["signup-form-send", sha("sent:one-press")],
  ["hold-lift-send", "sent"],
  // The link that brings an old account back, twice, and what counts it.
  ["old-account-link", sha("sealed:one")],
  ["old-account-link", sha("sealed:two")],
  ["old-account-send", "sent-1"],
  // Counted for the whole site, never under an address. Erasure looks for it all the same.
  ["old-account-site", "sent-1"],
] as const;
const plantMarkers = (f: Awaited<ReturnType<typeof setup>>, identityHmac: string) =>
  sequence(MARKERS, async ([purpose, token]) => {
    // Newer than the erasure: anyone can start one by typing the address.
    await f.db.execute(
      "INSERT INTO egghead_VerificationToken (identifier,token,expires,createdAt) VALUES (?,?,'2024-06-01 00:05:00','2024-06-01')",
      [sendWindowIdentifier(purpose, identityHmac), token],
    );
  });
const markerRows = async (f: Awaited<ReturnType<typeof setup>>) =>
  (
    await queryRows(
      f.db,
      "SELECT DISTINCT identifier FROM egghead_VerificationToken ORDER BY identifier",
    )
  )
    .map((row) => z.object({ identifier: z.string() }).parse(row))
    .filter(isSendWindowRow)
    .map((row) => row.identifier);
void test("send limits: an erased member's markers go, for every address a sign-up linked to them, and nobody else's", async () =>
  fixture(async (f) => {
    await addNativeSignup(f);
    const oldAddress = await suppressionHmac("old-address@example.invalid", key);
    const bystander = await suppressionHmac("clean@example.invalid", key);
    await plantIntent(f, {
      identityHmac: oldAddress,
      email: null,
      userId: "target",
      state: "fulfilled",
    });
    await sequence([f.hmac, oldAddress, bystander], (identityHmac) =>
      plantMarkers(f, identityHmac),
    );
    await f.dry();
    assert.deepEqual((await tableCounts(f.out))["egghead_VerificationToken"], {
      delete: 2 * MARKERS.length,
      anonymize: 0,
    });
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.deepEqual(
      await markerRows(f),
      identityTokenIdentifiers(bystander)
        .filter((kept) => kept !== signupCheckoutIdentifier(bystander))
        .toSorted(),
    );
  }));

void test("send limits: a marker re-added after commit fails the readback", async () =>
  fixture(async (f) => {
    await addNativeSignup(f);
    await f.dry();
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeRead: async (phase) => {
          if (phase === "deleted-readback") await plantMarkers(f, f.hmac);
        },
      }),
      /^ErasureError: NATIVE_SIGNUP_READBACK_FAILED$/,
    );
  }));

void test("native signup (Sol r1 data-3): an intent linked by user id under another HMAC takes its own checkout token with it", async () =>
  fixture(async (f) => {
    await addNativeSignup(f);
    const oldAddress = await suppressionHmac("old-address@example.invalid", key);
    await plantIntent(f, {
      identityHmac: oldAddress,
      email: null,
      userId: "target",
      state: "fulfilled",
    });
    await plantCheckoutToken(f, oldAddress);
    await f.dry();
    const tables = await tableCounts(f.out);
    assert.deepEqual(tables["egghead_NativeSignupIntent"], { delete: 1, anonymize: 0 });
    assert.deepEqual(tables["egghead_VerificationToken"], { delete: 1, anonymize: 0 });
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.deepEqual(await intentRows(f), []);
    assert.deepEqual(await signupTokenRows(f), []);
  }));

void test("native signup (Sol r3 data d2): erasing a former account keeps a new guest's restarted intent at its old address, and the token", async () =>
  fixture(async (f) => {
    await addNativeSignup(f);
    // The account "target" bought from old-address, then changed its email to
    // the erased address. A new guest restarted old-address's fulfilled intent:
    // the restart wrote exactly this row (native-signup.mysql "r3 d2"), with no
    // userId. Before the fix it kept userId "target" and went with the account.
    const oldAddress = await suppressionHmac("old-address@example.invalid", key);
    await plantIntent(f, {
      identityHmac: oldAddress,
      email: "old-address@example.invalid",
      userId: null,
      state: "started",
    });
    await plantCheckoutToken(f, oldAddress);
    await f.dry();
    const tables = await tableCounts(f.out);
    assert.equal(tables["egghead_NativeSignupIntent"]?.delete ?? 0, 0);
    assert.equal(tables["egghead_VerificationToken"]?.delete ?? 0, 0);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.deepEqual(await intentRows(f), [oldAddress]);
    assert.deepEqual(await signupTokenRows(f), [signupCheckoutIdentifier(oldAddress)]);
  }));

for (const late of ["intent", "token"] as const)
  void test(`native signup (Sol r1 data-3): an unplanned ${late} keyed by another HMAC but tied to the subject fails the readback`, async () =>
    fixture(async (f) => {
      await addNativeSignup(f);
      const oldAddress = await suppressionHmac("old-address@example.invalid", key);
      const otherAddress = await suppressionHmac("other-address@example.invalid", key);
      // The plan sees one userId-linked intent under oldAddress.
      await plantIntent(f, {
        identityHmac: oldAddress,
        email: null,
        userId: "target",
        state: "fulfilled",
      });
      await f.dry();
      const apply = await f.applyArgs();
      await assert.rejects(
        runCli(apply.argv, f.env, {
          http: f.http,
          emit: f.emit,
          beforeRead: async (phase) => {
            if (phase !== "deleted-readback") return;
            // A different HMAC from any the plan or the subject holds, linked by user id.
            if (late === "intent")
              await plantIntent(f, {
                identityHmac: otherAddress,
                email: null,
                userId: "target",
                state: "fulfilled",
              });
            // A checkout token under the planned intent's own HMAC.
            else await plantCheckoutToken(f, oldAddress);
          },
        }),
        /^ErasureError: NATIVE_SIGNUP_READBACK_FAILED$/,
      );
    }));
for (const mode of ["apply", "readback-only"] as const)
  for (const leftover of ["intent by user id", "checkout token", "sign-in link token"] as const)
    void test(`native signup (Sol r3 data, unverified): ${mode} refuses a leftover ${leftover}`, async () =>
      fixture(async (f) => {
        await addNativeSignup(f);
        const oldAddress = await suppressionHmac("old-address@example.invalid", key);
        const otherAddress = await suppressionHmac("other-address@example.invalid", key);
        // The plan sees one intent linked to the subject by user id.
        await plantIntent(f, {
          identityHmac: oldAddress,
          email: null,
          userId: "target",
          state: "fulfilled",
        });
        const plant = async () => {
          if (leftover === "intent by user id")
            // Found only by user id: an HMAC neither the plan nor the subject holds.
            await plantIntent(f, {
              identityHmac: otherAddress,
              email: null,
              userId: "target",
              state: "fulfilled",
            });
          else if (leftover === "checkout token") await plantCheckoutToken(f, oldAddress);
          else
            await f.db.execute(
              "INSERT INTO egghead_VerificationToken (identifier,token,expires,createdAt) VALUES (?,?,'2022-06-02','2022-06-01')",
              [`signup-link:${sha(`late-link-${leftover}`)}`, "target"],
            );
        };
        await f.dry();
        const apply = await f.applyArgs();
        if (mode === "apply") {
          await assert.rejects(
            runCli(apply.argv, f.env, {
              http: f.http,
              emit: f.emit,
              beforeRead: async (phase) => {
                if (phase === "deleted-readback") await plant();
              },
            }),
            /^ErasureError: NATIVE_SIGNUP_READBACK_FAILED$/,
          );
          return;
        }
        // Continuation: the apply commits, its readback runs out of budget and
        // is sealed, the leftover lands, then --readback-only resumes.
        let slowed = false;
        assert.equal(
          await runCli(apply.argv, f.env, {
            http: f.http,
            emit: f.emit,
            readBudgetMs: 1000,
            beforeRead: async (phase, id, db) => {
              if (slowed || phase !== "deleted-readback" || id !== "target") return;
              slowed = true;
              await db.query("SELECT SLEEP(1.05)");
            },
          }),
          2,
        );
        assert.ok(slowed);
        await plant();
        const pending = path.join(f.dir, "apply.jsonl.readback-sealed");
        const bytes = await readFile(pending, "utf8");
        const original = await readFile(f.sourcePath, "utf8");
        await assert.rejects(
          runCli(
            [
              "--readback-only",
              pending,
              "--readback-sha",
              sha(bytes),
              "--source-proof",
              f.sourcePath,
              "--source-sha",
              sha(original),
              "--out",
              path.join(f.dir, "resumed.jsonl"),
            ],
            f.env,
            { http: f.http, emit: f.emit },
          ),
          /^ErasureError: NATIVE_SIGNUP_READBACK_FAILED$/,
        );
      }));
void test("native signup: an intent row under the erased HMAC that the plan never saw fails the readback", async () =>
  fixture(async (f) => {
    await addNativeSignup(f);
    await f.dry();
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeRead: async (phase) => {
          if (phase !== "deleted-readback") return;
          await plantIntent(f, {
            identityHmac: f.hmac,
            email: null,
            userId: null,
            state: "started",
          });
        },
      }),
      /^ErasureError: NATIVE_SIGNUP_READBACK_FAILED$/,
    );
  }));

for (const personal of ["email", "user-id"])
  void test(`owned unprefixed GrantEventReceipt JSON ${personal} holds only target`, async () =>
    fixture(async (f) => {
      await writerTables(f);
      await addCleanSubject(f);
      await refreshEvidence(f);
      const payload = JSON.stringify({
        nested: { value: personal === "email" ? "erase@example.invalid" : "target" },
      });
      await f.db.execute(
        "INSERT INTO GrantEventReceipt(stripeEventId,observedAt,receipt) VALUES (?,1,?)",
        ["evt_personal", payload],
      );
      const columns = await inventory(f.db),
        discovery = await discover(f.db, columns, key);
      assert.ok(
        discovery.hits.some(
          (hit) =>
            hit.table === "GrantEventReceipt" &&
            hit.kind === (personal === "email" ? "email" : "user-reference"),
        ),
      );
      await f.dry();
      const audit = await receiptData(f.out);
      assert.equal(audit.expectedDeleteCount, 1);
      assert.equal(audit.blockerCounts["RETAINED_WRITER_PERSONAL_DATA"], 1);
      const before = await queryRows(f.db, "SELECT * FROM GrantEventReceipt");
      const apply = await f.applyArgs();
      assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
      assert.deepEqual(await queryRows(f.db, "SELECT * FROM GrantEventReceipt"), before);
      assert.equal(
        (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
        1,
      );
    }));
void test("all eight named writer tables are retained, maps preserve provider/source IDs and other prefixes stay ignored", async () =>
  fixture(async (f) => {
    await writerTables(f);
    await f.db.query(
      "CREATE TABLE unrelated_GrantEventReceipt (id varchar(255) PRIMARY KEY,payload json)",
    );
    await f.db.execute("INSERT INTO unrelated_GrantEventReceipt VALUES (?,?)", [
      "other",
      JSON.stringify({ email: "erase@example.invalid" }),
    ]);
    await f.db.execute("INSERT INTO GrantEventClaim VALUES ('evt_retained','2020-01-01 00:00:00')");
    await f.db.execute(
      "INSERT INTO GrantEventParked(stripeEventId,parkedAt,reason) VALUES ('evt_retained',1,'fixture')",
    );
    await f.db.execute("INSERT INTO GrantEventReceipt VALUES (?,1,?)", [
      "evt_retained",
      JSON.stringify({ subjectRef: sha("synthetic-keyed-ref") }),
    ]);
    await f.db.execute("INSERT INTO GrantSubscriptionMap VALUES ('sub_retained','legacy-source')");
    await f.db.execute(
      "INSERT INTO GrantEventResolution(stripeEventId,resolvedAt,operator,receipt) VALUES (?,1,'fixture',?)",
      ["resolution", JSON.stringify({ subjectRef: sha("synthetic-keyed-ref") })],
    );
    await f.db.execute("INSERT INTO RenewalNoticeSubscription VALUES ('sub_retained')");
    await f.db.execute(
      "INSERT INTO RenewalNoticeClaim(subscriptionId,periodEnd,state) VALUES ('sub_retained',1,'erased')",
    );
    await f.db.execute(
      "INSERT INTO SubscriptionReceiptClaim(invoiceId,state) VALUES ('in_retained','erased')",
    );
    const evidence = sealEvidence(
      {
        ...f.evidence,
        facts: f.evidence.facts.map((row) => ({
          ...row,
          evidence: { ...row.evidence, subscriptionIds: ["sub_retained"] },
        })),
      },
      key,
    );
    await writeFile(f.railsPath, evidence);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(evidence);
    const lineageHttp: typeof fetch = async (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      return url.pathname === "/v1/subscriptions/sub_retained"
        ? Response.json({
            id: "sub_retained",
            customer: "cus_retained",
            created: 100,
            status: "canceled",
          })
        : url.searchParams.get("customer") === "cus_retained"
          ? Response.json({ data: [], has_more: false })
          : f.http(raw);
    };
    const tables = [
      "GrantEventClaim",
      "GrantEventReceipt",
      "GrantSubscriptionMap",
      "GrantEventResolution",
      "GrantEventParked",
      "RenewalNoticeSubscription",
      "RenewalNoticeClaim",
      "SubscriptionReceiptClaim",
    ];
    const before = await Promise.all(
      tables.map((table) => queryRows(f.db, `SELECT * FROM ${identifier(table)}`)),
    );
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: lineageHttp, emit: f.emit }),
      0,
    );
    const audit = z
      .object({
        ignoredTables: z.array(z.string()),
        retainedWriterPolicies: z.record(z.string(), z.string()),
      })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.ok(audit.ignoredTables.includes("unrelated_GrantEventReceipt"));
    assert.deepEqual(Object.keys(audit.retainedWriterPolicies).toSorted(), tables.toSorted());
    assert.equal(audit.retainedWriterPolicies["GrantEventParked"], "keyed-parked");
    assert.ok(tables.every((table) => !audit.ignoredTables.includes(table)));
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 1);
    const forbidden = {
      table: "GrantEventReceipt",
      key: { stripeEventId: "evt_retained" },
      before: before[1]?.[0] ?? {},
      set: null,
    };
    await assert.rejects(mutate(f.db, forbidden), /unbounded mutation refused/);
    const forbiddenBatch = changeBatches([forbidden])[0];
    assert.ok(forbiddenBatch);
    await assert.rejects(
      mutateBatch(f.db, await inventory(f.db), forbiddenBatch),
      /UNBOUNDED_MUTATION_REFUSED/,
    );
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: lineageHttp, emit: f.emit }), 0);
    assert.deepEqual(
      await Promise.all(
        tables.map((table) => queryRows(f.db, `SELECT * FROM ${identifier(table)}`)),
      ),
      before,
    );
  }));
// SubscriptionReceiptClaim is operator-applied only when receipts switch on, so production
// runs the erasure pass without it: discovery reads the live schema, and an absent owned
// table is simply not there to retain.
void test("the erasure pass runs end to end with SubscriptionReceiptClaim absent", async () =>
  fixture(async (f) => {
    await writerTables(f, [RENEWAL_CLAIM_MIGRATION]);
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'SubscriptionReceiptClaim'",
        )
      )[0]?.["n"],
      0,
    );
    await f.dry();
    const audit = z
      .object({ retainedWriterPolicies: z.record(z.string(), z.string()) })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.equal(audit.retainedWriterPolicies["RenewalNoticeClaim"], "keyed-claim");
    // The audit records the declared policy; the table itself was never created.
    assert.equal(audit.retainedWriterPolicies["SubscriptionReceiptClaim"], "keyed-claim");
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 1);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      0,
    );
  }));
void test("final writer rediscovery forces original user IDs even after the User row is deleted", async () =>
  fixture(async (f) => {
    await writerTables(f);
    await f.dry();
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeTransaction: async () => {
          await f.db.execute("INSERT INTO GrantEventReceipt VALUES (?,1,?)", [
            "evt_late",
            JSON.stringify({ userId: "target" }),
          ]);
        },
      }),
      /FINAL_SUPPRESSION_REDISCOVERY_FAILED/,
    );
    const audit = (await readFile(path.join(f.dir, "apply.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) =>
        z
          .object({ event: z.string(), remainingWriterPersonalHits: z.number().optional() })
          .parse(JSON.parse(line)),
      );
    assert.equal(
      audit.find((event) => event.event === "rediscovery")?.remainingWriterPersonalHits,
      1,
    );
    assert.equal(
      audit.some((event) => event.event === "clean_readback"),
      false,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      0,
    );
  }));
void test("other table prefixes are ignored and named; owned unknown identity schema still blocks globally", async () =>
  fixture(async (f) => {
    await f.db.query("CREATE TABLE other_User(email TEXT)");
    await f.db.execute("INSERT INTO other_User(email) VALUES ('erase@example.invalid')");
    await f.dry();
    const receipt = z
      .object({ ignoredTables: z.array(z.string()) })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.deepEqual(receipt.ignoredTables, ["other_User"]);
    await f.db.query(
      "CREATE TABLE egghead_UnknownIdentity(id varchar(32) PRIMARY KEY,email varchar(255))",
    );
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    const out = path.join(f.dir, "unknown-identity.json");
    assert.equal(
      await runCli([...f.args, "--out", out], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    assert.equal((await receiptData(out)).blockerCounts["UNMAPPED_IDENTITY_COLUMN"], 1);
  }));
void test("non-leading composite Account keys survive actual CLI locked drift comparison and apply", async () =>
  fixture(async (f) => {
    await f.db.query("ALTER TABLE egghead_Account ADD createdAt timestamp NULL");
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId,createdAt) VALUES ('target','oauth','fixture','opaque','2020-01-01 00:00:00')",
    );
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.equal((await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Account"))[0]?.["n"], 0);
  }));
void test("CLI direct-request exception clears only unknown OAuth creation and is sealed for apply", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','github','synthetic-direct-request')",
    );
    const unreviewed = path.join(f.dir, "unreviewed.json");
    assert.equal(
      await runCli([...f.args, "--out", unreviewed], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    const file = path.join(f.dir, "direct-request.json");
    const entry = {
      subject: keyed("target", key).slice(0, 16),
      code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
      reason: "direct_request",
      requestedAt: "2023-01-02T00:00:00.001Z",
      reviewer: "fixture-reviewer",
    };
    const bytes = JSON.stringify({
      version: 1,
      approval: "fixture-review",
      subjects: [],
      entries: [entry],
    });
    await writeFile(file, bytes);
    f.args.push("--creation-exceptions", file, "--creation-exceptions-sha", sha(bytes));
    await f.dry();
    const receipt = z
      .object({
        creationExceptionSha256: z.string(),
        reviewedBlockerExceptions: z.number(),
        groups: z.object({ delete: z.number() }),
        blockerCounts: z.record(z.string(), z.number()),
      })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.equal(receipt.creationExceptionSha256, sha(bytes));
    assert.equal(receipt.reviewedBlockerExceptions, 1);
    assert.equal(receipt.groups.delete, 1);
    assert.equal(receipt.blockerCounts["OAUTH_ACCOUNT_CREATION_UNKNOWN"], undefined);
    const plan = z
      .object({
        creationExceptionSha256: z.string(),
        reviewedBlockerExceptions: z.array(z.unknown()),
      })
      .parse(openPlan(await readFile(f.out + ".sealed-plan", "utf8"), key));
    assert.equal(plan.creationExceptionSha256, sha(bytes));
    assert.deepEqual(plan.reviewedBlockerExceptions, [entry]);
    assert.equal((await readFile(f.out, "utf8")).includes("fixture-reviewer"), false);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.equal((await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Account"))[0]?.["n"], 0);
  }));
void test("CLI direct-request exception refuses invalid code, intent, reviewer, subject and request time", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','github','synthetic-direct-request')",
    );
    const entry = {
      subject: keyed("target", key).slice(0, 16),
      code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
      reason: "direct_request",
      requestedAt: "2023-01-02T00:00:00.001Z",
      reviewer: "fixture-reviewer",
    };
    const cases = [
      { name: "code", change: { code: "STRIPE_READ_TIMEOUT" }, code: null },
      { name: "reason", change: { reason: "imported" }, code: null },
      { name: "reviewer", change: { reviewer: " " }, code: null },
      { name: "date-shape", change: { requestedAt: "2023-01-02T00:00:00" }, code: null },
      {
        name: "before-erasure",
        change: { requestedAt: "2022-12-31T23:59:59.999Z" },
        code: "EXCEPTION_REQUEST_BEFORE_ERASURE",
      },
      {
        name: "date-only-before",
        change: { requestedAt: "2022-12-31" },
        code: "EXCEPTION_REQUEST_BEFORE_ERASURE",
      },
      {
        name: "future",
        change: { requestedAt: "2099-01-01" },
        code: "EXCEPTION_REQUEST_DATE_INVALID",
      },
      {
        name: "unknown-subject",
        change: { subject: "f".repeat(16) },
        code: "EXCEPTION_SUBJECT_NOT_DISCOVERED",
      },
    ];
    await sequence(cases, async (scenario) => {
      const file = path.join(f.dir, `${scenario.name}-exception.json`);
      const bytes = JSON.stringify({
        version: 1,
        approval: "fixture-review",
        subjects: [],
        entries: [{ ...entry, ...scenario.change }],
      });
      await writeFile(file, bytes);
      const out = path.join(f.dir, `${scenario.name}-out.json`);
      await assert.rejects(
        runCli(
          [
            ...f.args,
            "--creation-exceptions",
            file,
            "--creation-exceptions-sha",
            sha(bytes),
            "--out",
            out,
          ],
          f.env,
          { http: emptyHttp, emit: f.emit },
        ),
        scenario.code === null ? z.ZodError : { code: scenario.code },
      );
      await assert.rejects(readFile(out + ".sealed-plan"), { code: "ENOENT" });
    });
  }));

void test("CLI direct-request exception refuses new, edited, removed or differently sealed apply approvals", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','github','synthetic-direct-request')",
    );
    const entry = {
      subject: keyed("target", key).slice(0, 16),
      code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
      reason: "direct_request",
      requestedAt: "2023-01-02T00:00:00.001Z",
      reviewer: "fixture-reviewer",
    };
    const reviewed = { version: 1, approval: "fixture-review", subjects: [], entries: [entry] };
    const file = path.join(f.dir, "reviewed.json");
    const bytes = JSON.stringify(reviewed);
    await writeFile(file, bytes);
    f.args.push("--creation-exceptions", file, "--creation-exceptions-sha", sha(bytes));
    await f.dry();
    const apply = await f.applyArgs();
    await sequence(
      [
        { ...reviewed, entries: [{ ...entry, reviewer: "different-reviewer" }] },
        { ...reviewed, entries: [{ ...entry, requestedAt: "2023-01-03" }] },
        { ...reviewed, entries: [...reviewed.entries, { ...entry, subject: "f".repeat(16) }] },
        { ...reviewed, entries: [] },
      ],
      async (changed) => {
        const next = JSON.stringify(changed);
        await writeFile(file, next);
        const argv = [...apply.argv];
        argv[argv.indexOf("--creation-exceptions-sha") + 1] = sha(next);
        await assert.rejects(runCli(argv, f.env, { http: emptyHttp, emit: f.emit }), {
          code: "CREATION_EXCEPTION_CHANGED",
        });
      },
    );
    await writeFile(file, bytes);
    const removed = new Set([
      apply.argv.indexOf("--creation-exceptions"),
      apply.argv.indexOf("--creation-exceptions") + 1,
      apply.argv.indexOf("--creation-exceptions-sha"),
      apply.argv.indexOf("--creation-exceptions-sha") + 1,
    ]);
    await assert.rejects(
      runCli(
        apply.argv.filter((_value, index) => !removed.has(index)),
        f.env,
        { http: emptyHttp, emit: f.emit },
      ),
      { code: "CREATION_EXCEPTION_CHANGED" },
    );

    const sealedPath = f.out + ".sealed-plan";
    const original = await readFile(sealedPath, "utf8");
    const sealed = z
      .object({ receiptSha256: z.string() })
      .passthrough()
      .parse(openPlan(original, key));
    await sequence(
      [
        { ...sealed, reviewedBlockerExceptions: [] },
        { ...sealed, creationExceptionSha256: sha("different-approved-file") },
        { ...sealed, creationExceptionSha256: undefined },
      ],
      async (edited) => {
        await writeFile(sealedPath, sealPlan(edited, key));
        await assert.rejects(runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), {
          code: "SEALED_CREATION_EXCEPTION_CHANGED",
        });
      },
    );
    await writeFile(sealedPath, original);
    assert.equal((await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Account"))[0]?.["n"], 1);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));

void test("CLI direct-request exception cannot be introduced at apply after an unexcepted dry plan", async () =>
  fixture(async (f) => {
    await f.dry();
    const file = path.join(f.dir, "new-exception.json");
    const bytes = JSON.stringify({
      version: 1,
      approval: "fixture-review",
      subjects: [],
      entries: [
        {
          subject: keyed("target", key).slice(0, 16),
          code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
          reason: "direct_request",
          requestedAt: "2023-01-02",
          reviewer: "fixture-reviewer",
        },
      ],
    });
    await writeFile(file, bytes);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(
        [...apply.argv, "--creation-exceptions", file, "--creation-exceptions-sha", sha(bytes)],
        f.env,
        { http: emptyHttp, emit: f.emit },
      ),
      { code: "CREATION_EXCEPTION_CHANGED" },
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));

void test("CLI direct-request exception cannot hide a fresh return during locked apply recheck", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','github','synthetic-direct-request')",
    );
    const file = path.join(f.dir, "reviewed.json");
    const bytes = JSON.stringify({
      version: 1,
      approval: "fixture-review",
      subjects: [],
      entries: [
        {
          subject: keyed("target", key).slice(0, 16),
          code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
          reason: "direct_request",
          requestedAt: "2023-01-02T00:00:00.001Z",
          reviewer: "fixture-reviewer",
        },
      ],
    });
    await writeFile(file, bytes);
    f.args.push("--creation-exceptions", file, "--creation-exceptions-sha", sha(bytes));
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeTransaction: async (_candidate, db) => {
          await db.execute(
            "INSERT INTO egghead_Session(sessionToken,userId,expires) VALUES ('synthetic-new-session','target','2030-01-01 00:00:00')",
          );
        },
      }),
      2,
    );
    assert.equal((await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Account"))[0]?.["n"], 1);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
    assert.equal(
      (await readFile(path.join(f.dir, "apply.jsonl"), "utf8")).includes("clean_readback"),
      false,
    );
  }));

void test("CLI direct-request exception filtered run still refuses unread pre-Axiom peer closures", async () =>
  fixture(async (f) => {
    const scoped = await subjectFixture(f);
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','github','synthetic-filtered-request')",
    );
    const file = path.join(f.dir, "reviewed-filtered.json");
    const bytes = JSON.stringify({
      version: 1,
      approval: "fixture-review",
      subjects: [],
      entries: [
        {
          subject: keyed("target", key).slice(0, 16),
          code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
          reason: "direct_request",
          requestedAt: "2023-01-02T00:00:00.001Z",
          reviewer: "fixture-reviewer",
        },
      ],
    });
    await writeFile(file, bytes);
    f.args.push("--creation-exceptions", file, "--creation-exceptions-sha", sha(bytes));
    await f.dry();
    const accepted = await receiptData(f.out);
    assert.equal(
      accepted.targets.find((row) => row.subject === keyed("target", key).slice(0, 16))?.group,
      "delete",
    );
    const rails = railsEvidenceSchema.parse(
      openPlan(await readFile(f.railsPath, "utf8"), key, "rails-evidence"),
    );
    const clockless = (await clocklessFixture()).facts;
    const updated = sealEvidence(
      {
        ...rails,
        facts: rails.facts.map((row) =>
          row.hmac === f.hmac ? row : { hmac: row.hmac, evidence: clockless },
        ),
      },
      key,
    );
    await writeFile(f.railsPath, updated);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(updated);
    const before = await subjectChecksums(f, false);
    const out = path.join(f.dir, "filtered-refused.json");
    await assert.rejects(
      runCli([...f.args, ...scoped.filterArgs, "--out", out], f.env, {
        http: emptyHttp,
        emit: f.emit,
      }),
      { code: "PRE_AXIOM_UNSELECTED_CLOSURES_UNREAD" },
    );
    assert.deepEqual(await subjectChecksums(f, false), before);
    await assert.rejects(readFile(out), { code: "ENOENT" });
    console.log(
      JSON.stringify({
        event: "reviewed_exception_filtered_guard",
        validExceptionProvedByUnfilteredDry: true,
        code: "PRE_AXIOM_UNSELECTED_CLOSURES_UNREAD",
        rowsChanged: 0,
      }),
    );
  }));

void test("CLI direct-request exception malformed file prints only its boundary code", async () =>
  fixture(async (f) => {
    const reviewer = "PRIVATE_REVIEWER_TEXT_MUST_NOT_APPEAR";
    const request = "PRIVATE_REQUEST_TEXT_MUST_NOT_APPEAR";
    const file = path.join(f.dir, "malformed-review.json");
    const bytes = JSON.stringify({
      version: 1,
      approval: "fixture-review",
      subjects: [],
      entries: [
        {
          subject: keyed("target", key).slice(0, 16),
          code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
          reason: "direct_request",
          requestedAt: request,
          reviewer,
        },
      ],
    });
    await writeFile(file, bytes);
    const child = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("fixtures/erasure-cb/cli-runner.ts", import.meta.url)),
        ...f.args,
        "--creation-exceptions",
        file,
        "--creation-exceptions-sha",
        sha(bytes),
        "--out",
        f.out,
      ],
      {
        env: { ...f.env, ERASURE_TEST_GUARD_REPO: (await guardFixture()).dir },
        timeout: 30000,
      },
    ).then(
      () => assert.fail("malformed exception must refuse"),
      (error: unknown) =>
        z.object({ code: z.literal(1), stdout: z.string(), stderr: z.string() }).parse(error),
    );
    assert.equal(child.stdout, "");
    assert.deepEqual(JSON.parse(child.stderr), {
      event: "erasure_cb_pass_failed",
      code: "BOUNDARY_DATA_INVALID",
    });
    assert.equal((child.stdout + child.stderr).includes(reviewer), false);
    assert.equal((child.stdout + child.stderr).includes(request), false);
    console.log(
      JSON.stringify({
        event: "reviewed_exception_malformed_cli",
        exit: child.code,
        stdout: child.stdout,
        stderr: child.stderr,
      }),
    );
  }));

void test("CLI direct-request exception in an unfiltered full batch changes only its reviewed subject", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_User(id,email,createdAt) VALUES ('second','second@example.invalid','2019-07-02 00:00:00'),('returner','clean@example.invalid','2018-06-03 00:00:00')",
    );
    await sequence(["second@example.invalid", "clean@example.invalid"], async (email) => {
      await f.db.execute(
        "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 00:00:00')",
        [await suppressionHmac(email, key)],
      );
    });
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','github','synthetic-target'),('second','oauth','github','synthetic-second'),('returner','oauth','github','synthetic-returner')",
    );
    await f.db.execute(
      "INSERT INTO egghead_Session(sessionToken,userId,expires) VALUES ('synthetic-return-session','returner','2030-01-01 00:00:00')",
    );
    await refreshEvidence(f);
    assert.equal(
      f.args.some((arg) => arg.startsWith("--subject")),
      false,
    );
    const baselinePath = path.join(f.dir, "full-unreviewed.json");
    assert.equal(
      await runCli([...f.args, "--out", baselinePath], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    const before = await receiptData(baselinePath);
    assert.equal(before.targets.length, 3);
    assert.equal(before.blockerCounts["OAUTH_ACCOUNT_CREATION_UNKNOWN"], 3);
    const entry = {
      subject: keyed("target", key).slice(0, 16),
      code: "OAUTH_ACCOUNT_CREATION_UNKNOWN",
      reason: "direct_request",
      requestedAt: "2023-01-02T00:00:00.001Z",
      reviewer: "fixture-reviewer",
    };
    const file = path.join(f.dir, "full-reviewed.json");
    const bytes = JSON.stringify({
      version: 1,
      approval: "fixture-review",
      subjects: [],
      entries: [entry],
    });
    await writeFile(file, bytes);
    f.args.push("--creation-exceptions", file, "--creation-exceptions-sha", sha(bytes));
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    const after = await receiptData(f.out);
    assert.equal(after.targets.length, 3);
    assert.equal(after.expectedDeleteCount, 1);
    assert.equal(after.blockerCounts[entry.code], 2);
    assert.deepEqual(after.groups, {
      returned: 1,
      paid: 0,
      delete: 1,
      "erasure-time-unknown": 0,
      "held: unresolved coverage": 1,
      "charged after erasure": 0,
    });
    const originalTarget = before.targets.find((target) => target.subject === entry.subject);
    const reviewedTarget = after.targets.find((target) => target.subject === entry.subject);
    assert.ok(originalTarget && reviewedTarget);
    assert.equal(originalTarget.group, "held: unresolved coverage");
    assert.equal(reviewedTarget.group, "delete");
    assert.deepEqual(
      reviewedTarget.blockers,
      originalTarget.blockers.filter((code) => code !== entry.code),
    );
    for (const id of ["second", "returner"]) {
      const subject = keyed(id, key).slice(0, 16);
      const original = before.targets.find((target) => target.subject === subject);
      const current = after.targets.find((target) => target.subject === subject);
      assert.ok(original && current);
      assert.deepEqual(current, original);
      assert.ok(current.blockers.includes(entry.code));
      assert.equal(current.group, id === "second" ? "held: unresolved coverage" : "returned");
    }
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      0,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Account WHERE userId='target'"))[0]?.[
        "n"
      ],
      0,
    );
    await sequence(["second", "returner"], async (id) => {
      assert.equal(
        (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id=?", [id]))[0]?.["n"],
        1,
      );
      assert.equal(
        (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Account WHERE userId=?", [id]))[0]?.[
          "n"
        ],
        1,
      );
    });
    assert.equal(
      (
        await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_Session WHERE userId='returner'")
      )[0]?.["n"],
      1,
    );
  }));

void test("CLI dates_refused has no plan; reviewed creation exceptions must cover every clustered subject", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_User(id,email,createdAt) VALUES ('b','b@example.invalid','2020-01-02 00:00:00'),('c','c@example.invalid','2020-01-02 00:00:00')",
    );
    await sequence(["b@example.invalid", "c@example.invalid"], async (email) => {
      await f.db.execute(
        "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 00:00:00')",
        [await suppressionHmac(email, key)],
      );
    });
    await refreshEvidence(f);
    const out = path.join(f.dir, "dates.json");
    assert.equal(
      await runCli([...f.args, "--out", out], f.env, { http: emptyHttp, emit: f.emit }),
      2,
    );
    const refused = z
      .object({ mode: z.string(), code: z.string() })
      .parse(JSON.parse(await readFile(out, "utf8")));
    assert.equal(refused.mode, "dates-refused");
    assert.equal(refused.code, "IMPORT_SHAPED_DATES_REQUIRE_REVIEW");
    await assert.rejects(readFile(out + ".sealed-plan"));
    const file = path.join(f.dir, "exceptions.json");
    let bytes = JSON.stringify({
      version: 1,
      approval: "desk-fixture-review",
      subjects: [keyed("target", key).slice(0, 16)],
    });
    await writeFile(file, bytes);
    assert.equal(
      await runCli(
        [
          ...f.args,
          "--creation-exceptions",
          file,
          "--creation-exceptions-sha",
          sha(bytes),
          "--out",
          path.join(f.dir, "partial-exceptions.json"),
        ],
        f.env,
        { http: emptyHttp, emit: f.emit },
      ),
      2,
    );
    bytes = JSON.stringify({
      version: 1,
      approval: "desk-fixture-review",
      subjects: ["target", "b", "c"].map((id) => keyed(id, key).slice(0, 16)),
    });
    await writeFile(file, bytes);
    f.args.push("--creation-exceptions", file, "--creation-exceptions-sha", sha(bytes));
    await f.dry();
    const accepted = z
      .object({ creationExceptionSha256: z.string(), reviewedCreationSubjects: z.number() })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.equal(accepted.creationExceptionSha256, sha(bytes));
    assert.equal(accepted.reviewedCreationSubjects, 3);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
  }));
void test("CLI SOURCE_DATE_MISSING and TRANSACTION_READ_BUDGET_UNPROVEN are explicit diagnostic receipts", async () => {
  await fixture(async (f) => {
    await f.db.execute("UPDATE egghead_User SET createdAt=NULL WHERE id='target'");
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      2,
    );
    assert.equal(
      z.object({ code: z.string() }).parse(JSON.parse(await readFile(f.out, "utf8"))).code,
      "SOURCE_DATE_MISSING",
    );
  });
  await fixture(async (f) => {
    let time = 0;
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, {
        http: emptyHttp,
        emit: f.emit,
        monotonicNow: () => {
          time += 11000;
          return time;
        },
      }),
      3,
    );
    assert.equal((await receiptData(f.out)).blockerCounts["TRANSACTION_READ_BUDGET_EXCEEDED"], 1);
  });
});
void test("apply projection refuses before any write when remaining custody validity is too short", async () =>
  fixture(async (f) => {
    await f.dry();
    const apply = await f.applyArgs();
    const writer = JSON.stringify({
      ...f.sourceProof,
      credentialId: "fixture-writer",
      role: "readwriter",
      expiresAt: new Date(Date.now() + 10000).toISOString(),
    });
    await writeFile(apply.writerPath, writer);
    const argv = [...apply.argv];
    argv[argv.indexOf("--source-sha") + 1] = sha(writer);
    await assert.rejects(
      runCli(argv, f.env, { http: emptyHttp, emit: f.emit }),
      /APPLY_WINDOW_PROJECTION_EXCEEDED/,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("a COMMIT without an answer is never followed by a ROLLBACK, and the saved readback says how it ended", async () => {
  await sequence([true, false], async (landed) =>
    fixture(async (f) => {
      await f.dry();
      const apply = await f.applyArgs();
      let rollbacks = 0;
      await assert.rejects(
        runCli(apply.argv, f.env, {
          http: emptyHttp,
          emit,
          commit: async (db) => {
            if (landed) await db.query("COMMIT");
            throw new ErasureError("COMMIT_TRANSPORT_TIMEOUT");
          },
          rollback: () => {
            rollbacks++;
            return Promise.resolve();
          },
        }),
        /COMMIT_TRANSPORT_TIMEOUT/,
      );
      assert.equal(rollbacks, 0);
      const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
      assert.ok(
        journal.includes('"transactionState":"commit-requested","rollbackRequested":false'),
      );
      assert.equal(journal.includes("clean_readback"), false);
      assert.equal(journal.includes("user_committed"), false);
      const sealed = path.join(f.dir, "apply.jsonl.readback-sealed");
      const resumed = path.join(f.dir, "resume.jsonl");
      const resume = runCli(
        [
          ...f.args.slice(0, 6),
          "--readback-only",
          sealed,
          "--readback-sha",
          sha(await readFile(sealed, "utf8")),
          "--out",
          resumed,
        ],
        f.env,
        { http: emptyHttp, emit },
      );
      // If it landed, every check a deleted person gets is made for them now.
      // If it didn't, they are simply still to do.
      assert.equal(await resume, landed ? 0 : 2);
      const read = await readFile(resumed, "utf8");
      assert.ok(read.includes(`"deleted":${landed}`));
      assert.equal(read.includes('"event":"clean_readback"'), landed);
      assert.equal(read.includes('"event":"readback_incomplete"'), !landed);
      assert.ok(read.includes(`"remainingDeleteUsers":${landed ? 0 : 1}`));
      assert.equal(read.includes("not_deleted"), !landed);
      assert.ok(!read.includes("held_data_changed"));
      assert.equal(
        (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
        landed ? 0 : 1,
      );
    }),
  );
});
void test("sentinel inspection never locks unindexed userId scans, with absent and found collisions", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_OrganizationMembership(id,userId,invitedById) VALUES ('unrelated','other','someone')",
    );
    const columns = await inventory(f.db),
      other = await connect(f.raw);
    await other.query("SET SESSION innodb_lock_wait_timeout=1");
    try {
      await sequence(["absent", "collision"], async (expected) => {
        if (expected === "collision")
          await f.db.execute(
            "INSERT INTO egghead_OrganizationMembership(id,userId,invitedById) VALUES ('sentinel-member','erased','someone')",
          );
        await f.db.beginTransaction();
        try {
          assert.equal(await inspectSentinel(f.db, columns, true), expected);
          await other.execute(
            "UPDATE egghead_OrganizationMembership SET role=? WHERE id='unrelated'",
            [expected],
          );
        } finally {
          await f.db.rollback();
        }
      });
    } finally {
      await other.end();
    }
  }));
void test("discovery strips every required trailing email punctuation character", async () =>
  fixture(async (f) => {
    await f.db.query(
      "CREATE TABLE egghead_PunctuationCopy(id varchar(32) PRIMARY KEY,payload TEXT)",
    );
    await sequence(
      [".", ",", "!", "?", ";", ":", ")", "]", "}"].map((suffix, index) => ({ suffix, index })),
      async ({ suffix, index }) => {
        await f.db.execute("INSERT INTO egghead_PunctuationCopy(id,payload) VALUES (?,?)", [
          String(index),
          `Contact erase@example.invalid${suffix}`,
        ]);
      },
    );
    const found = await discover(f.db, await inventory(f.db), key);
    assert.equal(
      found.hits.filter((hit) => hit.table === "egghead_PunctuationCopy" && hit.kind === "email")
        .length,
      9,
    );
  }));
void test("multiple suppressed identities hold only their CB user while a clean user applies", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_User(id,email,createdAt) VALUES ('clean','clean@example.invalid','2020-01-03 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','fixture','alias@example.invalid')",
    );
    await sequence(["alias@example.invalid", "clean@example.invalid"], async (email) => {
      await f.db.execute(
        "INSERT INTO egghead_ErasureSuppression(hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 00:00:00')",
        [await suppressionHmac(email, key)],
      );
    });
    await refreshEvidence(f);
    const events: unknown[] = [];
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, {
        http: emptyHttp,
        emit: (event) => events.push(event),
      }),
      0,
    );
    const receipt = await receiptData(f.out);
    assert.equal(receipt.blockerCounts["MULTIPLE_SUPPRESSED_IDENTITIES_FOR_USER"], 1);
    assert.equal(receipt.groups["delete"], 1);
    assert.equal(receipt.groups["held: unresolved coverage"], 1);
    assert.ok(
      events.some(
        (event) =>
          z.object({ event: z.string(), readyForApply: z.boolean().optional() }).parse(event)
            .readyForApply === true,
      ),
    );
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='clean'"))[0]?.["n"],
      0,
    );
  }));
void test("all-held dry run returns 3 and honest readiness; zero-delete apply refuses", async () =>
  fixture(async (f) => {
    const guestHttp: typeof fetch = async (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      return url.pathname === "/v1/charges" && !url.searchParams.has("customer")
        ? new Response("", { status: 400 })
        : f.http(raw);
    };
    const events: unknown[] = [];
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, {
        http: guestHttp,
        emit: (event) => events.push(event),
      }),
      3,
    );
    assert.equal((await receiptData(f.out)).blockerCounts["GUEST_CHARGES_UNCHECKED"], 1);
    const event = z
      .object({ readyForApply: z.boolean() })
      .parse(
        events.find((entry) => z.object({ event: z.string() }).parse(entry).event === "dry_run"),
      );
    assert.equal(event.readyForApply, false);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }),
      /NOTHING_DELETABLE/,
    );
  }));
void test("held own-row readback excludes incidental closure rows and accounts for committed inviter anonymization", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_User(id,email,createdAt) VALUES ('held','held@example.invalid','2020-01-03 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_OrganizationMembership(id,userId,invitedById) VALUES ('held-member','held','target')",
    );
    const before = {
      egghead_User: await queryRows(f.db, "SELECT * FROM egghead_User"),
      egghead_OrganizationMembership: await queryRows(
        f.db,
        "SELECT * FROM egghead_OrganizationMembership",
      ),
    };
    const row = before.egghead_OrganizationMembership[0];
    assert.ok(row);
    const change = {
      table: "egghead_OrganizationMembership",
      key: { id: "held-member" },
      before: row,
      set: { invitedById: "erased" },
    };
    await mutate(f.db, change);
    await f.db.execute("UPDATE egghead_User SET name='Erased' WHERE id='target'");
    const after = {
      egghead_User: await queryRows(f.db, "SELECT * FROM egghead_User"),
      egghead_OrganizationMembership: await queryRows(
        f.db,
        "SELECT * FROM egghead_OrganizationMembership",
      ),
    };
    assert.deepEqual(heldOwnSnapshot(before, "held", [change]), heldOwnSnapshot(after, "held"));
    await f.db.execute("UPDATE egghead_User SET name='unexpected' WHERE id='held'");
    assert.notDeepEqual(
      heldOwnSnapshot(before, "held", [change]),
      heldOwnSnapshot(
        { ...after, egghead_User: await queryRows(f.db, "SELECT * FROM egghead_User") },
        "held",
      ),
    );
  }));
void test("a new paid checkout after erasure is came-back, not an automatic renewal fault", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_MerchantCustomer(id,userId,merchantAccountId,identifier) VALUES ('mc','target','account','cus_saved')",
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantCharge(id,userId,merchantAccountId,merchantProductId,merchantCustomerId,identifier,createdAt) VALUES ('charge','target','account','product','mc','ch_checkout','2024-01-01 00:00:00')",
    );
    await f.db.execute(
      "INSERT INTO egghead_MerchantSession(id,identifier,merchantAccountId) VALUES ('session','cs_checkout','account')",
    );
    await f.db.execute(
      "UPDATE egghead_Purchase SET merchantChargeId='charge',merchantSessionId='session',createdAt='2024-01-01 00:00:00' WHERE id='money'",
    );
    const events: unknown[] = [];
    const checkoutHttp: typeof fetch = async (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      if (url.pathname === "/v1/charges")
        return Response.json({
          data: [
            {
              id: "ch_checkout",
              customer: "cus_saved",
              created: Date.parse("2024-01-01T00:00:00Z") / 1000,
              paid: true,
              status: "succeeded",
              captured: true,
              refunded: false,
              invoice: null,
            },
          ],
          has_more: false,
        });
      return f.http(raw);
    };
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, {
        http: checkoutHttp,
        emit: (event) => events.push(event),
      }),
      3,
    );
    const receipt = await receiptData(f.out);
    assert.equal(receipt.groups["returned"], 1);
    assert.equal(receipt.groups["charged after erasure"], 0);
    assert.equal(receipt.paidChargesAfterErasure, 0);
    assert.equal(
      events.some((event) => JSON.stringify(event).includes("charge_after_erasure")),
      false,
    );
  }));
void test("unindexed relation reads lock only exact primary keys, not unrelated memberships", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_OrganizationMembership(id,userId,invitedById) VALUES ('own','target','someone'),('unrelated','elsewhere','someone')",
    );
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES ('target','oauth','fixture','opaque-composite')",
    );
    const indexes = await queryRows(f.db, "SHOW INDEX FROM egghead_OrganizationMembership");
    assert.equal(
      indexes.some((row) => row["Column_name"] === "userId"),
      false,
    );
    const columns = await inventory(f.db),
      discovery = await discover(f.db, columns, key),
      match = discovery.matches.get("target");
    assert.ok(match);
    const other = await connect(f.raw);
    await other.query("SET SESSION innodb_lock_wait_timeout=1");
    await f.db.beginTransaction();
    try {
      const locked = await targeted({
        marketingKey: undefined,
        db: f.db,
        columns,
        id: "target",
        match,
        discovery,
        lock: true,
      });
      assert.equal(locked["egghead_Account"]?.length, 1);
      await other.execute(
        "UPDATE egghead_OrganizationMembership SET role='admin' WHERE id='unrelated'",
      );
      assert.equal(
        (
          await queryRows(
            other,
            "SELECT role FROM egghead_OrganizationMembership WHERE id='unrelated'",
          )
        )[0]?.["role"],
        "admin",
      );
    } finally {
      await f.db.rollback();
      await other.end();
    }
  }));
void test("expired monotonic read/write/readback budgets refuse before any statement", async () =>
  fixture(async (f) => {
    const columns = await inventory(f.db),
      discovery = await discover(f.db, columns, key),
      match = discovery.matches.get("target");
    assert.ok(match);
    await assert.rejects(
      targeted({
        marketingKey: undefined,
        db: f.db,
        columns,
        id: "target",
        match,
        discovery,
        lock: true,
        deadlineAt: -1,
      }),
      /TRANSACTION_READ_BUDGET_EXCEEDED/,
    );
    const change = { table: "egghead_User", key: { id: "target" }, before: {}, set: null };
    await assert.rejects(mutate(f.db, change, -1), /TRANSACTION_WRITE_BUDGET_EXCEEDED/);
    await assert.rejects(verifyChange(f.db, change, -1), /TRANSACTION_READBACK_BUDGET_EXCEEDED/);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("Account-email candidate, unmapped text hit, bounded pagination and import-shaped-date refusal", async () =>
  fixture(async (f) => {
    await f.db.execute("UPDATE egghead_User SET email='changed@example.invalid' WHERE id='target'");
    await f.db.query("ALTER TABLE egghead_Account ADD COLUMN email varchar(255)");
    await f.db.execute(
      "INSERT INTO egghead_Account (userId,type,provider,providerAccountId,email) VALUES ('target','oauth','fixture','fixture-account','erase@example.invalid')",
    );
    await f.db.execute(
      "INSERT INTO egghead_Comment (id,userId,text) VALUES ('text-copy','target','erase@example.invalid')",
    );
    const columns = await inventory(f.db),
      discovered = await discover(f.db, columns, key);
    assert.equal(discovered.matches.get("target")?.hmac, f.hmac);
    assert.ok(discovered.hits.some((h) => h.column === "text"));
    const match = discovered.matches.get("target");
    assert.ok(match);
    const data = await targeted({
      marketingKey: undefined,
      db: f.db,
      columns,
      id: "target",
      match,
      discovery: discovered,
      lock: false,
    });
    assert.equal(data["egghead_Account"]?.length, 1);
    const fact = f.evidence.facts[0];
    assert.ok(fact);
    const dates = temporalEvidence({
      data: {
        egghead_User: [
          { id: "a", createdAt: "2020-01-01 00:00:00" },
          { id: "b", createdAt: "2020-01-01 00:00:00" },
          { id: "c", createdAt: "2020-01-01 00:00:00" },
        ],
        egghead_ErasureSuppression: [{ hmac: f.hmac, createdAt: "2023-01-01 00:00:00" }],
      },
      matches: new Map(["a", "b", "c"].map((id) => [id, match])),
      rails: new Map([[f.hmac, fact.evidence]]),
    });
    assert.ok(dates.codes.includes("IMPORT_SHAPED_DATES_REQUIRE_REVIEW"));
  }));

for (const signal of ["emailVerified", "VerificationToken"])
  void test(`post-erasure ${signal} alone is a return, never delete`, async () =>
    fixture(async (f) => {
      await f.db.query("DELETE FROM egghead_Purchase");
      if (signal === "emailVerified")
        await f.db.query(
          "UPDATE egghead_User SET emailVerified='2024-01-01 00:00:00' WHERE id='target'",
        );
      else
        await f.db.query(
          "INSERT INTO egghead_VerificationToken(identifier,token,createdAt,expires) VALUES ('erase@example.invalid','synthetic','2024-01-01','2024-01-02')",
        );
      assert.equal(
        await runCli([...f.args, "--out", f.out], f.env, { http: f.http, emit: f.emit }),
        3,
      );
      const audit = await receiptData(f.out);
      assert.equal(audit.expectedDeleteCount, 0);
      assert.equal(audit.targets[0]?.group, "returned");
    }));
for (const phase of ["initial", "apply-initial", "preflight", "deleted-readback", "held-readback"])
  void test(`real clock and injected slow SQL isolate ${phase}, resume readback without writes`, async () =>
    fixture(async (f) => {
      await addCleanSubject(f);
      await refreshEvidence(f);
      if (phase === "held-readback") await addMarketingList(f);
      if (phase === "held-readback")
        await f.db.query("UPDATE egghead_User SET emailVerified='2024-01-01' WHERE id='target'");
      let injected = false;
      const slow: CliDependencies = {
        http: f.http,
        emit: f.emit,
        readBudgetMs: 1000,
        beforeRead: async (stage, id, db) => {
          if (
            !injected &&
            stage === (phase === "apply-initial" ? "initial" : phase) &&
            id === "target"
          ) {
            injected = true;
            await db.query("SELECT SLEEP(1.05)");
          }
        },
      };
      if (phase === "initial") {
        assert.equal(await runCli([...f.args, "--out", f.out], f.env, slow), 0);
        const audit = await receiptData(f.out);
        assert.equal(audit.expectedDeleteCount, 1);
        assert.ok(
          audit.targets
            .find((target) => target.subject === keyed("target", key).slice(0, 16))
            ?.blockers.includes("TRANSACTION_READ_BUDGET_EXCEEDED"),
        );
        return;
      }
      await f.dry();
      const apply = await f.applyArgs();
      assert.equal(await runCli(apply.argv, f.env, slow), 2);
      assert.ok(injected);
      const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
      assert.ok(journal.includes("readback_pending"));
      assert.equal(journal.includes("clean_readback"), false);
      const pending = path.join(f.dir, "apply.jsonl.readback-sealed");
      const bytes = await readFile(pending, "utf8");
      const original = await readFile(f.sourcePath, "utf8");
      const resumeOut = path.join(f.dir, "resumed.jsonl");
      assert.equal(
        await runCli(
          [
            "--readback-only",
            pending,
            "--readback-sha",
            sha(bytes),
            "--source-proof",
            f.sourcePath,
            "--source-sha",
            sha(original),
            "--out",
            resumeOut,
          ],
          f.env,
          { http: f.http, emit: f.emit },
        ),
        ["apply-initial", "preflight"].includes(phase) ? 2 : 0,
      );
      const resumed = await readFile(resumeOut, "utf8");
      assert.equal(
        resumed.includes("clean_readback"),
        !["apply-initial", "preflight"].includes(phase),
      );
      if (["apply-initial", "preflight"].includes(phase))
        assert.ok(resumed.includes('"remainingDeleteUsers":1'));
      assert.equal(
        (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='clean'"))[0]?.["n"],
        0,
      );
      if (phase !== "deleted-readback")
        assert.equal(
          (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.[
            "n"
          ],
          1,
        );
    }));
void test("native query timeout holds one user and replaces the expired connection", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await refreshEvidence(f);
    let once = false;
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, {
        http: f.http,
        emit: f.emit,
        beforeRead: async (phase, id, db) => {
          if (!once && phase === "initial" && id === "target") {
            once = true;
            await db.query({ sql: "SELECT SLEEP(0.2)", timeout: 10 });
          }
        },
      }),
      0,
    );
    const receipt = await receiptData(f.out);
    assert.equal(receipt.expectedDeleteCount, 1);
    assert.ok(
      receipt.targets
        .find((target) => target.subject === keyed("target", key).slice(0, 16))
        ?.blockers.includes("TRANSACTION_READ_BUDGET_EXCEEDED"),
    );
  }));
void test("late progress raw user-ID copy prevents clean final rediscovery", async () =>
  fixture(async (f) => {
    await f.dry();
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        commit: async (db) => {
          await db.query("COMMIT");
          await f.db.query(
            "INSERT INTO egghead_ResourceProgress(userId,resourceId,createdAt) VALUES ('target','late','2020-01-01')",
          );
        },
      }),
      /FINAL_SUPPRESSION_REDISCOVERY_FAILED/,
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.ok(journal.includes("remainingUserIdHits"));
    assert.equal(journal.includes("clean_readback"), false);
  }));
void test("BLOBs commit as hash/length and real FK children delete before alphabetic parents", async () =>
  fixture(async (f) => {
    await f.db.query(
      "ALTER TABLE egghead_ResourceProgress ADD proof BLOB,ADD lessonProgressId varchar(191),ADD CONSTRAINT fixture_progress_parent FOREIGN KEY(lessonProgressId) REFERENCES egghead_LessonProgress(id)",
    );
    await f.db.query(
      "INSERT INTO egghead_LessonProgress(id,userId,createdAt,updatedAt) VALUES ('parent','target','2020-01-01','2020-01-01')",
    );
    const proof = Buffer.from([0, 255, 42]);
    await f.db.execute(
      "INSERT INTO egghead_ResourceProgress(userId,resourceId,createdAt,lessonProgressId,proof) VALUES ('target','child','2020-01-01','parent',?)",
      [proof],
    );
    assert.deepEqual(
      (await queryRows(f.db, "SELECT proof FROM egghead_ResourceProgress"))[0]?.["proof"],
      { kind: "binary", sha256: createHash("sha256").update(proof).digest("hex"), length: 3 },
    );
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    await f.dry();
    const audit = z
      .object({
        unindexedLookups: z.array(
          z.object({
            table: z.string(),
            column: z.string(),
          }),
        ),
        foreignKeys: z.array(z.object({ child: z.string(), parent: z.string() })),
      })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.ok(
      audit.unindexedLookups.some(
        (column) => column.table === "egghead_OrganizationMembership" && column.column === "userId",
      ),
    );
    assert.ok(
      audit.foreignKeys.some(
        (edge) =>
          edge.child === "egghead_ResourceProgress" && edge.parent === "egghead_LessonProgress",
      ),
    );
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_ResourceProgress"))[0]?.["n"],
      0,
    );
  }));
void test("apply repeats email Search and durably records a newly found post-erasure charge", async () =>
  fixture(async (f) => {
    await f.dry();
    const apply = await f.applyArgs();
    let searches = 0;
    const fresh: typeof fetch = async (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      if (url.pathname === "/v1/customers/search") {
        searches++;
        return Response.json({
          data: searches > 1 ? [{ id: "cus_new", email: "erase@example.invalid" }] : [],
          has_more: false,
        });
      }
      if (url.pathname === "/v1/subscriptions" && url.searchParams.get("customer") === "cus_new")
        return Response.json({
          data: [{ id: "sub_old", status: "canceled", created: 100 }],
          has_more: false,
        });
      if (url.pathname === "/v1/charges" && url.searchParams.get("customer") === "cus_new")
        return Response.json({
          data: [
            {
              id: "ch_new",
              customer: "cus_new",
              created: Date.parse("2024-01-01") / 1000,
              paid: true,
              refunded: false,
              invoice: { subscription: "sub_old", billing_reason: "subscription_cycle" },
            },
          ],
          has_more: false,
        });
      return Response.json({ data: [], has_more: false });
    };
    // Held, and the support fault for the charge gives the exit code.
    assert.equal(await runCli(apply.argv, f.env, { http: fresh, emit: f.emit }), 4);
    assert.ok(
      (await readFile(path.join(f.dir, "apply.jsonl"), "utf8")).includes(
        '"event":"user_held","classification":"retry","code":"PER_USER_DELETE_DRIFT"',
      ),
    );
    assert.ok(searches >= 2);
    assert.ok(
      (await readFile(path.join(f.dir, "apply.jsonl.faults.jsonl"), "utf8")).includes(
        "charge_after_erasure",
      ),
    );
    assert.ok(
      (await readFile(path.join(f.dir, "apply.jsonl"), "utf8")).includes("charge_after_erasure"),
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("a malformed writer-pause reference refuses and a native deadlock error rolls back one user as retry", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await refreshEvidence(f);
    await f.dry();
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli([...apply.argv, "--grant-writer-paused", "off"], f.env, {
        http: f.http,
        emit: f.emit,
      }),
      /GRANT_WRITER_PAUSE_REFERENCE_INVALID/,
    );
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeMutations: async (candidate, db) => {
          if (candidate.id === "target") {
            await db.query("UPDATE egghead_User SET name='must rollback' WHERE id='target'");
            await db.query(
              "SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO=1213, MESSAGE_TEXT='synthetic deadlock victim'",
            );
          }
        },
      }),
      2,
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.ok(journal.includes("DEADLOCK_RETRY"));
    assert.ok(journal.includes('"classification":"retry"'));
    assert.equal(journal.includes("clean_readback"), false);
    assert.equal(
      (await queryRows(f.db, "SELECT name FROM egghead_User WHERE id='target'"))[0]?.["name"],
      "Synthetic",
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='clean'"))[0]?.["n"],
      0,
    );
  }));
void test("sentinel SHA gate requires origin/main ancestry and all guard content, rejects core-only", async () => {
  await assert.rejects(verifySentinelGuard(undefined), /SENTINEL_GUARD_SHA_REQUIRED/);
  const fixtureRepo = await createGuardFixture();
  assert.equal(await verifySentinelGuard(fixtureRepo.sha, fixtureRepo.dir), fixtureRepo.sha);
  const git = async (args: string[]) =>
    (await promisify(execFile)("git", args, { cwd: fixtureRepo.dir })).stdout.trim();
  await git(["switch", "-c", "not-main"]);
  await git([
    "-c",
    "user.name=shitratgit[bot]",
    "-c",
    "user.email=286405550+shitratgit[bot]@users.noreply.github.com",
    "commit",
    "--allow-empty",
    "-m",
    "not on main",
  ]);
  const other = await git(["rev-parse", "HEAD"]);
  await assert.rejects(verifySentinelGuard(other, fixtureRepo.dir), /SENTINEL_GUARD_NOT_ON_MAIN/);
  await git(["switch", "main"]);
  const file = SENTINEL_GUARD_FILES.consumers[0];
  assert.ok(file);
  await writeFile(path.join(fixtureRepo.dir, file), "export const coreOnly=true;");
  await git(["add", "--", file]);
  await git([
    "-c",
    "user.name=shitratgit[bot]",
    "-c",
    "user.email=286405550+shitratgit[bot]@users.noreply.github.com",
    "commit",
    "-m",
    "core only",
  ]);
  await assert.rejects(
    verifySentinelGuard(await git(["rev-parse", "HEAD"]), fixtureRepo.dir),
    /SENTINEL_GUARD_IMPORT_MISSING/,
  );
});

void test("round9 guard requires value imports and real calls, not comments, re-exports or type imports", () => {
  const from = "'@egghead/core/erasure-sentinel'";
  const core = "export function isErasureSentinelUser() { return false; }";
  for (const content of [
    `import type {isErasureSentinelUser} from ${from}; isErasureSentinelUser("x");`,
    `import {type isErasureSentinelUser} from ${from}; isErasureSentinelUser("x");`,
    `export {isErasureSentinelUser} from ${from};`,
    `// import {isErasureSentinelUser} from ${from};\n // isErasureSentinelUser("x");`,
    `import {isErasureSentinelUser} from ${from}; export const unused=true;`,
  ])
    assert.equal(guardValueCalled(content, "", core), false, content);
  assert.equal(
    guardValueCalled(
      `import {isErasureSentinelUser} from ${from}; isErasureSentinelUser("x");`,
      "",
      core,
    ),
    true,
  );
  assert.equal(
    guardValueCalled(
      "import {guardErased} from './erasure-sentinel'; guardErased('x');",
      "export function guardErased(id: string) { return false; }",
    ),
    true,
  );
});
void test("round9 late non-policy raw user ID and binary copies prevent clean rediscovery", async () =>
  sequence(["TEXT", "BLOB", "VARBINARY(255)"], async (type) =>
    fixture(async (f) => {
      await f.db.query(`CREATE TABLE egghead_LateCopy(id varchar(32) PRIMARY KEY,payload ${type})`);
      await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
      await f.dry();
      const apply = await f.applyArgs();
      await assert.rejects(
        runCli(apply.argv, f.env, {
          http: f.http,
          emit: f.emit,
          commit: async (db) => {
            await db.query("COMMIT");
            await f.db.execute("INSERT INTO egghead_LateCopy VALUES ('copy',?)", [
              type === "TEXT" ? "target" : Buffer.from("target"),
            ]);
          },
        }),
        /FINAL_SUPPRESSION_REDISCOVERY_FAILED/,
      );
      assert.ok(
        !(await readFile(path.join(f.dir, "apply.jsonl"), "utf8")).includes("clean_readback"),
      );
    }),
  ));
void test("round9 discovery scans BLOB and VARBINARY email and raw user IDs", async () =>
  sequence(["BLOB", "VARBINARY(255)"], async (type) =>
    sequence(["erase@example.invalid", "target"], async (value) =>
      fixture(async (f) => {
        await f.db.query(
          `CREATE TABLE egghead_BinaryCopy(id varchar(32) PRIMARY KEY,payload ${type})`,
        );
        await f.db.execute("INSERT INTO egghead_BinaryCopy VALUES ('copy',?)", [
          Buffer.from(value),
        ]);
        await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
        assert.equal(
          await runCli([...f.args, "--out", f.out], f.env, { http: f.http, emit: f.emit }),
          3,
        );
        assert.equal((await receiptData(f.out)).expectedDeleteCount, 0);
        const discovery = await discover(f.db, await inventory(f.db), key);
        assert.ok(
          discovery.hits.some(
            (hit) =>
              hit.table === "egghead_BinaryCopy" &&
              hit.kind === (value === "target" ? "user-reference" : "email"),
          ),
        );
      }),
    ),
  ));
void test("round9 dry refuses named CASCADE and SET NULL rules touching planned tables", async () =>
  sequence(
    ["ON DELETE CASCADE", "ON DELETE SET NULL", "ON UPDATE CASCADE", "ON UPDATE SET NULL"],
    async (action) =>
      fixture(async (f) => {
        await f.db.query(
          `CREATE TABLE egghead_CascadeCopy(id varchar(32) PRIMARY KEY,owner varchar(255),CONSTRAINT fixture_cascade FOREIGN KEY(owner) REFERENCES egghead_User(id) ${action})`,
        );
        await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
        await assert.rejects(
          runCli([...f.args, "--out", f.out], f.env, { http: f.http, emit: f.emit }),
          /UNREVIEWED_REFERENTIAL_ACTION:egghead_CascadeCopy:fixture_cascade/,
        );
        assert.equal(
          (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.[
            "n"
          ],
          1,
        );
      }),
  ));
void test("round9 dry detects NOT NULL, unique anonymization and sentinel insert conflicts", async () =>
  sequence(["not-null", "unique", "sentinel"], async (kind) =>
    fixture(async (f) => {
      if (kind === "not-null")
        await f.db.query("ALTER TABLE egghead_Purchase MODIFY userId varchar(191) NOT NULL");
      if (kind === "unique") {
        await f.db.query(
          "ALTER TABLE egghead_MerchantCustomer ADD UNIQUE KEY fixture_customer_user_unique(userId)",
        );
        await f.db.query(
          "INSERT INTO egghead_MerchantCustomer(id,userId,merchantAccountId,identifier,createdAt) VALUES ('one','target','account','cus_saved','2020-01-01'),('two','erased','account','cus_other','2020-01-01')",
        );
      }
      if (kind === "sentinel") {
        await f.db.query("ALTER TABLE egghead_User ADD mandatory varchar(32) NOT NULL");
        await f.db.query(
          "INSERT INTO egghead_MerchantCustomer(id,userId,merchantAccountId,identifier,createdAt) VALUES ('sentinel-needed','target','account','cus_saved','2020-01-01')",
        );
      }
      await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
      await assert.rejects(
        runCli([...f.args, "--out", f.out], f.env, { http: f.http, emit: f.emit }),
        kind === "unique" ? /PLAN_UNIQUE_CONFLICT/ : /PLAN_NOT_NULL_CONFLICT/,
      );
    }),
  ));
void test("round10 an explicitly bound json_object default passes but an implicit UUID refuses", async () =>
  fixture(async (f) => {
    await f.db.query(
      "INSERT INTO egghead_MerchantCustomer(id,userId,merchantAccountId,identifier,createdAt) VALUES ('bound-default','target','account','cus_saved','2020-01-01')",
    );
    await f.db.query("ALTER TABLE egghead_User ALTER COLUMN fields SET DEFAULT (json_object())");
    const metadata = await queryRows(
      f.db,
      "SELECT COLUMN_DEFAULT value,EXTRA extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='egghead_User' AND COLUMN_NAME='fields'",
    );
    assert.match(z.string().parse(metadata[0]?.["value"]), /json_object\(/i);
    assert.match(z.string().parse(metadata[0]?.["extra"]), /DEFAULT_GENERATED/);
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    await f.dry(); // The sentinel plan supplies fields='{}'; its default is never used.
    await f.db.query("ALTER TABLE egghead_User ADD implicitUuid varchar(255)");
    await f.db.query("ALTER TABLE egghead_User ALTER COLUMN implicitUuid SET DEFAULT (uuid())");
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    await assert.rejects(
      runCli([...f.args, "--out", `${f.out}.uuid`], f.env, { http: f.http, emit: f.emit }),
      /PLAN_DEFAULT_REQUIRES_REVIEW:egghead_User:implicitUuid/,
    );
  }));
void test("round10 dry allows only literal timestamp generated defaults and refuses all others", async () =>
  sequence(
    [
      { ddl: "datetime NOT NULL DEFAULT CURRENT_TIMESTAMP", allowed: true },
      { ddl: "datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)", allowed: true },
      { ddl: "varchar(255) DEFAULT (uuid())", allowed: false },
      { ddl: "int DEFAULT (1 + 1)", allowed: false },
    ],
    async ({ ddl, allowed }) =>
      fixture(async (f) => {
        await f.db.query(
          "INSERT INTO egghead_MerchantCustomer(id,userId,merchantAccountId,identifier,createdAt) VALUES ('sentinel-default','target','account','cus_saved','2020-01-01')",
        );
        if (ddl.includes("uuid()")) {
          // Define the default without evaluating UUID for pre-existing fixture rows
          // (MySQL refuses that nondeterministic ALTER under statement replication).
          await f.db.query("ALTER TABLE egghead_User ADD planningDefault varchar(255)");
          await f.db.query(
            "ALTER TABLE egghead_User ALTER COLUMN planningDefault SET DEFAULT (uuid())",
          );
        } else await f.db.query(`ALTER TABLE egghead_User ADD planningDefault ${ddl}`);
        await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
        const dry = () =>
          runCli([...f.args, "--out", f.out], f.env, { http: f.http, emit: f.emit });
        if (allowed) assert.equal(await dry(), 0);
        else
          await assert.rejects(dry(), /PLAN_DEFAULT_REQUIRES_REVIEW:egghead_User:planningDefault/);
        assert.equal(
          (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='erased'"))[0]?.[
            "n"
          ],
          0,
        );
      }),
  ));
void test("round9 native 1205 and SQL failure hold one user, then resume stays honest", async () =>
  sequence([1213, 1205, 1062], async (errno) =>
    fixture(async (f) => {
      await addCleanSubject(f);
      await refreshEvidence(f);
      await f.dry();
      const apply = await f.applyArgs();
      assert.equal(
        await runCli(apply.argv, f.env, {
          http: f.http,
          emit: f.emit,
          beforeMutations: async (candidate, db) => {
            if (candidate.id === "target") {
              await db.query("UPDATE egghead_User SET name='rollback required' WHERE id='target'");
              await db.query(
                `SIGNAL SQLSTATE '23000' SET MYSQL_ERRNO=${errno},MESSAGE_TEXT='synthetic SQL failure'`,
              );
            }
          },
        }),
        2,
      );
      const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
      assert.ok(
        journal.includes(
          errno === 1213 ? "DEADLOCK_RETRY" : errno === 1205 ? "LOCK_WAIT_RETRY" : "SQL_ERROR_HELD",
        ),
      );
      assert.equal(
        (await queryRows(f.db, "SELECT name FROM egghead_User WHERE id='target'"))[0]?.["name"],
        "Synthetic",
      );
      assert.equal(
        (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='clean'"))[0]?.["n"],
        0,
      );
      const bytes = await readFile(path.join(f.dir, "apply.jsonl.readback-sealed"), "utf8");
      const source = await readFile(f.sourcePath, "utf8");
      const out = path.join(f.dir, "retry-resume.jsonl");
      assert.equal(
        await runCli(
          [
            "--readback-only",
            path.join(f.dir, "apply.jsonl.readback-sealed"),
            "--readback-sha",
            sha(bytes),
            "--source-proof",
            f.sourcePath,
            "--source-sha",
            sha(source),
            "--out",
            out,
          ],
          f.env,
          { http: f.http, emit: f.emit },
        ),
        2,
      );
      const resumed = await readFile(out, "utf8");
      assert.ok(resumed.includes('"remainingDeleteUsers":1'));
      assert.ok(!resumed.includes("clean_readback") && !resumed.includes("destroyAfter"));
    }),
  ));
void test("round9 dry projects against a fresh writer window and seals a fixed limited batch", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await refreshEvidence(f);
    const refused = path.join(f.dir, "short.json");
    assert.equal(
      await runCli([...f.args, "--writer-window-ms", "1", "--out", refused], f.env, {
        http: f.http,
        emit: f.emit,
      }),
      2,
    );
    assert.ok((await readFile(refused, "utf8")).includes("window-refused"));
    await f.dry(["--max-delete-users", "1"]);
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 1);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id<>'erased'"))[0]?.["n"],
      1,
    );
  }));
void test("round9 slow apply journals a vanished sealed target and validates candidate commitment", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await refreshEvidence(f);
    await f.dry();
    await f.db.query("DELETE FROM egghead_User WHERE id='clean'");
    await refreshEvidence(f);
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        readBudgetMs: 1000,
        beforeRead: async (phase, id, db) => {
          if (phase === "initial" && id === "target") await db.query("SELECT SLEEP(1.05)");
        },
      }),
      2,
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.ok(journal.includes('"event":"vanished"'));
    assert.ok(journal.includes(keyed("clean", key).slice(0, 16)));
    assert.ok(journal.includes("pinnedCandidateSha256"));
  }));
void test("round9 a genuine InnoDB lock wait timeout holds only its user", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await refreshEvidence(f);
    await f.dry();
    const apply = await f.applyArgs();
    try {
      assert.equal(
        await runCli(apply.argv, f.env, {
          http: f.http,
          emit: f.emit,
          beforeTransaction: async (candidate, db) => {
            if (candidate.id === "target") {
              await db.query("SET SESSION innodb_lock_wait_timeout=1");
              await f.db.beginTransaction();
              await f.db.query("SELECT id FROM egghead_User WHERE id='target' FOR UPDATE");
            }
          },
        }),
        2,
      );
    } finally {
      await f.db.rollback();
    }
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.ok(journal.includes("LOCK_WAIT_RETRY"));
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='clean'"))[0]?.["n"],
      0,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id='target'"))[0]?.["n"],
      1,
    );
  }));
void test("round9 a fresh per-user Stripe timeout holds that user and final billing re-reads retry holds", async () =>
  fixture(async (f) => {
    await addCleanSubject(f);
    await refreshEvidence(f);
    await f.dry();
    const apply = await f.applyArgs();
    let fresh = false,
      thrown = false,
      afterTimeout = 0;
    const timeoutHttp: typeof fetch = async (request, init) => {
      const u = new URL(request instanceof Request ? request.url : request);
      if (
        fresh &&
        u.pathname === "/v1/customers/search" &&
        u.searchParams.get("query")?.includes("erase@example.invalid")
      ) {
        if (!thrown) {
          thrown = true;
          throw new DOMException("fixture timeout", "TimeoutError");
        }
        afterTimeout++;
      }
      return f.http(request, init);
    };
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: timeoutHttp,
        emit: f.emit,
        beforeRead: async (phase) => {
          if (phase === "preflight") fresh = true;
        },
      }),
      2,
    );
    assert.ok(thrown);
    assert.ok(afterTimeout >= 1, "final held billing re-read the timed-out target");
    assert.equal(
      (await queryRows(f.db, "SELECT COUNT(*) n FROM egghead_User WHERE id<>'erased'"))[0]?.["n"],
      1,
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.ok(journal.includes("STRIPE_READ_TIMEOUT") && !journal.includes("clean_readback"));
  }));
void test("round9 apply validates dry candidateSha256 against authenticated sealed targets", async () =>
  fixture(async (f) => {
    await f.dry();
    const receipt = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    receipt["candidateSha256"] = sha("wrong candidates");
    const bytes = JSON.stringify(receipt) + "\n";
    await writeFile(f.out, bytes);
    const original = z
      .object({
        targets: z.array(z.object({ id: z.string(), hmac: z.string(), group: z.string() })),
      })
      .parse(openPlan(await readFile(`${f.out}.sealed-plan`, "utf8"), key));
    await writeFile(
      `${f.out}.sealed-plan`,
      sealPlan({ receiptSha256: sha(bytes), targets: original.targets }, key),
    );
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, { http: f.http, emit: f.emit }),
      /PINNED_CANDIDATE_SHA_MISMATCH/,
    );
  }));

async function custodyRailsFixture(
  f: Awaited<ReturnType<typeof setup>>,
  options: {
    basis: "emitted-completion" | "run-start-lower-bound" | "readback-upper-bound";
    withAxiom?: boolean;
    producerClockFastMs?: number;
  },
) {
  const candidateBytes = JSON.stringify({ version: 2, hmacs: [f.hmac] }) + "\n";
  const axiomBytes = fixtureAuthority({
    candidateBytes,
    candidateCount: 1,
    records: options.withAxiom ? [{ hmac: f.hmac, erasedAt: "2026-02-05T00:00:00.000Z" }] : [],
  });
  const bound = new Date(
    Date.parse("2026-02-06T00:00:00.000Z") + (options.producerClockFastMs ?? 0),
  ).toISOString();
  const custody = fixtureCustodyBytes([
    fixtureCustodyRecord(
      f.hmac,
      options.basis === "run-start-lower-bound"
        ? {
            completionBasis: options.basis,
            erasedAt: new Date(Date.parse(bound) - 60_000).toISOString(),
            completedAt:
              options.producerClockFastMs === undefined ? "2026-02-06T01:00:00.000Z" : bound,
            timeEvidence: [
              { source: "issued-command", recordedAt: bound, receiptSha256: "1".repeat(64) },
            ],
          }
        : options.basis === "readback-upper-bound"
          ? { completionBasis: options.basis, completedAt: null }
          : {},
    ),
  ]);
  const authority = mergeCustodyAuthority({
    axiom: axiomAuthoritySchema.parse(JSON.parse(axiomBytes)),
    candidateBytes,
    custodyBytes: custody,
    custodySha256: sha(custody),
  });
  const recipient = generateKeyPairSync("rsa", {
    modulusLength: 3072,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const candidatePath = path.join(f.dir, "custody-candidates.json");
  const authorityPath = path.join(f.dir, "custody-authority.json");
  const modelsPath = path.join(f.dir, "custody-models.json");
  const outputPath = path.join(f.dir, "custody-rails.sealed");
  await writeFile(candidatePath, candidateBytes);
  await writeFile(authorityPath, authority.authorityBytes);
  await writeFile(
    modelsPath,
    JSON.stringify({
      User: [
        {
          id: 42,
          email: "erase@example.invalid",
          created_at: "2020-01-01T00:00:00.000Z",
          current_sign_in_at: null,
          last_sign_in_at: null,
        },
      ],
      "Mailkick::OptOut": [],
      Contact: [],
      Subscription: [],
      Account: [],
      AccountSubscription: [],
      SellablePurchase: [],
      Gift: [],
      LessonView: [],
      SeriesProgress: [],
      SessionActivation: [],
      "Doorkeeper::AccessToken": [],
      "Doorkeeper::AccessGrant": [],
    }),
  );
  const result = await promisify(execFile)(
    "ruby",
    [fileURLToPath(new URL("fixtures/erasure-cb/rails-runner.rb", import.meta.url))],
    {
      env: {
        ...process.env,
        ERASURE_SUPPRESSION_HMAC_KEY: key,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
        ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
        ERASURE_CANDIDATE_FILE: candidatePath,
        ERASURE_DATE_AUTHORITY_FILE: authorityPath,
        ERASURE_DATE_AUTHORITY_SHA256: sha(authority.authorityBytes),
        ERASURE_RAILS_EVIDENCE_OUT: outputPath,
        ERASURE_FIXTURE_MODELS: modelsPath,
        ERASURE_FIXTURE_RAISE: "0",
      },
    },
  );
  assert.equal(result.stderr, "");
  const bytes = await readFile(outputPath, "utf8");
  assert.equal(
    decryptTransport(transportLineFromCapture(result.stdout), recipient.privateKey).toString(),
    bytes,
  );
  const evidence = railsEvidenceSchema.parse(openPlan(bytes, key, "rails-evidence"));
  assert.equal(evidence.erasureAuthoritySha256, sha(authority.authorityBytes));
  assert.equal(evidence.candidateSha256, sha(candidateBytes));
  const parsed = parseCompletedAuthority(authority.authorityBytes);
  assert.ok(parsed.version === 3);
  assert.equal(evidence.facts[0]?.evidence.erasureAt, parsed.records[0]?.erasedAt ?? null);
  await f.db.execute(
    "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyRailsUserId', '42') WHERE id = 'target'",
  );
  await writeFile(f.railsPath, bytes);
  f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
  return parsed;
}
void test("custody-only v3 traverses the real Ruby exporter, native MySQL read and unchanged CB dry-run delete classification", async () =>
  fixture(async (f) => {
    const authority = await custodyRailsFixture(f, { basis: "emitted-completion" });
    assert.equal(authority.receipt.authoritySources.custodyEraseReceipt, 1);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    assert.equal((await receiptData(f.out)).expectedDeleteCount, 1);
    assert.equal(
      (await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'")).length,
      1,
      "dry run never deletes",
    );
  }));
void test("activity between a custody lower bound and actual completion holds the returner in the native CB dry run", async () =>
  fixture(async (f) => {
    await custodyRailsFixture(f, { basis: "run-start-lower-bound" });
    await f.db.query("ALTER TABLE egghead_Account ADD createdAt timestamp NULL");
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId,createdAt) VALUES ('target','oauth','fixture','custody-returner','2026-02-06 00:30:00')",
    );
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    const receipt = await receiptData(f.out);
    assert.equal(receipt.expectedDeleteCount, 0);
    assert.equal(receipt.groups["returned"], 1);
    assert.equal(
      (await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'")).length,
      1,
    );
  }));
void test("a producer clock 59 seconds fast cannot hide a return 30 seconds after true erasure", async () =>
  fixture(async (f) => {
    const authority = await custodyRailsFixture(f, {
      basis: "run-start-lower-bound",
      producerClockFastMs: 59_000,
    });
    assert.equal(authority.records[0]?.erasedAt, "2026-02-05T23:59:59.000Z");
    await f.db.query("ALTER TABLE egghead_Account ADD createdAt timestamp NULL");
    await f.db.execute(
      "INSERT INTO egghead_Account(userId,type,provider,providerAccountId,createdAt) VALUES ('target','oauth','fixture','fast-clock-returner','2026-02-06 00:00:30')",
    );
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    const receipt = await receiptData(f.out);
    assert.equal(receipt.expectedDeleteCount, 0);
    assert.equal(receipt.groups["returned"], 1);
    assert.equal(
      (await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'")).length,
      1,
    );
  }));
void test("custody/Axiom conflicts and upper bounds retain the unknown-time hold through Ruby and native CB dry run", async () => {
  await sequence(["conflict", "upper-bound"] as const, async (kind) =>
    fixture(async (f) => {
      const authority = await custodyRailsFixture(
        f,
        kind === "conflict"
          ? { basis: "emitted-completion", withAxiom: true }
          : { basis: "readback-upper-bound", withAxiom: true },
      );
      assert.equal(
        authority.sources.axiom.records.length,
        1,
        "otherwise valid Axiom authority is present",
      );
      assert.equal(
        authority.receipt.held[
          kind === "conflict" ? "AUTHORITY_SOURCE_CONFLICT" : "CUSTODY_ERASURE_TIME_UNPROVEN"
        ],
        1,
      );
      assert.equal(
        await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
        3,
      );
      const receipt = await receiptData(f.out);
      assert.equal(receipt.expectedDeleteCount, 0);
      assert.equal(receipt.groups["erasure-time-unknown"], 1);
      assert.equal(
        (await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'")).length,
        1,
      );
    }),
  );
});

/** Turns the fixture's target into a CourseBuilder-native subject: a native
 * suppression row, Rails evidence that never knew it, and a pinned request. */
async function nativeTarget(f: Awaited<ReturnType<typeof setup>>) {
  await f.db.execute("UPDATE egghead_ErasureSuppression SET source = ? WHERE hmac = ?", [
    "cb_native_request",
    f.hmac,
  ]);
  const bytes = sealEvidence(
    {
      ...f.evidence,
      facts: [
        {
          hmac: f.hmac,
          evidence: {
            erasureAt: null,
            userCreatedAt: null,
            lastSignInAt: null,
            customerIds: [],
            subscriptions: [],
            purchases: [],
            coverage: "partial" as const,
            railsUserCount: 0,
            preAxiomReadComplete: true,
          },
        },
      ],
    },
    key,
  );
  await writeFile(f.railsPath, bytes);
  f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
  const request = {
    hmac: f.hmac,
    requestedAt: "2023-01-02T09:30:00.000Z",
    reviewer: "fixture-reviewer",
    supportReference: "case-fixture",
    provenBy: "own-address" as const,
  };
  const reviewed = { version: 2 as const, approval: "fixture-review", requests: [request] };
  const file = path.join(f.dir, "native-requests.json");
  const requestBytes = canonicalNativeRequests(reviewed);
  await writeFile(file, requestBytes);
  f.args.push("--native-requests", file, "--native-requests-sha", nativeRequestSha(requestBytes));
  return { file, request, reviewed, bytes: requestBytes };
}

void test("CLI native request: a CourseBuilder-native subject is planned, sealed and erased under its pinned request", async () =>
  fixture(async (f) => {
    const native = await nativeTarget(f);
    // Also the whole pass before the email change table exists.
    const tables = await inventory(f.db);
    assert.ok(!tables.some((column) => column.table === "egghead_MemberEmailChange"));
    assert.ok(!tables.some((column) => column.table === "egghead_MarketingOptOut"));
    await f.dry();
    const receipt = z
      .object({
        nativeRequestSha256: z.string(),
        nativeRequests: z.number(),
        expectedDeleteCount: z.number(),
        authoritySources: z.record(z.string(), z.number()),
      })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.deepEqual(receipt, {
      nativeRequestSha256: nativeRequestSha(native.bytes),
      nativeRequests: 1,
      expectedDeleteCount: 1,
      authoritySources: { "cb-native-request": 1 },
    });
    const sealed = z
      .object({ nativeRequestSha256: z.string() })
      .parse(openPlan(await readFile(f.out + ".sealed-plan", "utf8"), key));
    assert.equal(sealed.nativeRequestSha256, nativeRequestSha(native.bytes));
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User"), []);
    const money = await queryRows(f.db, "SELECT userId, totalAmount FROM egghead_Purchase");
    assert.equal(money.length, 1);
    assert.equal(money[0]?.["userId"], null);
    assert.equal(Number(money[0]?.["totalAmount"]), 42);
    assert.deepEqual(
      await queryRows(
        f.db,
        "SELECT source, liftedAt FROM egghead_ErasureSuppression WHERE hmac = ?",
        [f.hmac],
      ),
      [{ source: "cb_native_request", liftedAt: null }],
    );
  }));

void test("CLI native request: an address a member has left stops the run by name; filed by account, it erases only them", async () =>
  fixture(async (f) => {
    await applyMigration(f, "0004-member-email-change.sql");
    const native = await nativeTarget(f);
    const former = await suppressionHmac("former@example.invalid", key);
    await f.db.execute(
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state) VALUES (?,'target',?,?,'done')",
      [randomUUID(), former, f.hmac],
    );
    type Named = { hmac?: string; userId?: string; askedHmac?: string; requestedAt?: string };
    const file = async (request: Named) => {
      const bytes = canonicalNativeRequests({
        ...native.reviewed,
        requests: [{ ...native.request, ...request }],
      });
      await writeFile(native.file, bytes);
      f.args[f.args.indexOf("--native-requests-sha") + 1] = nativeRequestSha(bytes);
    };
    const refuses = async (request: Named, code: string) => {
      await file(request);
      await assert.rejects(
        runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
        { code },
      );
    };
    await refuses({ hmac: former }, "NATIVE_REQUEST_FORMER_ADDRESS");
    // The target has the address now, but another member left it after the request.
    await f.db.execute(
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state) VALUES (?,'other',?,?,'done')",
      [randomUUID(), f.hmac, sha("elsewhere")],
    );
    await refuses({}, "NATIVE_REQUEST_FORMER_ADDRESS");
    await refuses({ userId: "other", askedHmac: f.hmac }, "NATIVE_REQUEST_ACCOUNT_MISMATCH");
    // Nor does naming the new owner turn that old request into theirs.
    await refuses({ userId: "target", askedHmac: f.hmac }, "NATIVE_REQUEST_FORMER_ADDRESS");
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User"), [{ id: "target" }]);
    // The other member left long before the request, but the target was moved
    // onto the address after it, so the target can't be who asked.
    await f.db.execute(
      "UPDATE egghead_MemberEmailChange SET createdAt = '2022-01-01' WHERE userId = 'other'",
    );
    await refuses({}, "NATIVE_REQUEST_FORMER_ADDRESS");
    // Nor when nobody ever left it.
    await f.db.execute("UPDATE egghead_MemberEmailChange SET oldHmac = ? WHERE userId = 'other'", [
      sha("unrelated"),
    ]);
    await refuses({}, "NATIVE_REQUEST_FORMER_ADDRESS");
    await f.db.execute("UPDATE egghead_MemberEmailChange SET oldHmac = ? WHERE userId = 'other'", [
      f.hmac,
    ]);
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User"), [{ id: "target" }]);
    // Naming the target doesn't make it theirs: they never had the address asked
    // about until later. An account alone, or an address alone, isn't a request.
    const others = { userId: "target", askedHmac: f.hmac };
    await refuses(others, "NATIVE_REQUEST_ACCOUNT_UNPROVEN");
    // The preflight says so too, before anything suppresses the address.
    const suppressedAs = (to: string, from: string) =>
      f.db.execute("UPDATE egghead_ErasureSuppression SET hmac = ? WHERE hmac = ?", [to, from]);
    await suppressedAs(sha("not yet"), f.hmac);
    const preflight = path.join(f.dir, "preflight.json");
    const refusesFirst = async (request: Named, code: string) => {
      await file(request);
      await assert.rejects(
        runCli([...f.args, "--native-preflight", "--out", preflight], f.env, {
          http: emptyHttp,
          emit: f.emit,
        }),
        { code },
      );
      await assert.rejects(readFile(preflight), { code: "ENOENT" });
    };
    await refusesFirst(others, "NATIVE_REQUEST_ACCOUNT_UNPROVEN");
    await refusesFirst({ ...others, requestedAt: "2023-01-02" }, "NATIVE_REQUEST_TIME_REQUIRED");
    await suppressedAs(f.hmac, sha("not yet"));
    await refuses({ userId: "target" }, "NATIVE_REQUEST_FILE_INVALID");
    await refuses({ askedHmac: former }, "NATIVE_REQUEST_FILE_INVALID");
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User"), [{ id: "target" }]);
    // The target's own request, first filed under the address they left. It is
    // filed again under their address now, with their id and the address they
    // asked about. The other member's record stays.
    await file({ hmac: f.hmac, userId: "target", askedHmac: former });
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User"), []);
    assert.deepEqual(await queryRows(f.db, "SELECT userId FROM egghead_MemberEmailChange"), [
      { userId: "other" },
    ]);
  }));

// The member asked while an operator's change waited on Stripe. The change can't
// go on once their address is suppressed, so only the pass can finish.
for (const state of ["stripe_pending", "undo_pending"])
  void test(`CLI native request: a member whose email change stopped at ${state} is still erased, and their billing still holds`, async () =>
    fixture(async (f) => {
      await applyMigration(f, "0004-member-email-change.sql");
      await nativeTarget(f);
      // The address the account isn't on. Their Stripe customer still has it.
      const stale = "stale@example.invalid";
      const staleHmac = await suppressionHmac(stale, key);
      const plant = (from: string, to: string, recorded: string, day: number) =>
        f.db.execute(
          "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (?,'target',?,?,?,?)",
          [randomUUID(), from, to, recorded, `2022-01-0${day}`],
        );
      if (state === "stripe_pending") await plant(staleHmac, f.hmac, state, 2);
      else {
        await plant(f.hmac, staleHmac, state, 2);
        await plant(staleHmac, f.hmac, "moved_back", 3);
      }
      // An earlier change that finished. It leaves nothing behind in Stripe.
      const start = state === "stripe_pending" ? staleHmac : f.hmac;
      await plant(await suppressionHmac("first@example.invalid", key), start, "done", 1);
      await f.db.execute(
        "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,createdAt) VALUES ('mc','target','account','cus_saved','2020-01-01 00:00:00')",
      );
      const billing = (status: string) => {
        const read: string[] = [];
        const http: typeof fetch = async (raw) => {
          const url = new URL(raw instanceof Request ? raw.url : raw);
          read.push(url.pathname);
          const customer = { id: "cus_saved", email: stale };
          const subscription = { id: "sub_saved", created: 100, status };
          const data = url.search.includes(encodeURIComponent(stale))
            ? [customer]
            : url.pathname === "/v1/subscriptions" &&
                url.searchParams.get("customer") === customer.id
              ? [subscription]
              : [];
          return Response.json({ data, has_more: false });
        };
        return { http, read };
      };
      // By the saved customer, not by its address: a live plan is still seen.
      await runCli([...f.args, "--out", `${f.out}.live`], f.env, {
        http: billing("active").http,
        emit: f.emit,
      });
      const held = await receiptData(`${f.out}.live`);
      assert.equal(held.expectedDeleteCount, 0);
      assert.equal(held.groups["paid"], 1);

      const { http, read } = billing("canceled");
      assert.equal(await runCli([...f.args, "--out", f.out], f.env, { http, emit: f.emit }), 0);
      assert.ok(read.includes("/v1/subscriptions"));
      // The row goes, so the receipt says whose other address is left in Stripe.
      const receipt = await receiptData(f.out);
      assert.equal(receipt.unfinishedEmailChanges, 1);
      assert.deepEqual(
        receipt.targets.map((target) => target.unfinishedEmailChanges),
        [1],
      );
      const apply = await f.applyArgs();
      assert.equal(await runCli(apply.argv, f.env, { http, emit: f.emit }), 0);
      assert.deepEqual(
        await queryRows(f.db, "SELECT id FROM egghead_User WHERE id = 'target'"),
        [],
      );
      assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_MemberEmailChange"), []);
      assert.deepEqual(
        await queryRows(f.db, "SELECT identifier, userId FROM egghead_MerchantCustomer"),
        [{ identifier: "cus_saved", userId: ERASURE_SENTINEL_USER_ID }],
      );
    }));

for (const userId of [undefined, "target"])
  void test(`CLI native request ${userId ? "filed by account" : "by address"}: stopped after the account is gone, a restart refuses and the readback finishes`, async () =>
    fixture(async (f) => {
      await applyMigration(f, "0004-member-email-change.sql");
      const native = await nativeTarget(f);
      // Another member's record of the same address outlives the erasure.
      await f.db.execute(
        "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (?,'other',?,?,'done','2022-01-01')",
        [randomUUID(), f.hmac, sha("elsewhere")],
      );
      // Filed by account, it needs the target's own move off the address asked about.
      const askedHmac = userId && sha("asked about");
      if (askedHmac)
        await f.db.execute(
          "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state) VALUES (?,?,?,?,'done')",
          [randomUUID(), userId, askedHmac, f.hmac],
        );
      const bytes = canonicalNativeRequests({
        ...native.reviewed,
        requests: [{ ...native.request, userId, askedHmac }],
      });
      await writeFile(native.file, bytes);
      f.args[f.args.indexOf("--native-requests-sha") + 1] = nativeRequestSha(bytes);
      await f.dry();
      const apply = await f.applyArgs();
      let stopped = false;
      const slow: CliDependencies = {
        http: emptyHttp,
        emit: f.emit,
        readBudgetMs: 1000,
        beforeRead: async (stage, _id, db) => {
          if (stopped || stage !== "deleted-readback") return;
          stopped = true;
          await db.query("SELECT SLEEP(1.05)");
        },
      };
      assert.equal(await runCli(apply.argv, f.env, slow), 2);
      assert.ok(stopped);
      assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User"), []);

      const again = [...apply.argv];
      again[again.indexOf("--out") + 1] = path.join(f.dir, "again.jsonl");
      await sequence(
        [again, [...f.args, "--out", path.join(f.dir, "again.json")]],
        async (argv) => {
          await assert.rejects(runCli(argv, f.env, { http: emptyHttp, emit: f.emit }), {
            code: "RAILS_CANDIDATE_SET_MISMATCH",
          });
        },
      );

      const pending = path.join(f.dir, "apply.jsonl.readback-sealed");
      const readback = path.join(f.dir, "readback.jsonl");
      assert.equal(
        await runCli(
          [
            "--readback-only",
            pending,
            "--readback-sha",
            sha(await readFile(pending, "utf8")),
            "--source-proof",
            f.sourcePath,
            "--source-sha",
            sha(await readFile(f.sourcePath, "utf8")),
            "--out",
            readback,
          ],
          f.env,
          { http: emptyHttp, emit: f.emit },
        ),
        0,
      );
      assert.ok((await readFile(readback, "utf8")).includes("clean_readback"));
      assert.deepEqual(await queryRows(f.db, "SELECT userId FROM egghead_MemberEmailChange"), [
        { userId: "other" },
      ]);
    }));

void test("CLI native request: a changed, reformatted, unpinned or removed request file refuses apply", async () =>
  fixture(async (f) => {
    const { file, request, reviewed, bytes } = await nativeTarget(f);
    await f.dry();
    const apply = await f.applyArgs();
    await sequence(
      [
        { ...reviewed, requests: [{ ...request, reviewer: "different-reviewer" }] },
        { ...reviewed, requests: [{ ...request, requestedAt: "2023-01-03" }] },
      ],
      async (changed) => {
        const next = canonicalNativeRequests(changed);
        await writeFile(file, next);
        const argv = [...apply.argv];
        argv[argv.indexOf("--native-requests-sha") + 1] = nativeRequestSha(next);
        await assert.rejects(runCli(argv, f.env, { http: emptyHttp, emit: f.emit }), {
          code: "NATIVE_REQUEST_CHANGED",
        });
      },
    );
    // Same content, different bytes: canonical form refuses before any comparison.
    const pretty = JSON.stringify(reviewed, null, 2);
    await writeFile(file, pretty);
    const prettyArgv = [...apply.argv];
    prettyArgv[prettyArgv.indexOf("--native-requests-sha") + 1] = nativeRequestSha(pretty);
    await assert.rejects(runCli(prettyArgv, f.env, { http: emptyHttp, emit: f.emit }), {
      code: "NATIVE_REQUEST_FILE_NONCANONICAL",
    });
    await writeFile(file, bytes);
    const wrongPin = [...apply.argv];
    wrongPin[wrongPin.indexOf("--native-requests-sha") + 1] = "0".repeat(64);
    await assert.rejects(runCli(wrongPin, f.env, { http: emptyHttp, emit: f.emit }), {
      code: "NATIVE_REQUEST_PIN_REQUIRED",
    });
    const flag = apply.argv.indexOf("--native-requests");
    const shaFlag = apply.argv.indexOf("--native-requests-sha");
    const removed = new Set([flag, flag + 1, shaFlag, shaFlag + 1]);
    await assert.rejects(
      runCli(
        apply.argv.filter((_value, index) => !removed.has(index)),
        f.env,
        { http: emptyHttp, emit: f.emit },
      ),
      { code: "NATIVE_REQUEST_CHANGED" },
    );
    // Nothing was erased by any refused apply.
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User"), [{ id: "target" }]);
  }));

/**
 * Rails evidence for the fixture's address through the production builder:
 * the real authority collector and the real Ruby exporter, with only
 * ActiveRecord model reads stubbed (Sol r1). Rails has no user for the address;
 * `events` are the Axiom deletion events the collector sees.
 */
async function productionEvidence(
  f: Awaited<ReturnType<typeof setup>>,
  events: Record<string, unknown>[],
  users: Record<string, unknown>[] = [],
) {
  const candidateBytes = JSON.stringify({ version: 2, hmacs: [f.hmac] }) + "\n";
  const authority = await collectAuthority({
    candidateBytes,
    candidateSha: sha(candidateBytes),
    endTime: "2026-03-01T00:00:00.000Z",
    key,
    token: "synthetic-token",
    http: (_url, options) => {
      const { apl } = z
        .object({ apl: z.string() })
        .parse(JSON.parse(typeof options?.body === "string" ? options.body : "null"));
      const counted = apl.includes("summarize row_count");
      const fields = counted ? ["row_count"] : ["_time", "event_time", "email", "event", "user_id"];
      const data: Record<string, unknown>[] = counted ? [{ row_count: events.length }] : events;
      return Promise.resolve(
        Response.json({
          format: "tabular",
          status: { isPartial: false },
          tables: [
            {
              fields: fields.map((name) => ({ name })),
              columns: fields.map((name) => data.map((row) => row[name])),
            },
          ],
        }),
      );
    },
  });
  const recipient = generateKeyPairSync("rsa", {
    modulusLength: 3072,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const candidatePath = path.join(f.dir, "native-candidates.json");
  const authorityPath = path.join(f.dir, "native-authority.json");
  const modelsPath = path.join(f.dir, "native-rails-models.json");
  const exportedPath = path.join(f.dir, `native-export-${randomUUID()}.sealed`);
  await writeFile(candidatePath, candidateBytes);
  await writeFile(authorityPath, authority.authorityBytes);
  await writeFile(
    modelsPath,
    JSON.stringify({
      User: users,
      "Mailkick::OptOut": [],
      Contact: [],
      Subscription: [],
      Account: [],
      AccountSubscription: [],
      SellablePurchase: [],
      Gift: [],
      LessonView: [],
      SeriesProgress: [],
      SessionActivation: [],
      "Doorkeeper::AccessToken": [],
      "Doorkeeper::AccessGrant": [],
    }),
  );
  const result = await promisify(execFile)(
    "ruby",
    [fileURLToPath(new URL("fixtures/erasure-cb/rails-runner.rb", import.meta.url))],
    {
      env: {
        ...process.env,
        ERASURE_SUPPRESSION_HMAC_KEY: key,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
        ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
        ERASURE_CANDIDATE_FILE: candidatePath,
        ERASURE_DATE_AUTHORITY_FILE: authorityPath,
        ERASURE_DATE_AUTHORITY_SHA256: sha(authority.authorityBytes),
        ERASURE_RAILS_EVIDENCE_OUT: exportedPath,
        ERASURE_FIXTURE_MODELS: modelsPath,
        ERASURE_FIXTURE_RAISE: "0",
      },
    },
  );
  assert.equal(result.stderr, "");
  const bytes = await readFile(exportedPath, "utf8");
  await writeFile(f.railsPath, bytes);
  f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
  return railsEvidenceSchema.parse(openPlan(bytes, key, "rails-evidence"));
}

/** The fixture's address as a pinned native request, with no suppression row yet. */
async function nativeRequestOnly(f: Awaited<ReturnType<typeof setup>>) {
  await f.db.execute("DELETE FROM egghead_ErasureSuppression WHERE hmac = ?", [f.hmac]);
  const reviewed = {
    version: 2 as const,
    approval: "fixture-review",
    requests: [
      {
        hmac: f.hmac,
        requestedAt: "2023-01-02T00:00:00.000Z",
        reviewer: "fixture-reviewer",
        supportReference: "case-fixture",
        provenBy: "own-address" as const,
      },
    ],
  };
  const bytes = canonicalNativeRequests(reviewed);
  const file = path.join(f.dir, "native-requests.json");
  await writeFile(file, bytes);
  f.args.push("--native-requests", file, "--native-requests-sha", nativeRequestSha(bytes));
  return { file, requests: reviewed.requests, requestSha: nativeRequestSha(bytes) };
}

/** Runs the real `pnpm erasure:native-request` entry point, without a database URL. */
async function nativeWriter(
  native: Awaited<ReturnType<typeof nativeRequestOnly>>,
  extra: string[],
  overrides: Record<string, string> = {},
) {
  const { DATABASE_URL: _unused, EGGHEAD_DB_READ_ONLY: _mode, ...env } = process.env;
  const argv = [
    "--import",
    "tsx",
    fileURLToPath(new URL("erasure-cb-native-request.ts", import.meta.url)),
    "--requests",
    native.file,
    "--requests-sha",
    native.requestSha,
    ...extra,
  ];
  return promisify(execFile)(process.execPath, argv, {
    env: { ...env, EGGHEAD_ERASURE_NATIVE_REQUEST_APPROVED: "true", ...overrides },
  }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: unknown) => {
      const failed = z
        .object({ code: z.number(), stdout: z.string(), stderr: z.string() })
        .parse(error);
      return failed;
    },
  );
}
const preflightArgs = async (receiptPath: string) => [
  "--preflight",
  receiptPath,
  "--preflight-sha",
  nativeRequestSha(await readFile(receiptPath)),
];

const preflightCheck = async (
  receiptPath: string,
  native: Awaited<ReturnType<typeof nativeRequestOnly>>,
) => {
  const receiptBytes = await readFile(receiptPath);
  return checkNativePreflight({
    receiptBytes,
    receiptSha: nativeRequestSha(receiptBytes),
    requests: native.requests,
    requestSha: native.requestSha,
    now: Date.now(),
  });
};

void test("CLI native preflight, production evidence: a native subject passes, the writer adds its row, then the pass erases it", async () =>
  fixture(async (f) => {
    const native = await nativeRequestOnly(f);
    const evidence = await productionEvidence(f, []);
    const fact = evidence.facts[0]?.evidence;
    assert.equal(fact?.erasureAt, null);
    assert.equal(fact?.authoritySource, undefined);
    // Zero Rails users: the exporter says partial, and counts none.
    assert.equal(fact?.coverage, "partial");
    assert.equal(fact?.railsUserCount, 0);
    // The preflight is a read-only dry run: provisional tombstone, no row written.
    const preflightOut = path.join(f.dir, "preflight.json");
    assert.equal(
      await runCli([...f.args, "--native-preflight", "--out", preflightOut], f.env, {
        http: emptyHttp,
        emit: f.emit,
      }),
      0,
    );
    const receipt = z
      .object({
        nativePreflight: z.literal(true),
        readyForApply: z.literal(false),
        expectedDeleteCount: z.literal(1),
        authoritySources: z.record(z.string(), z.number()),
      })
      .parse(JSON.parse(await readFile(preflightOut, "utf8")));
    assert.deepEqual(receipt.authoritySources, { "cb-native-request": 1 });
    assert.deepEqual(
      await queryRows(f.db, "SELECT hmac FROM egghead_ErasureSuppression WHERE hmac = ?", [f.hmac]),
      [],
    );
    assert.deepEqual(await preflightCheck(preflightOut, native), []);
    // The writer command accepts it (its dry run writes nothing)...
    const writerDry = await nativeWriter(native, await preflightArgs(preflightOut));
    assert.equal(writerDry.code, 0, writerDry.stderr);
    assert.match(writerDry.stdout, /"writes":0/);
    // ...and refuses apply without one, before any database work.
    const unpinned = await nativeWriter(native, ["--apply", "--confirm-database", "x"]);
    assert.equal(unpinned.code, 1);
    assert.match(unpinned.stderr, /"code":"NATIVE_PREFLIGHT_PIN_REQUIRED"/);
    // Macroscope M2: a preflight read elsewhere never authorizes this write.
    // Both refuse before any connection (neither database exists).
    const elsewhere = new URL(f.raw);
    elsewhere.pathname = "/other_erasure_test";
    const writerEnv = {
      DATABASE_URL: elsewhere.toString(),
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
    };
    const moved = await nativeWriter(
      native,
      [
        "--apply",
        "--confirm-database",
        "other_erasure_test",
        "--confirm-branch",
        "main",
        ...(await preflightArgs(preflightOut)),
      ],
      writerEnv,
    );
    assert.equal(moved.code, 1);
    assert.match(moved.stderr, /"code":"NATIVE_PREFLIGHT_SOURCE_MISMATCH"/);
    const misnamed = await nativeWriter(
      native,
      [
        "--apply",
        "--confirm-database",
        "prod_erasure_test",
        "--confirm-branch",
        "main",
        ...(await preflightArgs(preflightOut)),
      ],
      writerEnv,
    );
    assert.equal(misnamed.code, 1);
    assert.match(misnamed.stderr, /"code":"NATIVE_REQUEST_WRONG_DATABASE"/);
    // PR 177 fix r1: the target branch is confirmed independently of the receipt.
    const unbranched = await nativeWriter(
      native,
      [
        "--apply",
        "--confirm-database",
        "other_erasure_test",
        ...(await preflightArgs(preflightOut)),
      ],
      writerEnv,
    );
    assert.equal(unbranched.code, 1);
    assert.match(unbranched.stderr, /"code":"NATIVE_REQUEST_BRANCH_REQUIRED"/);
    const otherBranch = await nativeWriter(
      native,
      [
        "--apply",
        "--confirm-database",
        "other_erasure_test",
        "--confirm-branch",
        "dev",
        ...(await preflightArgs(preflightOut)),
      ],
      writerEnv,
    );
    assert.equal(otherBranch.code, 1);
    assert.match(otherBranch.stderr, /"code":"NATIVE_REQUEST_WRONG_BRANCH"/);
    // Macroscope M3: any read-only mode refuses apply first, even with a clean preflight.
    await sequence(["session", "guard", " GUARD ", "yes-please"], async (mode) => {
      const readOnly = await nativeWriter(
        native,
        [
          "--apply",
          "--confirm-database",
          "other_erasure_test",
          "--confirm-branch",
          "main",
          ...(await preflightArgs(preflightOut)),
        ],
        { ...writerEnv, EGGHEAD_DB_READ_ONLY: mode },
      );
      assert.equal(readOnly.code, 1, mode);
      assert.match(readOnly.stderr, /"code":"NATIVE_REQUEST_READ_ONLY"/, mode);
    });
    // A preflight receipt is never an apply plan.
    const preflightApply = await f.applyArgs(preflightOut);
    await assert.rejects(runCli(preflightApply.argv, f.env, { http: emptyHttp, emit: f.emit }), {
      code: "NATIVE_PREFLIGHT_RECEIPT_NOT_APPLICABLE",
    });
    // A second preflight refuses once the row exists.
    await f.db.beginTransaction();
    await appendNativeSuppressions(
      f.db,
      parseNativeRequests(await readFile(native.file, "utf8")).requests,
      key,
    );
    await f.db.commit();
    await assert.rejects(
      runCli([...f.args, "--native-preflight", "--out", path.join(f.dir, "again.json")], f.env, {
        http: emptyHttp,
        emit: f.emit,
      }),
      { code: "NATIVE_REQUEST_ALREADY_SUPPRESSED" },
    );
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User"), []);
  }));

void test("CLI native preflight, production evidence: an Axiom deletion record holds, and the writer's check names why", async () =>
  fixture(async (f) => {
    const native = await nativeRequestOnly(f);
    const evidence = await productionEvidence(f, [
      {
        _time: "2026-02-06T00:00:00Z",
        event_time: "2026-02-06T00:00:00Z",
        email: "erase@example.invalid",
        event: "user.deletion_started",
        user_id: 42,
      },
      {
        _time: "2026-02-06T01:00:00Z",
        event_time: "2026-02-06T01:00:00Z",
        email: null,
        event: "user.deletion_completed",
        user_id: 42,
      },
    ]);
    const fact = evidence.facts[0]?.evidence;
    assert.notEqual(fact?.erasureAt, null);
    assert.equal(fact?.authoritySource, "axiom-completed-deletion-start");
    const preflightOut = path.join(f.dir, "preflight.json");
    await runCli([...f.args, "--native-preflight", "--out", preflightOut], f.env, {
      http: emptyHttp,
      emit: f.emit,
    });
    const holds = await preflightCheck(preflightOut, native);
    assert.equal(holds.length, 1);
    assert.equal(holds[0]?.supportReference, "case-fixture");
    assert.match(holds[0]?.reason ?? "", /NATIVE_REQUEST_INELIGIBLE/);
    // The writer command names the hold and refuses before any database work.
    const writer = await nativeWriter(native, [
      "--apply",
      "--confirm-database",
      "x",
      ...(await preflightArgs(preflightOut)),
    ]);
    assert.equal(writer.code, 1);
    assert.match(writer.stderr, /"event":"native_request_would_hold"/);
    assert.match(writer.stderr, /"supportReference":"case-fixture"/);
    assert.match(writer.stderr, /"code":"NATIVE_REQUEST_WOULD_HOLD"/);
    assert.deepEqual(
      await queryRows(f.db, "SELECT hmac FROM egghead_ErasureSuppression WHERE hmac = ?", [f.hmac]),
      [],
    );
  }));

/** A Rails user row for the fixture's address. Null dates are legal in Rails. */
const railsUser = (id: number) => ({
  id,
  email: "erase@example.invalid",
  created_at: null,
  current_sign_in_at: null,
  last_sign_in_at: null,
});

void test("CLI native preflight, production evidence: one or several Rails users with no other trace still hold", async () => {
  // Two null-dated, never-signed-in users leave no other field set: only the
  // count tells them apart from none.
  const cases = [
    { name: "one", users: [railsUser(42)], count: 1 },
    { name: "two", users: [railsUser(42), railsUser(43)], count: 2 },
  ];
  await sequence(cases, async ({ name, users, count }) =>
    fixture(async (f) => {
      const native = await nativeRequestOnly(f);
      const fact = (await productionEvidence(f, [], users)).facts[0]?.evidence;
      assert.equal(fact?.railsUserCount, count, name);
      assert.equal(fact?.erasureAt, null, name);
      assert.equal(fact?.userCreatedAt, null, name);
      assert.equal(fact?.lastSignInAt, null, name);
      assert.deepEqual(fact?.preAxiomBindings, [], name);
      const preflightOut = path.join(f.dir, "preflight.json");
      await runCli([...f.args, "--native-preflight", "--out", preflightOut], f.env, {
        http: emptyHttp,
        emit: f.emit,
      });
      const holds = await preflightCheck(preflightOut, native);
      assert.equal(holds.length, 1, name);
      assert.match(holds[0]?.reason ?? "", /NATIVE_REQUEST_INELIGIBLE/, name);
    }),
  );
});

void test("CLI native request under a subject filter: a selected native subject is not refused for an unselected peer's closure", async () =>
  fixture(async (f) => {
    // Three candidates; only the native target is selected. Before the fix the
    // native subject's null erasure time tripped PRE_AXIOM_UNSELECTED_CLOSURES_UNREAD.
    const scoped = await subjectFixture(f);
    await f.db.execute("UPDATE egghead_ErasureSuppression SET source = ? WHERE hmac = ?", [
      "cb_native_request",
      f.hmac,
    ]);
    const peerEvidence = f.evidence.facts[0]?.evidence;
    assert.ok(peerEvidence?.erasureAt);
    const nativeEvidence = {
      erasureAt: null,
      userCreatedAt: null,
      lastSignInAt: null,
      customerIds: [],
      subscriptionIds: [],
      subscriptions: [],
      purchases: [],
      coverage: "partial" as const,
      railsUserCount: 0,
      preAxiomReadComplete: true,
      preAxiomLiveSubscriptions: 0,
      preAxiomUnresolvedBindings: 0,
      preAxiomBindings: [],
      resolvedRailsUserId: null,
      authorityConflict: false,
      custodyUnresolvedUpperBound: false,
    };
    const bytes = sealEvidence(
      {
        ...f.evidence,
        candidateSha256: sha(JSON.stringify({ version: 2, hmacs: scoped.hmacs }) + "\n"),
        facts: scoped.hmacs.map((hmac) => ({
          hmac,
          evidence: hmac === f.hmac ? nativeEvidence : peerEvidence,
        })),
      },
      key,
    );
    await writeFile(f.railsPath, bytes);
    f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
    const reviewed = canonicalNativeRequests({
      version: 2,
      approval: "fixture-review",
      requests: [
        {
          hmac: f.hmac,
          requestedAt: "2023-01-02T00:00:00.000Z",
          reviewer: "fixture-reviewer",
          supportReference: "case-fixture",
          provenBy: "own-address" as const,
        },
      ],
    });
    const file = path.join(f.dir, "native-requests.json");
    await writeFile(file, reviewed);
    const out = path.join(f.dir, "filtered-native.json");
    assert.equal(
      await runCli(
        [
          ...f.args,
          ...scoped.filterArgs,
          "--native-requests",
          file,
          "--native-requests-sha",
          nativeRequestSha(reviewed),
          "--out",
          out,
        ],
        f.env,
        { http: emptyHttp, emit: f.emit },
      ),
      0,
    );
    const receipt = await receiptData(out);
    assert.equal(receipt.targets.length, 1);
    assert.equal(receipt.targets[0]?.group, "delete");
    assert.deepEqual(receipt.targets[0]?.blockers, []);
  }));

async function marketingTarget(f: Awaited<ReturnType<typeof setup>>) {
  const native = await nativeTarget(f);
  await addMarketingList(f);
  return native;
}

async function addMarketingList(f: Awaited<ReturnType<typeof setup>>) {
  Object.assign(f.env, {
    EGGHEAD_MARKETING_OPT_OUT: "true",
    EGGHEAD_MARKETING_HMAC_KEY: "synthetic-marketing",
  });
  await f.db.query(
    await readFile(
      new URL("../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql", import.meta.url),
      "utf8",
    ),
  );
  await f.db.query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow("synthetic-marketing")]);
  await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
}

void test("marketing erasure removes a Support stop recorded only against the account's address", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    const address = await suppressionHmac("erase@example.invalid", "synthetic-marketing");
    await f.db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('one','event','address',?,'support',NOW())",
      [address],
    );
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'"), []);
    assert.deepEqual(await queryRows(f.db, "SELECT kind FROM egghead_MarketingOptOut"), [
      { kind: "key" },
    ]);
  }));

void test("marketing erasure needs an exact block, keeps a lost address as a hash and leaves another member’s copy alone", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    const hash = await suppressionHmac("erase@example.invalid", "synthetic-marketing");
    const lost = await suppressionHmac("former@example.invalid", "synthetic-marketing");
    await applyMigration(f, "0004-member-email-change.sql");
    await f.db.execute(
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'target',?,?,'released','2021-01-01')",
      [await suppressionHmac("former@example.invalid", key), f.hmac],
    );
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    await f.db.execute(
      `INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId,endedAt) VALUES
      ('one','event','address',?,'test',NOW(),NULL,NULL),
      ('two','event','user','target','test',NOW(),'one',NULL),
      ('three','event','address',?,'test',NOW(),'one',NULL),
      ('four','event','user','other','test',NOW(),'one',NULL),
      ('five','ended','user','target','test',NOW(),NULL,NOW()),
      ('six','ended','contact','former-contact','test',NOW(),NULL,NOW()),
      ('seven','ended','cio','former-profile','test',NOW(),NULL,NOW())`,
      [hash, lost],
    );
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(
      await queryRows(
        f.db,
        "SELECT identifier,originalId FROM egghead_MarketingOptOut WHERE kind<>'key' ORDER BY id",
      ),
      [
        { identifier: "other", originalId: "one" },
        { identifier: lost, originalId: null },
      ],
    );
    assert.deepEqual(await queryRows(f.db, "SELECT userId FROM egghead_MemberEmailChange"), []);
    const previous = process.env;
    try {
      process.env = { ...previous, ...f.env };
      await drizzle(f.db).transaction(async (tx) => {
        await tx.execute(
          marketingSql`INSERT INTO egghead_User (id,email) VALUES ('next','former@example.invalid')`,
        );
        await copyAddressRefusals(tx, "next", "former@example.invalid");
        await copyAddressRefusals(tx, "next", "former@example.invalid");
        await tx.execute(
          marketingSql`UPDATE egghead_User SET email='moved@example.invalid' WHERE id='next'`,
        );
      });
      assert.deepEqual(
        await queryRows(
          f.db,
          "SELECT originalId FROM egghead_MarketingOptOut WHERE kind='user' AND identifier='next' AND endedAt IS NULL",
        ),
        [{ originalId: "three" }],
      );
    } finally {
      process.env = previous;
    }
  }));

void test("marketing erasure stops if another connection changes a refusal after approval", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('one','event','user','target','test',NOW())",
    );
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeTransaction: async () => {
          await f.db.execute(
            "UPDATE egghead_MarketingOptOut SET endReason='click',endedAt=NOW(),endingKey='confirmed' WHERE id='one'",
          );
        },
      }),
      2,
    );
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'"), [
      { id: "target" },
    ]);
    assert.deepEqual(
      await queryRows(f.db, "SELECT endingKey FROM egghead_MarketingOptOut WHERE kind<>'key'"),
      [{ endingKey: "confirmed" }],
    );
  }));

void test("marketing erasure skips the key marker even if an identifier matches it", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('one','event','user','target','test',NOW()), ('two','event','cio',?,'test',NOW())",
      [markerRow("synthetic-marketing").identifier],
    );
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(await queryRows(f.db, "SELECT kind FROM egghead_MarketingOptOut"), [
      { kind: "key" },
    ]);
  }));

void test("marketing erasure refuses a wrong key, whitespace or a missing marker", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    const refused = (value: string) =>
      assert.rejects(
        runCli(
          [...f.args, "--out", f.out],
          { ...f.env, EGGHEAD_MARKETING_HMAC_KEY: value },
          { http: emptyHttp, emit: f.emit },
        ),
        (error: unknown) =>
          error instanceof ErasureError && error.code === "MARKETING_LIST_UNAVAILABLE",
      );
    await refused("wrong");
    await refused("synthetic-marketing\n");
    await f.db.query("DELETE FROM egghead_MarketingOptOut WHERE kind='key'");
    await refused("synthetic-marketing");
  }));

void test("marketing erasure refuses a present table with the switch off", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await assert.rejects(
      runCli(
        [...f.args, "--out", f.out],
        { ...f.env, EGGHEAD_MARKETING_OPT_OUT: "false" },
        { http: emptyHttp, emit: f.emit },
      ),
      (error: unknown) =>
        error instanceof ErasureError && error.code === "MARKETING_LIST_UNAVAILABLE",
    );
  }));

void test("marketing erasure holds a shared event whose profile owner is unknown", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
      ('one','event','user','target','test',NOW()),
      ('two','event','user','other','test',NOW()),
      ('three','event','cio','profile','test',NOW()),
      ('four','event','contact','other-contact','test',NOW())`);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    assert.ok(
      (await receiptData(f.out)).targets[0]?.blockers.includes(
        "MARKETING_PROFILE_OWNERSHIP_UNPROVEN",
      ),
    );
    assert.equal(
      (await receiptData(f.out)).blockerCounts["MARKETING_PROFILE_OWNERSHIP_UNPROVEN"],
      1,
    );
    await f.db.query(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('other','different@example.invalid','2020-01-02')",
    );
    const previous = process.env;
    try {
      process.env = { ...previous, ...f.env };
      const original = { source: "operator-link", refusedAt: new Date("2020-01-01") };
      await saveMarketingOptOut(drizzle(f.db), {
        ...original,
        userId: "target",
        eventId: "owner",
        cioIds: ["profile"],
      });
      await saveMarketingOptOut(drizzle(f.db), {
        ...original,
        userId: "other",
        eventId: "other-owner",
        contactGuids: ["other-contact"],
      });
    } finally {
      process.env = previous;
    }
    const reviewed = path.join(f.dir, "reviewed.json");
    assert.equal(
      await runCli([...f.args, "--out", reviewed], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    const apply = await f.applyArgs(reviewed);
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(
      (
        await queryRows(
          f.db,
          "SELECT identifier FROM egghead_MarketingOptOut WHERE kind<>'key' ORDER BY identifier",
        )
      ).map((r) => r["identifier"]),
      ["other", "other", "other-contact", "other-contact"],
    );
  }));

for (const reason of ["click", "support"])
  void test(
    "marketing erasure detaches an original mailbox and its confirmation by " + reason,
    async () =>
      fixture(async (f) => {
        await marketingTarget(f);
        const lost = await suppressionHmac("unknown@example.invalid", "synthetic-marketing");
        await f.db.execute(
          `INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,endedAt,endingKey,endReason,originalId) VALUES
      ('one','event','address',?,'test',NOW(),NOW(),'confirmed',?,NULL),
      ('two','event','user','target','test',NOW(),NOW(),'confirmed',?,'one')`,
          [lost, reason, reason],
        );
        await f.dry();
        const apply = await f.applyArgs();
        assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
        const [row] = await queryRows(
          f.db,
          "SELECT * FROM egghead_MarketingOptOut WHERE kind<>'key'",
        );
        assert.equal(row?.["identifier"], lost);
        assert.notEqual(row?.["eventKey"], "event");
        assert.equal(row?.["endingKey"], null);
        assert.ok(row?.["endedAt"]);
      }),
  );

void test("marketing erasure rolls back if a refusal arrives after the locked read", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeMutations: async () => {
          await f.db.query(
            "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('new','late','user','target','test',NOW())",
          );
        },
      }),
      2,
    );
    assert.ok(
      (await readFile(path.join(f.dir, "apply.jsonl"), "utf8")).includes(
        "ROWS_CHANGED_BEFORE_COMMIT",
      ),
    );
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'"), [
      { id: "target" },
    ]);
  }));

void test("marketing erasure follows a directly linked profile to its separate refusals by exact kind", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
      ('one','direct','user','target','test',NOW()),
      ('two','direct','cio','linked','test',NOW()),
      ('three','standalone','cio','linked','test',NOW()),
      ('four','different','contact','linked','test',NOW()),
      ('five','shared','user','target','test',NOW()),
      ('six','shared','user','other','test',NOW()),
      ('seven','shared','cio','only-here','test',NOW())`);
    await f.db.query("UPDATE egghead_MarketingOptOut SET originalId='five' WHERE id='six'");
    const mailbox = await suppressionHmac("another@example.invalid", "synthetic-marketing");
    await f.db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('eight','standalone','address',?,'test',NOW())",
      [mailbox],
    );
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    const rows = await queryRows(
      f.db,
      "SELECT * FROM egghead_MarketingOptOut WHERE kind<>'key' ORDER BY id",
    );
    assert.deepEqual(
      rows.map((r) => r["id"]),
      ["eight", "four", "six"],
    );
    assert.equal(rows[0]?.["identifier"], mailbox);
    assert.notEqual(rows[0]?.["eventKey"], "standalone");
    assert.equal(rows[0]?.["endedAt"], null);
  }));

void test("marketing erasure holds a copied member beside an unproven profile and counts rows", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId) VALUES
    ('private-row-1','event','address','lost','test',NOW(),NULL),
    ('private-row-2','event','user','target','test',NOW(),'private-row-1'),
    ('private-row-3','event','cio','unlinked','test',NOW(),NULL),
    ('private-row-4','event','contact','unknown','test',NOW(),NULL)`);
    const emitted: unknown[] = [];
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, {
        http: emptyHttp,
        emit: (event) => {
          emitted.push(event);
        },
      }),
      3,
    );
    assert.ok(emitted.length > 0);
    assert.doesNotMatch(
      (await readFile(f.out, "utf8")) + JSON.stringify(emitted),
      /unprovenProfileRows|private-row-/,
    );
    const held = await receiptData(f.out);
    assert.equal(held.unprovenMarketingProfileRows, 2);
    assert.equal(held.blockerCounts["MARKETING_PROFILE_OWNERSHIP_UNPROVEN"], 1);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
    ('five','proof','user','other','operator-link',NOW()),
    ('six','proof','cio','unlinked','operator-link',NOW()),
    ('seven','proof','contact','unknown','operator-link',NOW())`);
    const out = path.join(f.dir, "verified.json");
    assert.equal(
      await runCli([...f.args, "--out", out], f.env, { http: emptyHttp, emit: f.emit }),
      0,
    );
    const apply = await f.applyArgs(out);
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.equal(
      (
        await queryRows(
          f.db,
          "SELECT id FROM egghead_MarketingOptOut WHERE kind IN ('contact','cio')",
        )
      ).length,
      4,
    );
  }));

void test("marketing erasure needs one operator owner to settle competing direct links", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
    ('one','earlier','user','target','test',NOW()),('two','earlier','cio','shared','test',NOW()),
    ('three','later','user','other','test',NOW()),('four','later','cio','shared','test',NOW())`);
    const plan = async (name: string, result: number) => {
      const out = path.join(f.dir, name + ".json");
      assert.equal(
        await runCli([...f.args, "--out", out], f.env, { http: emptyHttp, emit: f.emit }),
        result,
      );
      return receiptData(out);
    };
    assert.equal((await plan("conflict", 3)).unprovenMarketingProfileRows, 2);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
    ('five','proof','user','target','operator-link',NOW()),('six','proof','cio','shared','operator-link',NOW())`);
    assert.equal((await plan("proven", 0)).unprovenMarketingProfileRows, 0);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
    ('seven','clash','user','other','operator-link',NOW()),('eight','clash','cio','shared','operator-link',NOW())`);
    assert.equal((await plan("two-proofs", 3)).unprovenMarketingProfileRows, 4);
  }));

void test("marketing erasure finds proof through a chain of profile events", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
    ('one','direct','user','target','test',NOW()),('two','direct','cio','first','test',NOW()),
    ('three','alias','cio','first','test',NOW()),('four','alias','contact','second','test',NOW()),
    ('five','further','contact','second','test',NOW()),('six','further','cio','third','test',NOW()),
    ('seven','proof','user','other','operator-link',NOW()),('eight','proof','contact','second','operator-link',NOW()),
    ('nine','proof','cio','third','operator-link',NOW())`);
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(
      await queryRows(f.db, "SELECT id FROM egghead_MarketingOptOut WHERE eventKey='alias'"),
      [{ id: "four" }],
    );
  }));

void test("marketing erasure rechecks a second profile owner added after the plan", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
    ('one','direct','user','target','test',NOW()),('two','direct','cio','linked','test',NOW())`);
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeTransaction: async () => {
          await f.db
            .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
      ('three','new','user','other','test',NOW()),('four','new','cio','linked','test',NOW())`);
        },
      }),
      2,
    );
    assert.equal(
      (await queryRows(f.db, "SELECT id FROM egghead_MarketingOptOut WHERE kind<>'key'")).length,
      4,
    );
    assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'"), [
      { id: "target" },
    ]);
  }));

void test("marketing erasure checks both sides of the profile read limit", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db.query(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('root','0','user','target','test',NOW())",
    );
    // Each step reads an event, then the matching profile in the next event.
    const extend = async (i: number) => {
      const links = [
        ["left-" + i, String(i), "cio", "p" + i, "test", "2020-01-01"],
        ["right-" + i, String(i + 1), "cio", "p" + i, "test", "2020-01-01"],
      ];
      if (i % 2)
        links.push(["user-" + i, String(i + 1), "user", "owner-" + i, "test", "2020-01-01"]);
      await f.db.query(
        "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ?",
        [links],
      );
    };
    await sequence([0, 1, 2, 3, 4, 5, 6], extend);
    await f.dry();
    await extend(7);
    await assert.rejects(
      runCli([...f.args, "--out", path.join(f.dir, "over.json")], f.env, {
        http: emptyHttp,
        emit: f.emit,
      }),
      (error: unknown) =>
        error instanceof ErasureError && error.code === "MARKETING_PROFILE_READ_LIMIT",
    );
  }));

void test("marketing erasure counts direct owners even beside a signup copy", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId) VALUES
      ('one','mine','user','target','test',NOW(),NULL),
      ('two','mine','contact','common','test',NOW(),NULL),
      ('three','theirs','user','other','test',NOW(),NULL),
      ('four','theirs','contact','common','test',NOW(),NULL),
      ('five','theirs','address','mailbox','test',NOW(),NULL),
      ('six','theirs','user','copy','test',NOW(),'five')`);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    assert.equal((await receiptData(f.out)).unprovenMarketingProfileRows, 2);
  }));

void test("marketing erasure holds two direct members in one operator link despite a single ordinary owner", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES
      ('one','mine','user','target','test',NOW()),
      ('two','mine','cio','common','test',NOW()),
      ('three','proof','user','target','operator-link',NOW()),
      ('four','proof','user','other','operator-link',NOW()),
      ('five','proof','cio','common','operator-link',NOW())`);
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    assert.equal((await receiptData(f.out)).unprovenMarketingProfileRows, 2);
  }));

void test("marketing erasure after signup copies a late refusal leaves the previous member and address together", async () =>
  fixture(async (f) => {
    const native = await marketingTarget(f);
    const bytes = canonicalNativeRequests({
      ...native.reviewed,
      requests: [{ ...native.request, userId: "target", askedHmac: f.hmac }],
    });
    await writeFile(native.file, bytes);
    f.args[f.args.indexOf("--native-requests-sha") + 1] = nativeRequestSha(bytes);
    await applyMigration(f, "0004-member-email-change.sql");
    const email = "erase@example.invalid";
    const current = "moved@example.invalid";
    await f.db.query("DELETE FROM egghead_User WHERE id='target'");
    await f.db.execute("DELETE FROM egghead_ErasureSuppression WHERE hmac=?", [f.hmac]);
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('previous',?,'2018-01-01')",
      [current],
    );
    await f.db.execute(
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'previous',?,?,'done','2019-01-01')",
      [f.hmac, await suppressionHmac(current, key)],
    );
    const previous = process.env;
    try {
      process.env = { ...previous, ...f.env };
      const db = drizzle(f.db);
      await saveMarketingOptOut(db, {
        email,
        source: "test",
        eventId: "late",
        refusedAt: new Date("2019-01-02"),
      });
      const plan = await releaseMarketing(f.db, email, f.hmac);
      assert.equal(plan?.kept, 1);
      await db.transaction(async (tx) => {
        await releaseMarketing(f.db, email, f.hmac, plan.digest);
        await tx.execute(
          marketingSql`UPDATE egghead_MemberEmailChange SET state='released' WHERE userId='previous'`,
        );
      });
      await db.transaction(async (tx) => {
        await tx.execute(
          marketingSql`INSERT INTO egghead_User (id,email,createdAt) VALUES ('target',${email},'2020-01-02')`,
        );
        await copyAtSignup(tx, "target", email);
      });
    } finally {
      process.env = previous;
    }
    const rows = () =>
      queryRows(f.db, "SELECT * FROM egghead_MarketingOptOut WHERE kind<>'key' ORDER BY id");
    const before = await rows();
    assert.ok(before.some((row) => row["identifier"] === "target" && row["originalId"]));
    const keep = new Set(["previous", await suppressionHmac(current, "synthetic-marketing")]);
    const expected = before.filter((row) => keep.has(z.string().parse(row["identifier"])));
    assert.equal(expected.length, 2);
    await f.db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'cb_native_request','2023-01-01')",
      [f.hmac],
    );
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(await rows(), expected);
    assert.deepEqual(
      await queryRows(f.db, "SELECT identifier FROM egghead_MarketingOptOut WHERE kind='key'"),
      [{ identifier: markerRow("synthetic-marketing").identifier }],
    );
  }));

void test("marketing erasure of a released mailbox's new holder preserves the previous member and their current address", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    const released = await suppressionHmac("erase@example.invalid", "synthetic-marketing");
    const current = await suppressionHmac("moved@example.invalid", "synthetic-marketing");
    await f.db.execute(
      `INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId,endedAt,endReason) VALUES
      ('old','prior','address',?,'test','2019-01-01',NULL,'2019-02-01','release'),
      ('member','prior','user','previous','test','2019-01-01',NULL,NULL,NULL),
      ('current','prior','address',?,'test','2019-01-01','old',NULL,NULL)`,
      [released, current],
    );
    const before = await queryRows(
      f.db,
      "SELECT * FROM egghead_MarketingOptOut WHERE kind<>'key' AND id <> 'old' ORDER BY id",
    );
    assert.equal(before.length, 2);
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(
      await queryRows(f.db, "SELECT * FROM egghead_MarketingOptOut WHERE kind<>'key' ORDER BY id"),
      before,
    );
  }));

void test("marketing erasure leaves the other member's address intact when only a profile connects them", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db
      .query(`INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId) VALUES
      ('one','mine','user','target','operator-link',NOW(),NULL),
      ('two','mine','cio','common','operator-link',NOW(),NULL),
      ('three','theirs','user','other','test',NOW(),NULL),
      ('four','theirs','cio','common','test',NOW(),NULL),
      ('five','theirs','address','mailbox','test',NOW(),'three')`);
    const address = () => queryRows(f.db, "SELECT * FROM egghead_MarketingOptOut WHERE id='five'");
    const before = await address();
    assert.equal(before.length, 1);
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(await address(), before);
    assert.deepEqual(
      await queryRows(f.db, "SELECT id FROM egghead_MarketingOptOut WHERE kind='cio'"),
      [],
    );
  }));

/** The list of refusals and the choices saved before a profile's mail was stopped. */
async function savedChoicesTarget(f: Awaited<ReturnType<typeof setup>>) {
  await marketingTarget(f);
  const sql = await readFile(
    new URL("../apps/web/src/marketing/migrations/0002-marketing-delivery.sql", import.meta.url),
    "utf8",
  );
  const statements = sql.replace(/^--.*$/gm, "").split(";");
  await sequence(
    statements.filter((statement) => statement.trim()),
    async (statement) => {
      await f.db.query(statement);
    },
  );
  await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
}
type RefusalSeed = readonly [
  id: string,
  event: string,
  kind: string,
  identifier: string,
  source?: string,
  originalId?: string,
];
const seedRefusals = (f: Awaited<ReturnType<typeof setup>>, seeds: readonly RefusalSeed[]) =>
  f.db.query(
    "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId) VALUES ?",
    [
      seeds.map(([id, event, kind, value, source = "test", originalId = null]) => [
        id,
        event,
        kind,
        value,
        source,
        "2020-01-01",
        originalId,
      ]),
    ],
  );
const seedChoices = (
  f: Awaited<ReturnType<typeof setup>>,
  seeds: readonly (readonly [cioId: string, refusalId: string])[],
  choices: object = { topics: { topic_5: true }, email: false },
) =>
  f.db.query("INSERT INTO egghead_MarketingSavedChoice (cioId,choices,readAt,refusalId) VALUES ?", [
    seeds.map(([cioId, refusalId]) => [
      cioId,
      JSON.stringify(choices),
      "2020-01-01 00:00:00.123",
      refusalId,
    ]),
  ]);
const savedProfiles = async (f: Awaited<ReturnType<typeof setup>>) =>
  (await queryRows(f.db, "SELECT cioId FROM egghead_MarketingSavedChoice ORDER BY cioId")).map(
    (row) => row["cioId"],
  );
const plannedChoices = async (file: string) =>
  z
    .object({ tables: z.record(z.string(), z.object({ delete: z.number() })) })
    .parse(JSON.parse(await readFile(file, "utf8"))).tables["egghead_MarketingSavedChoice"]
    ?.delete ?? 0;

void test("old mail discovery checks every sealed row in SQL and scans any new column normally", async () =>
  fixture(async (f) => {
    await f.db.query(await readFile("apps/web/src/old-mail/migrations/0001-old-mail.sql", "utf8"));
    const scan = async () => discover(f.db, await inventory(f.db), key);
    const hash = "a".repeat(64);
    await f.db.execute("INSERT INTO egghead_MarketingDeliveryLink VALUES(?,?,?,?,?,1)", [
      hash,
      hash,
      hash,
      hash,
      "erase@example.invalid",
    ]);
    await assert.rejects(scan(), { code: "DELIVERY_LINK_FORMAT_INVALID" });
    await f.db.execute("UPDATE egghead_MarketingDeliveryLink SET sealedContact=?", [
      "a".repeat(59),
    ]);
    assert.equal((await scan()).deliveryLinksCheckedInSql, 1);
    await f.db.query("ALTER TABLE egghead_MarketingDeliveryLink ADD COLUMN extra VARCHAR(255)");
    await f.db.query("UPDATE egghead_MarketingDeliveryLink SET extra='erase@example.invalid'");
    const found = await scan();
    assert.equal(found.deliveryLinksCheckedInSql, undefined);
    assert.ok(
      found.hits.some(
        (r) =>
          r.table === "egghead_MarketingDeliveryLink" && r.column === "extra" && r.hmac === f.hmac,
      ),
    );
  }));

void test("old mail shortcuts go by address and proven contact, without claiming another person's refusal", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db.query(await readFile("apps/web/src/old-mail/migrations/0001-old-mail.sql", "utf8"));
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    const previous = process.env;
    try {
      process.env = { ...f.env, EGGHEAD_RUNTIME: "local" };
      const hash = await suppressionHmac("erase@example.invalid", "synthetic-marketing");
      const former = await suppressionHmac("former@example.invalid", key);
      const other = await suppressionHmac("former@example.invalid", "synthetic-marketing");
      const one = "co_123456789abcd",
        two = "co_abcdefghijklm",
        three = "co_mnopqrstuvwxy";
      const record = async (n: number, contact: string | null, old = false) => {
        const row = deliveryRow(
          Buffer.alloc(24, n).toString("base64url"),
          contact,
          old ? former : f.hmac,
          old ? other : hash,
          true,
        );
        await f.db.query("INSERT INTO egghead_MarketingDeliveryLink SET ?", [row]);
        return row.deliveryHash;
      };
      await record(1, null);
      const unreadable = await record(2, one);
      await f.db.execute(
        "UPDATE egghead_MarketingDeliveryLink SET sealedContact=REPEAT('x',59) WHERE deliveryHash=?",
        [unreadable],
      );
      await record(3, one, true);
      await record(4, two, true);
      const keep = await record(5, three);
      const otherMember = "co_zbcdefghijklm";
      await f.db.execute(
        "INSERT INTO egghead_User(id,email,fields,createdAt) VALUES('bystander','b@example.invalid',?, '2020-01-01')",
        [JSON.stringify({ legacyContactId: otherMember })],
      );
      const shared = await record(6, otherMember);
      const unrelated = await record(7, otherMember, true);
      await seedRefusals(f, [
        ["unclaimed", "a", "contact", one, "old-mail-contact"],
        ["mine", "b", "user", "target", "operator-link"],
        ["second", "b", "contact", two, "operator-link"],
        ["other", "c", "user", "another", "operator-link"],
        ["third", "c", "contact", three, "operator-link"],
      ]);
      await f.dry();
      const receipt = z
        .object({
          deliveryLinksCheckedInSql: z.number(),
          scans: z.array(z.object({ table: z.string(), ms: z.number() })).min(1),
        })
        .parse(JSON.parse(await readFile(f.out, "utf8")));
      assert.equal(receipt.deliveryLinksCheckedInSql, 7);
      assert.ok(!receipt.scans.some((scan) => scan.table === "egghead_MarketingDeliveryLink"));
      const { argv } = await f.applyArgs();
      await f.db.execute("UPDATE egghead_User SET name='Changed' WHERE id='bystander'");
      const bystander = () => queryRows(f.db, "SELECT * FROM egghead_User WHERE id='bystander'");
      const before = await bystander();
      assert.equal(before[0]?.["name"], "Changed");
      assert.equal(await runCli(argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
      assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'"), []);
      assert.deepEqual(await bystander(), before);
      assert.deepEqual(
        await queryRows(
          f.db,
          "SELECT deliveryHash FROM egghead_MarketingDeliveryLink ORDER BY deliveryHash",
        ),
        [keep, shared, unrelated].toSorted().map((deliveryHash) => ({ deliveryHash })),
      );
      assert.deepEqual(
        await queryRows(
          f.db,
          "SELECT id FROM egghead_MarketingOptOut WHERE kind<>'key' ORDER BY id",
        ),
        [{ id: "other" }, { id: "third" }, { id: "unclaimed" }],
      );
    } finally {
      process.env = previous;
    }
  }));

void test("an old mail stop waiting for deletion cannot restore the removed contact", async () =>
  fixture(async (f) => {
    await marketingTarget(f);
    await f.db.query(liftColumns);
    await f.db.query(await readFile("apps/web/src/old-mail/migrations/0001-old-mail.sql", "utf8"));
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    const previous = process.env;
    const receiver = await connect(f.raw);
    let pending: Promise<DeliveryResult> | undefined;
    try {
      process.env = { ...f.env, EGGHEAD_RUNTIME: "local" };
      // A different address, with ownership proved by the operator. The
      // current mailbox block alone cannot stop this request.
      const id = Buffer.alloc(24, 4).toString("base64url"),
        contact = "co_123456789abcd";
      const row = deliveryRow(id, contact, "a".repeat(64), "b".repeat(64), false);
      await f.db.query("INSERT INTO egghead_MarketingDeliveryLink SET ?", [row]);
      await seedRefusals(f, [
        ["mine", "a", "user", "target", "operator-link"],
        ["contact", "a", "contact", contact, "operator-link"],
      ]);
      await f.dry();
      const { argv } = await f.applyArgs();
      const code = await runCli(argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeMutations: async () => {
          pending = oldMailStops(() => drizzle(receiver)).delivery(id, true);
          const deadline = Date.now() + 5000;
          async function waiting(): Promise<void> {
            const [trx] = await queryRows(
              f.db,
              "SELECT trx_state FROM information_schema.innodb_trx WHERE trx_mysql_thread_id=?",
              [receiver.threadId],
            );
            if (trx?.["trx_state"] === "LOCK WAIT") return;
            if (Date.now() >= deadline) assert.fail("Expected the delivery to wait for deletion");
            await new Promise((resolve) => setTimeout(resolve, 100));
            return waiting();
          }
          await Promise.race([waiting(), pending.then(() => assert.fail("Shortcut did not wait"))]);
        },
      });
      assert.equal(code, 0);
      assert.equal(await pending, "unknown");
      assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'"), []);
      assert.deepEqual(
        await queryRows(f.db, "SELECT deliveryHash FROM egghead_MarketingDeliveryLink"),
        [],
      );
      assert.deepEqual(
        await queryRows(f.db, "SELECT id FROM egghead_MarketingOptOut WHERE kind<>'key'"),
        [],
      );
    } finally {
      await pending?.catch(() => undefined);
      process.env = previous;
      await receiver.end();
    }
  }));

async function waitForOldMailLock(db: mysql.Connection, table: string, expected = 1) {
  const deadline = Date.now() + 5000;
  async function waiting(): Promise<void> {
    const [row] = await queryRows(
      db,
      "SELECT COUNT(DISTINCT w.REQUESTING_ENGINE_TRANSACTION_ID) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID WHERE l.OBJECT_SCHEMA=DATABASE() AND l.OBJECT_NAME=?",
      [table],
    );
    if (Number(row?.["n"]) >= expected) return;
    if (Date.now() >= deadline) assert.fail("Expected a wait on " + table);
    await new Promise((resolve) => setTimeout(resolve, 50));
    return waiting();
  }
  await waiting();
}

const oldMailNumber = (i: number) => Buffer.alloc(24, i).toString("base64url");
for (const commit of [false, true])
  void test(
    "old mail save holds the shortcut first, then " + (commit ? "commits" : "rolls back"),
    async () =>
      fixture(async (f) => {
        await marketingTarget(f);
        await f.db.query(liftColumns);
        await f.db.query(
          await readFile("apps/web/src/old-mail/migrations/0001-old-mail.sql", "utf8"),
        );
        await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
        const previous = process.env;
        const receiver = await connect(f.raw);
        let pending: Promise<void> | undefined;
        try {
          process.env = { ...f.env, EGGHEAD_RUNTIME: "local" };
          const contact = "co_123456789abcd";
          await seedRefusals(f, [
            ["mine", "a", "user", "target", "operator-link"],
            ["second", "a", "contact", contact, "operator-link"],
          ]);
          const shortcuts = Array.from({ length: 50 }, (_, i) =>
            deliveryRow(
              oldMailNumber(i),
              contact,
              i < 25 ? "a".repeat(64) : f.hmac,
              i < 25 ? "c".repeat(64) : "b".repeat(64),
              false,
            ),
          );
          await sequence(shortcuts, async (row) => {
            await f.db.query("INSERT INTO egghead_MarketingDeliveryLink SET ?", [row]);
          });
          await f.dry();
          const { argv } = await f.applyArgs();
          const code = await runCli(argv, f.env, {
            http: emptyHttp,
            emit: f.emit,
            beforeTransaction: async () => {
              await receiver.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
              await receiver.beginTransaction();
              const writer = oldMailStops(() => ({
                transaction: (work) => work(drizzle(receiver)),
              }));
              assert.equal(await writer.delivery(oldMailNumber(0), true), "matched");
              pending = waitForOldMailLock(f.db, "egghead_MarketingDeliveryLink").then(() =>
                commit ? receiver.commit() : receiver.rollback(),
              );
              // Release the locks even if the assertion fails before the pass returns.
              void pending.catch(() => receiver.rollback());
            },
          });
          await pending;
          assert.equal(code, commit ? 2 : 0);
          if (commit)
            assert.match(
              await readFile(path.join(f.dir, "apply.jsonl"), "utf8"),
              /ROWS_CHANGED_BEFORE_COMMIT/,
            );
          assert.equal(
            (await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'")).length,
            commit ? 1 : 0,
          );
          assert.equal(
            (await queryRows(f.db, "SELECT deliveryHash FROM egghead_MarketingDeliveryLink"))
              .length,
            commit ? 50 : 0,
          );
          assert.equal(
            (
              await queryRows(
                f.db,
                "SELECT id FROM egghead_MarketingOptOut WHERE source='old-mail-contact'",
              )
            ).length,
            commit ? 1 : 0,
          );
        } finally {
          process.env = previous;
          await receiver.end();
        }
      }),
  );

void test("old mail imports and typed stops wait for deletion on the same index lock", async () =>
  fixture(async (f) => {
    await savedChoicesTarget(f);
    await applyMigration(f, "0001-legacy-identity-index.sql");
    Object.assign(f.env, { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "a1".repeat(32) });
    await f.db.execute(
      "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint=?, lastErasureAppliedAt=1 WHERE id=1",
      [await suppressionKeyFingerprint(key)],
    );
    await f.db.query(await readFile("apps/web/src/old-mail/migrations/0001-old-mail.sql", "utf8"));
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    const previous = process.env;
    const receiver = await connect(f.raw);
    const loader = await connect(f.raw);
    try {
      process.env = { ...f.env, EGGHEAD_RUNTIME: "local" };
      await f.dry();
      const { argv } = await f.applyArgs();
      const exportTime = Date.now() - 60000;
      const file =
        [
          Buffer.alloc(24, 1).toString("base64url"),
          "co_123456789abcd",
          "",
          "2026-02-01",
          "newsletter1",
          "d".repeat(64),
          "b".repeat(64),
          "1",
          "1",
        ].join("\t") + "\n";
      const load = () =>
        loadDeliveries(drizzle(loader), file, "2026-01-01", true, {
          capturedAt: exportTime,
          providerCheckStartedAt: exportTime - 1000,
        });
      let done: Promise<unknown> | undefined;
      const code = await runCli(argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeMutations: async () => {
          const typed = oldMailStops(() => drizzle(receiver)).address("erase@example.invalid");
          done = Promise.all([assert.rejects(load()), typed]);
          void done.catch(() => undefined);
          await waitForOldMailLock(f.db, "egghead_LegacyIdentityIndexLock", 2);
        },
      });
      await done;
      assert.equal(code, 0);
      assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'"), []);
      assert.deepEqual(
        await queryRows(f.db, "SELECT deliveryHash FROM egghead_MarketingDeliveryLink"),
        [],
      );
      assert.deepEqual(
        await queryRows(f.db, "SELECT id FROM egghead_MarketingOptOut WHERE kind<>'key'"),
        [],
      );
    } finally {
      process.env = previous;
      await receiver.end();
      await loader.end();
    }
  }));

void test("a marketing report waiting for erasure leaves the person and profile erased", async () =>
  fixture(async (f) => {
    await f.db.query(liftColumns);
    await savedChoicesTarget(f);
    await seedRefusals(f, [
      ["owner", "stop", "user", "target"],
      ["contact", "stop", "contact", "mail-contact"],
      ["profile", "stop", "cio", "mail-profile"],
    ]);
    await seedChoices(f, [["mail-profile", "owner"]]);
    await f.dry();
    const { argv } = await f.applyArgs();
    const receiver = await connect(f.raw);
    const previous = process.env;
    let saving: ReturnType<typeof saveReport> | undefined;
    try {
      process.env = {
        ...f.env,
        EGGHEAD_RUNTIME: "local",
        EGGHEAD_MARKETING_CIO_REPORTS: "true",
        EGGHEAD_MARKETING_DELIVERY: "false",
      };
      const report = parseReport(
        Buffer.from(
          JSON.stringify({
            metric: "unsubscribed",
            timestamp: Math.floor(Date.now() / 1000),
            data: {
              recipient: "erase@example.invalid",
              customer_id: "mail-contact",
              cio_id: "mail-profile",
            },
          }),
        ),
      );
      const code = await runCli(argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeMutations: async () => {
          saving = saveReport(drizzle(receiver), report);
          // Return while the receiver is waiting so erasure can commit.
          const deadline = Date.now() + 5000;
          async function waiting(): Promise<void> {
            const [row] = await queryRows(
              f.db,
              "SELECT trx_state FROM information_schema.innodb_trx WHERE trx_mysql_thread_id=?",
              [receiver.threadId],
            );
            if (row?.["trx_state"] === "LOCK WAIT") return;
            if (Date.now() >= deadline) assert.fail("Expected the receiver to wait for erasure");
            await new Promise((resolve) => setTimeout(resolve, 100));
            return waiting();
          }
          await Promise.race([waiting(), saving.then(() => assert.fail("Report did not wait"))]);
        },
      });
      assert.equal(code, 0);
      assert.equal(await saving, "blocked");
      assert.deepEqual(await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'"), []);
      assert.deepEqual(
        await queryRows(f.db, "SELECT id FROM egghead_MarketingOptOut WHERE kind<>'key'"),
        [],
      );
      assert.deepEqual(await savedProfiles(f), []);
    } finally {
      await saving?.catch(() => undefined);
      process.env = previous;
      await receiver.end();
    }
  }));

void test("saved marketing choices go with the person, by the refusal or the profile, and nobody else's do", async () =>
  fixture(async (f) => {
    await savedChoicesTarget(f);
    const address = await suppressionHmac("erase@example.invalid", "synthetic-marketing");
    await seedRefusals(f, [
      ["member", "one", "user", "target"],
      ["profile", "one", "cio", "Known"],
      ["contact-member", "two", "user", "target"],
      ["contact", "two", "contact", "guid"],
      ["mailbox", "three", "address", address],
      ["other", "four", "user", "other"],
      ["other-profile", "four", "cio", "known"],
      // Somebody signed up at an address this member had: their own refusal is still theirs.
      ["direct", "five", "user", "target"],
      ["their-copy", "five", "user", "other", "test", "direct"],
      // The other way round. The mailbox's refusal goes, and the other member's own stays.
      ["mailbox-now", "six", "address", address],
      ["their-direct", "six", "user", "other"],
    ]);
    await seedChoices(f, [
      // By the member's own refusal, with no line about the profile. Two of one refusal.
      ["by-member", "member"],
      ["by-member-too", "member"],
      ["by-contact", "contact"],
      ["by-mailbox", "mailbox"],
      ["by-direct", "direct"],
      // By the profile: the refusal it was saved for isn't there any more.
      ["Known", "gone"],
      // Somebody else's. One differs only in upper and lower case.
      ["known", "other-profile"],
      ["theirs", "other"],
      ["theirs-too", "their-direct"],
      ["nobody-knows", "gone-too"],
    ]);
    const others = () =>
      queryRows(
        f.db,
        "SELECT cioId, CAST(choices AS CHAR) AS choices, readAt, refusalId FROM egghead_MarketingSavedChoice WHERE cioId IN ('known','theirs','theirs-too','nobody-knows') ORDER BY cioId",
      );
    const before = await others();
    assert.equal(before.length, 4);
    await f.dry();
    const receipt = await receiptData(f.out);
    assert.equal(receipt.unprovenSavedChoices, 0);
    assert.equal(await plannedChoices(f.out), 6);
    assert.doesNotMatch(await readFile(f.out, "utf8"), /by-member|Known|topic_5/);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: emptyHttp, emit: f.emit }), 0);
    assert.deepEqual(await savedProfiles(f), ["known", "nobody-knows", "theirs", "theirs-too"]);
    assert.deepEqual(await others(), before);
    assert.deepEqual(
      await queryRows(f.db, "SELECT id FROM egghead_MarketingOptOut WHERE kind<>'key' ORDER BY id"),
      [{ id: "other" }, { id: "other-profile" }, { id: "their-copy" }, { id: "their-direct" }],
    );
    // A second run finds nobody, so there is nothing more to delete.
    const again = path.join(f.dir, "again.json");
    assert.equal(
      await runCli([...f.args.slice(0, 4), "--out", again], f.env, {
        http: emptyHttp,
        emit: f.emit,
      }),
      2,
    );
    const { hmacs } = z
      .object({ hmacs: z.array(z.string()) })
      .parse(JSON.parse(await readFile(`${again}.candidates.json`, "utf8")));
    assert.deepEqual(hmacs, []);
    assert.deepEqual(await others(), before);
  }));

const disputedLink = (owner: string): RefusalSeed[] => [
  ["link-1", "link", "user", owner, "operator-link"],
  ["link-2", "link", "cio", "disputed", "operator-link"],
];
void test("a saved choice that may be somebody else's holds the person until an operator links the profile", async () =>
  fixture(async (f) => {
    await savedChoicesTarget(f);
    const address = await suppressionHmac("erase@example.invalid", "synthetic-marketing");
    const mine: RefusalSeed = ["mine", "mine", "user", "target"];
    const theirs: RefusalSeed = ["theirs", "theirs", "user", "other"];
    const cases: [string, RefusalSeed[], string][] = [
      ["my refusal, their profile", [mine, theirs, ["cio", "theirs", "cio", "disputed"]], "mine"],
      ["their refusal, my profile", [mine, theirs, ["cio", "mine", "cio", "disputed"]], "theirs"],
      ["my refusal, a profile nobody claims", [mine, ["cio", "alone", "cio", "disputed"]], "mine"],
      [
        "a mailbox that was another member's too",
        [
          ["box", "box", "address", address],
          ["copy", "box", "user", "other", "test", "box"],
        ],
        "box",
      ],
      [
        "my copy of a mailbox's refusal, after another member had it",
        [
          ["box", "box", "address", address],
          ["direct", "box", "user", "other"],
          ["copy", "box", "user", "target", "test", "box"],
        ],
        "copy",
      ],
      [
        "somebody's copy of the refusal of a mailbox I had",
        [
          ["old-box", "box", "address", "b".repeat(64)],
          ["direct", "box", "user", "target"],
          ["copy", "box", "user", "other", "test", "old-box"],
        ],
        "copy",
      ],
      [
        "the refusal of a mailbox I had after another member, saved for the mailbox itself",
        [
          ["old-box", "box", "address", "b".repeat(64)],
          ["direct", "box", "user", "other"],
          ["copy", "box", "user", "target", "test", "old-box"],
        ],
        "old-box",
      ],
      ["a mailbox's refusal that has ended", [["ended", "box", "address", address]], "ended"],
      [
        "a mailbox I had, with the profile of the member who has it now in my event",
        [
          ["old-box", "box", "address", "b".repeat(64)],
          ["direct", "box", "user", "target"],
          ["copy", "box", "user", "other", "test", "old-box"],
          ["in-mine", "box", "cio", "disputed"],
          ["box-again", "again", "address", "b".repeat(64)],
          ["in-theirs", "again", "cio", "disputed"],
        ],
        "box-again",
      ],
      [
        "my profile in the event of the member who had the mailbox before me",
        [
          ["box", "box", "address", address],
          ["direct", "box", "user", "other"],
          ["copy", "box", "user", "target", "test", "box"],
          ["in-theirs", "box", "cio", "disputed"],
          ["by-link", "link-click", "cio", "disputed"],
        ],
        "by-link",
      ],
      [
        "a contact in that event, and nothing about the profile",
        [
          ["box", "box", "address", address],
          ["direct", "box", "user", "other"],
          ["copy", "box", "user", "target", "test", "box"],
          ["contact", "box", "contact", "guid"],
        ],
        "contact",
      ],
    ];
    const dry = async (name: string, expected: number) => {
      const out = path.join(f.dir, `${name}.json`);
      assert.equal(
        await runCli([...f.args, "--out", out], f.env, { http: emptyHttp, emit: f.emit }),
        expected,
        name,
      );
      return { ...(await receiptData(out)), planned: await plannedChoices(out) };
    };
    const code = "MARKETING_SAVED_CHOICE_UNPROVEN";
    await sequence([...cases.entries()], async ([n, [name, seeds, refusal]]) => {
      await f.db.query("DELETE FROM egghead_MarketingOptOut WHERE kind<>'key'");
      await f.db.query("DELETE FROM egghead_MarketingSavedChoice");
      await seedRefusals(f, seeds);
      await f.db.query(
        "UPDATE egghead_MarketingOptOut SET endedAt='2020-01-02',endReason='click' WHERE id='ended'",
      );
      await seedChoices(f, [["disputed", refusal]]);
      const held = await dry(`held-${n}`, 3);
      assert.deepEqual(held.targets[0]?.blockers, [code], name);
      assert.equal(held.blockerCounts[code], 1, name);
      assert.equal(held.unprovenSavedChoices, 1, name);
      assert.equal(held.planned, 0, name);
      assert.doesNotMatch(await readFile(path.join(f.dir, `held-${n}.json`), "utf8"), /disputed/);
      await seedRefusals(f, disputedLink("other"));
      const notMine = await dry(`other-${n}`, 0);
      assert.deepEqual([notMine.unprovenSavedChoices, notMine.planned], [0, 0], name);
      await f.db.query("DELETE FROM egghead_MarketingOptOut WHERE eventKey='link'");
      await seedRefusals(f, disputedLink("target"));
      const settled = await dry(`target-${n}`, 0);
      assert.deepEqual([settled.unprovenSavedChoices, settled.planned], [0, 1], name);
    });
    // Two operators' links that disagree settle nothing.
    await seedRefusals(f, [
      ["link-3", "clash", "user", "other", "operator-link"],
      ["link-4", "clash", "cio", "disputed", "operator-link"],
    ]);
    const clash = await dry("clash", 3);
    assert.ok(clash.targets[0]?.blockers.includes(code));
    assert.equal(clash.unprovenSavedChoices, 1);
  }));

const dryTo = async (f: Awaited<ReturnType<typeof setup>>, out: string) =>
  assert.equal(
    await runCli([...f.args, "--out", out], f.env, { http: emptyHttp, emit: f.emit }),
    0,
  );

void test("a choice saved while the person is being deleted stops it, and a late save finds no refusal", async () =>
  fixture(async (f) => {
    await savedChoicesTarget(f);
    await seedRefusals(f, [["mine", "mine", "user", "target"]]);
    await seedChoices(f, [["first", "mine"]]);
    const here = async () =>
      (await queryRows(f.db, "SELECT id FROM egghead_User WHERE id='target'")).length;
    // After the plan, and after the last read under the lock.
    const late: [string, (add: () => Promise<unknown>) => CliDependencies][] = [
      ["planned", (add) => ({ beforeTransaction: async () => void (await add()) })],
      ["locked", (add) => ({ beforeMutations: async () => void (await add()) })],
    ];
    await sequence(late, async ([name, when]) => {
      const out = path.join(f.dir, `${name}.json`);
      await dryTo(f, out);
      const { argv } = await f.applyArgs(out);
      const deps = when(() => seedChoices(f, [[name, "mine"]]));
      argv[argv.lastIndexOf("--out") + 1] = path.join(f.dir, `${name}.jsonl`);
      const code = await runCli(argv, f.env, { http: emptyHttp, emit: f.emit, ...deps });
      assert.notEqual(code, 0, name);
      assert.equal(await here(), 1, name);
      assert.deepEqual(await savedProfiles(f), ["first", name].toSorted(), name);
      await f.db.query("DELETE FROM egghead_MarketingSavedChoice WHERE cioId <> 'first'");
    });
    // A delivery that saves as it should: it locks the refusal first, and that waits.
    const writer = await connect(f.env["ERASURE_CB_DATABASE_URL"] ?? "", "read-write");
    try {
      const out = path.join(f.dir, "clean.json");
      await dryTo(f, out);
      const { argv } = await f.applyArgs(out);
      argv[argv.lastIndexOf("--out") + 1] = path.join(f.dir, "clean.jsonl");
      const save = async () => {
        await writer.beginTransaction();
        const refusal = await queryRows(
          writer,
          "SELECT id FROM egghead_MarketingOptOut WHERE id='mine' FOR UPDATE",
        );
        if (refusal.length)
          await writer.query(
            "INSERT INTO egghead_MarketingSavedChoice (cioId,choices,readAt,refusalId) VALUES ('retry','{}',NOW(3),'mine')",
          );
        await writer.commit();
        return refusal.length;
      };
      let saving: Promise<number> | undefined;
      const code = await runCli(argv, f.env, {
        http: emptyHttp,
        emit: f.emit,
        beforeMutations: async () => {
          saving = save();
          await Promise.race([
            saving.then(() => assert.fail("the save did not wait")),
            new Promise((resolve) => setTimeout(resolve, 200)),
          ]);
        },
      });
      assert.equal(code, 0);
      assert.equal(await saving, 0);
    } finally {
      await writer.end();
    }
    assert.equal(await here(), 0);
    assert.deepEqual(await savedProfiles(f), []);
  }));

void test("saved marketing choices without the list, or with an address in them, are never passed over", async () =>
  fixture(async (f) => {
    await savedChoicesTarget(f);
    await seedRefusals(f, [["mine", "mine", "user", "target"]]);
    await seedChoices(f, [["profile", "gone"]], { note: "erase@example.invalid" });
    assert.equal(
      await runCli([...f.args, "--out", f.out], f.env, { http: emptyHttp, emit: f.emit }),
      3,
    );
    assert.ok(
      (await receiptData(f.out)).targets[0]?.blockers.includes(
        "UNMAPPED_PAYLOAD_COLUMN:egghead_MarketingSavedChoice.choices",
      ),
    );
    await f.db.query("DROP TABLE egghead_MarketingOptOut");
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    const without = {
      ...f.env,
      EGGHEAD_MARKETING_HMAC_KEY: undefined,
      EGGHEAD_MARKETING_OPT_OUT: undefined,
    };
    await assert.rejects(
      runCli([...f.args, "--out", path.join(f.dir, "without.json")], without, {
        http: emptyHttp,
        emit: f.emit,
      }),
      (error: unknown) =>
        error instanceof ErasureError && error.code === "MARKETING_LIST_UNAVAILABLE",
    );
  }));
