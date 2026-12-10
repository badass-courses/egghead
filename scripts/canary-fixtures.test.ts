import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { z } from "zod";
import { applyCanary, canaryPlan, canaryTarget, main, readback } from "./canary-fixtures";
import { mysqlConnectionOptionsFromUrl } from "../apps/web/src/db/local-docker";

const run = () => `test-${randomBytes(8).toString("hex")}`;
const env = {
  EGGHEAD_CANARY_DATABASE_URL: "mysql://unused:withheld@127.0.0.1:1/canary_test",
  EGGHEAD_CANARY_TARGET: "127.0.0.1:1/canary_test",
};

await test("explicit dedicated target, run id and --apply are required", async () => {
  assert.throws(() => canaryTarget({ DATABASE_URL: env.EGGHEAD_CANARY_DATABASE_URL }));
  assert.throws(() => canaryTarget({ ...env, EGGHEAD_CANARY_TARGET: "other/test" }));
  assert.throws(() => canaryTarget({ ...env, EGGHEAD_CANARY_DATABASE_URL: "not a url" }));
  assert.throws(() => canaryPlan("unsafe_%"));
  await assert.rejects(main(["create", "--run-id", run()], env), /--apply/);
  await assert.rejects(main(["cleanup", "--run-id", run()], env), /--apply/);
  await assert.rejects(main(["plan", "--apply", "--run-id", run()], env), /Usage/);
  assert.equal(canaryPlan(run()).users.length, 4);
});

await test("default plan succeeds without a reachable database or credentials in output", async () => {
  // Port 1 cannot serve this test: successful plan proves no connection was attempted.
  await main(["--run-id", run()], env);
  const cli = spawnSync("pnpm", ["canary:fixtures", "--run-id", run()], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /sec-test\+eh-erased@qa.ratking.sh/);
  assert.doesNotMatch(cli.stdout + cli.stderr, /withheld|unused/);
});

const rawUrl = process.env["CANARY_MYSQL_TEST_URL"];
await test(
  "native MySQL: plan → create → access readback → refusals → cleanup → zero",
  {
    skip: rawUrl ? false : "set CANARY_MYSQL_TEST_URL to disposable loopback *_test database",
  },
  async () => {
    assert.ok(rawUrl);
    const url = new URL(rawUrl);
    assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "local MySQL only");
    assert.match(url.pathname, /^\/[a-z0-9_]+_test$/);
    const plan = canaryPlan(run());
    const targetEnv = {
      EGGHEAD_CANARY_DATABASE_URL: rawUrl,
      EGGHEAD_CANARY_TARGET: `${url.host}${url.pathname}`,
    };
    // Schema must already have been pushed from apps/web/drizzle.config.ts. Never create a
    // simplified test schema: exercise exactly the installed CourseBuilder table shapes.
    const connection = await mysql.createConnection(mysqlConnectionOptionsFromUrl(rawUrl));
    const foreignId = `qa-foreign-${run()}`;
    const counts = z.array(z.object({ n: z.number() }));
    try {
      await main(["plan", "--run-id", plan.runId], targetEnv);
      assert.deepEqual(await readback(connection, plan, false), {
        egghead_User: 0,
        egghead_Organization: 0,
        egghead_OrganizationMembership: 0,
        egghead_Entitlement: 0,
      });
      const created = await applyCanary(connection, plan, "create");
      assert.deepEqual(created, {
        egghead_User: 4,
        egghead_Organization: 1,
        egghead_OrganizationMembership: 1,
        egghead_Entitlement: 2,
      });
      // readback executes the real evaluate.ts SQL and evaluator for all four users.
      console.log(
        `PASS create/access: ${JSON.stringify(created)}; paid/team granted; nonpayer/erased denied`,
      );
      await assert.rejects(applyCanary(connection, plan, "create"), /already exists/);
      await assert.rejects(
        applyCanary(connection, canaryPlan(run()), "create"),
        /address already exists/,
      );
      console.log("PASS re-run and different-run address collision refused");

      await connection.execute("UPDATE egghead_User SET fields = '{}' WHERE id = ?", [
        plan.id("eh-nonpayer"),
      ]);
      await assert.rejects(applyCanary(connection, plan, "cleanup"), /unmarked/);
      const [intact] = await connection.query(
        "SELECT COUNT(*) AS n FROM egghead_Entitlement WHERE sourceId = ?",
        [plan.runId],
      );
      assert.equal(counts.parse(intact)[0]?.n, 2, "refusal must not partially clean up");
      await connection.execute("UPDATE egghead_User SET fields = ? WHERE id = ?", [
        JSON.stringify(plan.fields),
        plan.id("eh-nonpayer"),
      ]);
      console.log("PASS missing marker refused before any delete");

      // A foreign dependent row must block deletion of its canary parent, not disappear.
      await connection.execute(
        "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,invitedById,role,fields) VALUES (?,?,?,?,'member','{}')",
        [foreignId, plan.id("org"), plan.id("eh-team"), plan.id("eh-team")],
      );
      await assert.rejects(applyCanary(connection, plan, "cleanup"), /foreign/);
      await connection.execute("DELETE FROM egghead_OrganizationMembership WHERE id = ?", [
        foreignId,
      ]);

      // An unrelated row using the fixture domain must survive cleanup byte-for-byte.
      await connection.execute(
        "INSERT INTO egghead_User (id,email,name,role,fields) VALUES (?,?,?,'user','{}')",
        [foreignId, `sec-test+${foreignId}@qa.ratking.sh`, "QA canary foreign untouched"],
      );
      const [before] = await connection.query("SELECT * FROM egghead_User WHERE id = ?", [
        foreignId,
      ]);
      const cleaned = await applyCanary(connection, plan, "cleanup");
      assert.ok(Object.values(cleaned).every((n) => n === 0));
      const [after] = await connection.query("SELECT * FROM egghead_User WHERE id = ?", [
        foreignId,
      ]);
      assert.deepEqual(after, before);
      console.log(`PASS cleanup: ${JSON.stringify(cleaned)}; zero rows; foreign row unchanged`);
      await applyCanary(connection, plan, "cleanup");
      // Real CLI create/cleanup as the operator will run them, including post-apply counts.
      for (const action of ["create", "cleanup"]) {
        const cli = spawnSync(
          "pnpm",
          ["canary:fixtures", action, "--apply", "--run-id", plan.runId],
          {
            encoding: "utf8",
            env: { ...process.env, ...targetEnv },
          },
        );
        assert.equal(cli.status, 0, cli.stdout + cli.stderr);
        assert.match(cli.stdout, new RegExp(`PASS ${action} readback`));
        assert.doesNotMatch(cli.stdout + cli.stderr, /mysql:\/\//);
        console.log(cli.stdout);
      }
    } finally {
      await connection.execute("DELETE FROM egghead_OrganizationMembership WHERE id = ?", [
        foreignId,
      ]);
      await connection.execute("UPDATE egghead_User SET fields = ? WHERE id = ?", [
        JSON.stringify(plan.fields),
        plan.id("eh-nonpayer"),
      ]);
      await applyCanary(connection, plan, "cleanup");
      await connection.execute("DELETE FROM egghead_User WHERE id = ?", [foreignId]);
      await connection.end();
    }
  },
);
