// Explicit destructive rehearsal ONLY on the fixture credential leased below.
// No URL is accepted from argv or printed. Never use live/beta credentials here.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { z } from "zod";
import { parseRailsAccessExport } from "../apps/web/src/access/rails-access-delta";
import {
  newCursor,
  planSha256,
  databaseUserSha256,
} from "../apps/web/src/access/rails-access-delta-plan";
import { captureUndo, rowHash } from "../apps/web/src/access/rails-access-delta-rollback";
import { checkUndo, undoImport } from "../apps/web/src/access/rails-access-delta-undo";
import { applyDeltaOps } from "../apps/web/src/access/rails-access-delta-store";
import { analyzeDatabase } from "./access-delta-run";
import {
  FIXTURE_TABLES,
  julyCourseBuilder,
  novemberExportText,
  NOW_ISO,
} from "./access-delta.fixtures";

async function main() {
  const leased = await promisify(execFile)(
    path.join(homedir(), ".local/bin/secrets"),
    ["--no-update-check", "lease", "egghead-cb::fixture_admin_url", "--ttl", "2h"],
    { encoding: "utf8" },
  );
  const url = new URL(leased.stdout.trim());
  url.searchParams.delete("sslaccept");
  assert.ok(url.hostname.endsWith(".connect.psdb.cloud"), "fixture must be PlanetScale");
  const options = {
    host: url.hostname,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" },
  };
  if (!process.argv.includes("--suite-only")) {
    process.env["DATABASE_URL"] = url.toString();
    process.env["EGGHEAD_RUNTIME"] = "production";
    process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = "synthetic-access-fixture-key";
    const { getEggheadMysqlPool } = await import("../apps/web/src/db/local-docker");
    const pool = getEggheadMysqlPool();
    const db = (await import("../apps/web/src/db/adapter")).getEggheadDatabase();
    const out = path.join(
      homedir(),
      ".local/state/egghead-access-delta",
      `fixture-proof-${Date.now()}`,
    );
    await mkdir(out, { recursive: true, mode: 0o700 });
    try {
      const [triggers] = await pool.query(
        "SELECT TRIGGER_NAME, EVENT_MANIPULATION, EVENT_OBJECT_TABLE, ACTION_STATEMENT FROM information_schema.triggers WHERE TRIGGER_SCHEMA = DATABASE()",
      );
      assert.ok(Array.isArray(triggers));
      assert.equal(triggers.length, 0, "fixture has DB triggers; stop before seeding");
      console.log("DB triggers: 0 (information_schema.triggers, current fixture database)");
      await Promise.all(
        FIXTURE_TABLES.map(async (table) => {
          const [rows] = await pool.query(`SELECT COUNT(*) AS n FROM \`${table}\``);
          const counts = z.array(z.object({ n: z.number() })).parse(rows);
          assert.equal(counts[0]?.n, 0, "fixture must start empty; never clear unknown rows");
        }),
      );
      const seed = julyCourseBuilder();
      await Promise.all(
        seed.users.map((user) =>
          pool.query("INSERT INTO egghead_User (id,email,name,role,fields) VALUES (?,?,?,?,?)", [
            user.id,
            user.email,
            user.name,
            user.role,
            JSON.stringify(user.fields),
          ]),
        ),
      );
      await Promise.all(
        seed.organizations.map((org) =>
          pool.query("INSERT INTO egghead_Organization (id,name,fields) VALUES (?,?,?)", [
            org.id,
            org.name,
            JSON.stringify(org.fields),
          ]),
        ),
      );
      await Promise.all(
        seed.memberships.map((member) =>
          pool.query(
            "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,invitedById,role,fields) VALUES (?,?,?,?,?,?)",
            [
              member.id,
              member.organizationId,
              member.userId,
              member.invitedById,
              member.role,
              JSON.stringify(member.fields),
            ],
          ),
        ),
      );
      await Promise.all(
        seed.entitlements.map((row) =>
          pool.query(
            "INSERT INTO egghead_Entitlement (id,entitlementType,userId,organizationId,organizationMembershipId,sourceType,sourceId,metadata,expiresAt,deletedAt) VALUES (?,?,?,?,?,?,?,?,?,?)",
            [
              row.id,
              row.entitlementType,
              row.userId,
              row.organizationId,
              row.organizationMembershipId,
              row.sourceType,
              row.sourceId,
              JSON.stringify(row.metadata),
              row.expiresAt ? new Date(row.expiresAt) : null,
              row.deletedAt ? new Date(row.deletedAt) : null,
            ],
          ),
        ),
      );
      const snapshot = async () => {
        const result: Record<string, unknown> = {};
        await Promise.all(
          FIXTURE_TABLES.map(async (table) => {
            // The first column is the key in all of them.
            const [rows] = await pool.query(`SELECT * FROM \`${table}\` ORDER BY 1`);
            result[table] = rows;
          }),
        );
        return result;
      };
      const before = await snapshot();
      const rails = parseRailsAccessExport(novemberExportText());
      const analysis = await analyzeDatabase(db, rails, Date.parse(NOW_ISO), {
        pageSize: 3,
        chunkSize: 2,
        concurrency: 1,
        consistent: false,
      });
      let undoRows = await captureUndo(db, analysis.plan.ops);
      const plan = {
        exportSha256: rails.sha256,
        database: options.database,
        planSha256: planSha256(analysis.plan.ops),
        ops: analysis.plan.ops,
      };
      const apply = () =>
        applyDeltaOps(db, plan.ops, newCursor(plan, NOW_ISO), {
          batchSize: 5,
          undoRows,
          now: () => new Date(NOW_ISO),
          saveCursor: async (cursor) => {
            await writeFile(path.join(out, "cursor.json"), JSON.stringify(cursor), { mode: 0o600 });
          },
        });
      const cursor = await apply();
      assert.ok(cursor.complete);
      assert.ok(cursor.undoRows);
      console.log(`Seed/apply: ${cursor.appliedOps} ops, ${cursor.undoRows.length} touched rows`);
      const afterApplyRows = await snapshot();
      const afterApply = rowHash(afterApplyRows);
      const review = await checkUndo(db, cursor.undoRows, { ops: plan.ops });
      assert.deepEqual([review.refused, review.left, review.kept], [[], [], []]);
      assert.equal(rowHash(await snapshot()), afterApply, "dry run stable");
      // A row somebody edits while the undo runs stays as it is, and the rest goes on.
      const grants = cursor.undoRows.filter((row) => row.table === "egghead_Entitlement");
      const raced = grants.at(-1);
      assert.ok(raced);
      const [found] = await pool.query("SELECT sourceId FROM egghead_Entitlement WHERE id = ?", [
        raced.id,
      ]);
      const [source] = z.array(z.object({ sourceId: z.string() })).parse(found);
      assert.ok(source);
      const edit = (sourceId: string) =>
        pool.query("UPDATE egghead_Entitlement SET sourceId = ? WHERE id = ?", [
          sourceId,
          raced.id,
        ]);
      const nothingLeft = { close: 0, give: 0, swap: 0, rest: 0, remove: 0 };
      const passed = await undoImport(db, cursor.undoRows, {
        ops: plan.ops,
        batchSize: 5,
        onProgress: async ({ batches }) => {
          if (batches.length === 1) await edit("raced-fixture");
        },
      });
      assert.deepEqual(passed.start.left, []);
      assert.deepEqual(passed.end?.open, nothingLeft);
      assert.equal(passed.end.left.find(({ id }) => id === raced.id)?.reason, "changed");
      const [kept] = await pool.query("SELECT sourceId FROM egghead_Entitlement WHERE id = ?", [
        raced.id,
      ]);
      assert.deepEqual(kept, [{ sourceId: "raced-fixture" }], "the edit stays");
      // Only this rehearsal may put its own edit back.
      await edit(source.sourceId);
      const undone = await undoImport(db, cursor.undoRows, { ops: plan.ops });
      assert.ok(undone.end);
      assert.deepEqual(undone.end.open, nothingLeft);
      assert.deepEqual([undone.end.refused, undone.end.left, undone.end.kept], [[], [], []]);
      const created = new Set(
        cursor.undoRows.filter((row) => row.before === null).map((row) => row.id),
      );
      const ids = z.array(z.object({ id: z.unknown() }).passthrough());
      const left = Object.entries(await snapshot()).map(([table, rows]) => [
        table,
        ids.parse(rows).filter((row) => !created.has(String(row.id))),
      ]);
      assert.equal(
        rowHash(Object.fromEntries(left)),
        rowHash(before),
        "every row that was there matches the seed",
      );
      console.log(
        `Undo: ${passed.progress.batches.length} batches, longest ${Math.max(...passed.progress.batches.map(({ ms }) => ms))} ms; ` +
          `${undone.end.stay.length} people and teams stay; a raced edit was left alone`,
      );
      // The plan would create those people again, so the next import has a plan of its own.
      const again = await analyzeDatabase(db, rails, Date.parse(NOW_ISO), {
        pageSize: 3,
        chunkSize: 2,
        concurrency: 1,
        consistent: false,
      });
      plan.ops = again.plan.ops;
      plan.planSha256 = planSha256(again.plan.ops);
      undoRows = await captureUndo(db, again.plan.ops);
      const second = await apply();
      assert.ok(second.complete);
      console.log(`Apply again: ${second.appliedOps} ops; PASS`);
      console.log(`Private fixture artifacts: ${out}`);
    } finally {
      await pool.end();
    }
  }
  // Existing suite is destructive only on this exact, in-process leased user.
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--test",
        "scripts/access-delta.test.ts",
        "scripts/access-delta-topup.test.ts",
      ],
      {
        env: {
          ...process.env,
          ACCESS_DELTA_MYSQL_URL: url.toString(),
          ACCESS_DELTA_MYSQL_FIXTURE_USER_SHA256: databaseUserSha256(options.user),
          TSX_TSCONFIG_PATH: "apps/web/tsconfig.json",
          TZ: "UTC",
        },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    child.on("error", reject);
    child.on("close", resolve);
  });
  assert.equal(code, 0, "existing MySQL suite must pass");
}
main().catch((error: unknown) => {
  console.error(
    "Fixture proof failed (credentials redacted)",
    error instanceof assert.AssertionError
      ? error.message
      : error instanceof Error
        ? error.name
        : "unknown error",
  );
  process.exitCode = 1;
});
