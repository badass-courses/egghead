import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";
import mysql from "mysql2/promise";
import { z } from "zod";
import {
  applyCanary,
  assertCleanupSchema,
  canaryPlan,
  canaryTarget,
  main,
  readback,
} from "./canary-fixtures";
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
  assert.throws(
    () =>
      canaryTarget({
        ...env,
        EGGHEAD_CANARY_DATABASE_URL: "mysql:///canary_test",
        EGGHEAD_CANARY_TARGET: "/canary_test",
      }),
    /hostname/,
  );
  assert.throws(
    () =>
      canaryTarget({
        ...env,
        EGGHEAD_CANARY_DATABASE_URL: "mysql:/canary_test",
        EGGHEAD_CANARY_TARGET: "/canary_test",
      }),
    /hostname/,
  );
  assert.throws(() => canaryPlan("unsafe_%"));
  await assert.rejects(main(["create", "--run-id", run()], env), /--apply/);
  await assert.rejects(main(["cleanup", "--run-id", run()], env), /--apply/);
  await assert.rejects(main(["plan", "--apply", "--run-id", run()], env), /Usage/);
  await assert.rejects(
    main(["create", "--apply", "--purge-fixture-tokens", "--run-id", run()], env),
    /only valid for plan or cleanup/,
  );
  assert.equal(canaryPlan(run()).users.length, 4);
});

await test("offline plan and help need no target; named plan preflights its target", async () => {
  await main(["--run-id", run()], {});
  // A named target now must connect for the read-only metadata guard.
  await assert.rejects(main(["--run-id", run()], env), /ECONNREFUSED/);
  const cli = spawnSync("pnpm", ["canary:fixtures", "--run-id", run()], {
    encoding: "utf8",
    env: {
      ...process.env,
      EGGHEAD_CANARY_DATABASE_URL: undefined,
      EGGHEAD_CANARY_TARGET: undefined,
    },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /sec-test\+eh-erased@qa.ratking.sh/);
  for (const table of ["egghead_Session", "egghead_Account", "egghead_VerificationToken"])
    assert.ok(cli.stdout.includes(table), `offline plan must list ${table}`);
  assert.doesNotMatch(cli.stdout + cli.stderr, /withheld|unused/);
  const help = spawnSync("pnpm", ["canary:fixtures", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /plain user with no grant/);
  assert.match(help.stdout, /--purge-fixture-tokens/);
  assert.match(help.stdout, /no other fixture window is open/);
  assert.match(help.stdout, /only counts as a pass if eh-paid received its link\nin the same run/);
});

async function refusesMetadataRule(rule: string | null) {
  let calls = 0;
  await assert.rejects(
    assertCleanupSchema({
      query: async (sql, values) => {
        calls += 1;
        // A synthetic returned row alone would not catch SQL's NULL filtering:
        // assert the real predicate also selects unknown rules fail-closed.
        assert.ok(sql.includes("COALESCE(DELETE_RULE, '') NOT IN ('RESTRICT','NO ACTION')"));
        assert.deepEqual(values, [
          "egghead_User",
          "egghead_Organization",
          "egghead_OrganizationMembership",
          "egghead_Entitlement",
          "egghead_Session",
          "egghead_Account",
          "egghead_VerificationToken",
        ]);
        return [[{ TABLE_NAME: "qa_foreign_metadata_probe", DELETE_RULE: rule }], []];
      },
    }),
    /foreign keys can modify unowned rows/,
  );
  assert.equal(calls, 1);
}

await test("metadata guard refuses NULL and SET DEFAULT delete rules without a live connection", async () => {
  await refusesMetadataRule(null);
  await refusesMetadataRule("SET DEFAULT");
  console.log(
    "PASS metadata guard: NULL and SET DEFAULT rows both refuse; SQL coalesces unknown rules",
  );
});

const rawUrl = process.env["CANARY_MYSQL_TEST_URL"];
await test(
  "native MySQL: plan → create → access readback → refusals → session/account/token cleanup → zero",
  {
    skip: rawUrl ? false : "set CANARY_MYSQL_TEST_URL to disposable loopback *_test database",
  },
  async (t) => {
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
    const suppressionHmac = createHmac("sha256", randomBytes(32))
      .update("sec-test+eh-erased@qa.ratking.sh")
      .digest("hex");
    try {
      const [existingSuppression] = await connection.query(
        "SHOW TABLES LIKE 'egghead_ErasureSuppression'",
      );
      if (z.array(z.unknown()).parse(existingSuppression).length === 0)
        await connection.query(
          await readFile(new URL("./sql/erasure-suppression.sql", import.meta.url), "utf8"),
        );
      await connection.execute(
        "INSERT INTO egghead_ErasureSuppression(hmac,source) VALUES (?,'qa-native-eh-erased')",
        [suppressionHmac],
      );
      const [suppressionBefore] = await connection.query(
        "SELECT * FROM egghead_ErasureSuppression WHERE hmac = ?",
        [suppressionHmac],
      );
      await main(["plan", "--run-id", plan.runId], targetEnv);
      assert.deepEqual(await readback(connection, plan, false), {
        egghead_User: 0,
        egghead_Organization: 0,
        egghead_OrganizationMembership: 0,
        egghead_Entitlement: 0,
        egghead_Session: 0,
        egghead_Account: 0,
        egghead_VerificationToken: 0,
      });
      // An injected failure after two real successful inserts must roll back every row.
      const execute = mock.method(connection, "execute");
      execute.mock.mockImplementationOnce(async () => {
        const [partial] = await connection.query(
          "SELECT COUNT(*) AS n FROM egghead_User WHERE JSON_UNQUOTE(JSON_EXTRACT(fields, '$.canaryRunId')) = ?",
          [plan.runId],
        );
        assert.equal(counts.parse(partial)[0]?.n, 2);
        throw new Error("injected failure after second insert");
      }, 2);
      try {
        await assert.rejects(applyCanary(connection, plan, "create"), /injected failure/);
        assert.equal(execute.mock.callCount(), 3);
      } finally {
        execute.mock.restore();
      }
      const zero = await readback(connection, plan, false);
      assert.ok(Object.values(zero).every((n) => n === 0));
      assert.deepEqual(await applyCanary(connection, plan, "cleanup"), zero);
      console.log(
        "PASS failure after second insert: rollback zero; same-run cleanup is a clean no-op",
      );

      // Even an empty cascading dependent table makes the conservative cleanup
      // guard refuse. Plan must reveal that and create must write nothing.
      const probeTable = `qa_canary_cascade_${randomBytes(8).toString("hex")}`;
      await connection.query(
        `CREATE TABLE ${probeTable} (userId varchar(255), FOREIGN KEY (userId) REFERENCES egghead_User(id) ON DELETE CASCADE)`,
      );
      try {
        await assert.rejects(
          main(["plan", "--run-id", plan.runId], targetEnv),
          /foreign keys can modify unowned rows/,
        );
        await assert.rejects(
          applyCanary(connection, plan, "create"),
          /foreign keys can modify unowned rows/,
        );
        await assert.rejects(
          applyCanary(connection, plan, "cleanup"),
          /foreign keys can modify unowned rows/,
        );
        assert.deepEqual(await readback(connection, plan, false), zero);
        console.log("PASS cascading FK: named plan/create/cleanup all refuse; zero fixture rows");
      } finally {
        await connection.query(`DROP TABLE ${probeTable}`);
      }
      // SET NULL is also a foreign-row mutation, even though it does not delete
      // that dependent row. Refuse it consistently before any fixture exists.
      const nullProbeTable = `qa_canary_set_null_${randomBytes(8).toString("hex")}`;
      await connection.query(
        `CREATE TABLE ${nullProbeTable} (userId varchar(255), FOREIGN KEY (userId) REFERENCES egghead_User(id) ON DELETE SET NULL)`,
      );
      try {
        await assert.rejects(
          main(["plan", "--run-id", plan.runId], targetEnv),
          /foreign keys can modify unowned rows/,
        );
        await assert.rejects(
          applyCanary(connection, plan, "create"),
          /foreign keys can modify unowned rows/,
        );
        await assert.rejects(
          applyCanary(connection, plan, "cleanup"),
          /foreign keys can modify unowned rows/,
        );
        assert.deepEqual(await readback(connection, plan, false), zero);
        console.log("PASS SET NULL FK: named plan/create/cleanup all refuse; zero fixture rows");
      } finally {
        await connection.query(`DROP TABLE ${nullProbeTable}`);
      }
      const created = await applyCanary(connection, plan, "create");
      assert.deepEqual(created, {
        egghead_User: 4,
        egghead_Organization: 1,
        egghead_OrganizationMembership: 1,
        egghead_Entitlement: 2,
        egghead_Session: 0,
        egghead_Account: 0,
        egghead_VerificationToken: 0,
      });
      // Real sign-in rows have no run marker or cascade; auth ownership follows
      // exact fixture user IDs, or the fixture email for verification tokens.
      await plan.users.reduce(async (previous, user) => {
        await previous;
        await connection.execute(
          "INSERT INTO egghead_Session(sessionToken,userId,expires) VALUES (?,?,?)",
          [user.id, user.id, plan.expiresAt],
        );
        await connection.execute(
          "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES (?,'oauth','qa-native',?)",
          [user.id, user.id],
        );
        await connection.execute(
          "INSERT INTO egghead_VerificationToken(identifier,token,expires) VALUES (?,?,?)",
          [user.email, user.id, plan.expiresAt],
        );
      }, Promise.resolve());
      assert.deepEqual(await readback(connection, plan, true), {
        ...created,
        egghead_Session: 4,
        egghead_Account: 4,
        egghead_VerificationToken: 4,
      });
      const planLog = mock.method(console, "log");
      try {
        await main(["plan", "--run-id", plan.runId], targetEnv);
        const logged = planLog.mock.calls.find(
          (call) =>
            typeof call.arguments[0] === "string" && call.arguments[0].startsWith('{"authRows":'),
        );
        assert.ok(logged);
        z.object({
          authRows: z.object({
            egghead_Session: z.literal(4),
            egghead_Account: z.literal(4),
            egghead_VerificationToken: z.literal(4),
          }),
          verificationTokenPurge: z.object({
            enabled: z.literal(false),
            count: z.literal(4),
            attestation: z.string().regex(/Not supplied/),
          }),
        }).parse(JSON.parse(z.string().parse(logged.arguments[0])));
      } finally {
        planLog.mock.restore();
      }
      // Old-run cleanup must not remove the active run's email-keyed tokens.
      await assert.rejects(main(["plan", "--run-id", run()], targetEnv), /foreign or unmarked/);
      await assert.rejects(
        applyCanary(connection, canaryPlan(run()), "cleanup"),
        /foreign or unmarked/,
      );
      assert.equal((await readback(connection, plan, true))["egghead_VerificationToken"], 4);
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
      await connection.execute("UPDATE egghead_User SET email = ? WHERE id = ?", [
        `drift-${plan.runId}@example.invalid`,
        plan.id("eh-nonpayer"),
      ]);
      await assert.rejects(
        applyCanary(connection, plan, "cleanup"),
        /changed fixture auth identity/,
      );
      await connection.execute("UPDATE egghead_User SET email = ? WHERE id = ?", [
        "sec-test+eh-nonpayer@qa.ratking.sh",
        plan.id("eh-nonpayer"),
      ]);

      // A foreign dependent row must block deletion of its canary parent, not disappear.
      await connection.execute(
        "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,invitedById,role,fields) VALUES (?,?,?,?,'member','{}')",
        [foreignId, plan.id("org"), plan.id("eh-team"), plan.id("eh-team")],
      );
      await assert.rejects(applyCanary(connection, plan, "cleanup"), /foreign/);
      await connection.execute("DELETE FROM egghead_OrganizationMembership WHERE id = ?", [
        foreignId,
      ]);

      assert.equal(
        (await readback(connection, plan, true))["egghead_Session"],
        4,
        "cleanup refusals must leave auth rows intact",
      );
      // An unrelated row using the fixture domain must survive cleanup byte-for-byte.
      await connection.execute(
        "INSERT INTO egghead_User (id,email,name,role,fields) VALUES (?,?,?,'user','{}')",
        [foreignId, `sec-test+${foreignId}@qa.ratking.sh`, "QA canary foreign untouched"],
      );
      const [before] = await connection.query("SELECT * FROM egghead_User WHERE id = ?", [
        foreignId,
      ]);
      await connection.execute(
        "INSERT INTO egghead_Session(sessionToken,userId,expires) VALUES (?,?,?)",
        [foreignId, foreignId, plan.expiresAt],
      );
      await connection.execute(
        "INSERT INTO egghead_Account(userId,type,provider,providerAccountId) VALUES (?,'oauth','qa-native',?)",
        [foreignId, foreignId],
      );
      await connection.execute(
        "INSERT INTO egghead_VerificationToken(identifier,token,expires) VALUES (?,?,?)",
        [`sec-test+${foreignId}@qa.ratking.sh`, foreignId, plan.expiresAt],
      );
      const foreignAuth = async () => {
        const [sessions] = await connection.query(
          "SELECT * FROM egghead_Session WHERE userId = ?",
          [foreignId],
        );
        const [accounts] = await connection.query(
          "SELECT * FROM egghead_Account WHERE userId = ?",
          [foreignId],
        );
        const [tokens] = await connection.query(
          "SELECT * FROM egghead_VerificationToken WHERE identifier = ?",
          [`sec-test+${foreignId}@qa.ratking.sh`],
        );
        return { sessions, accounts, tokens };
      };
      const authBefore = await foreignAuth();
      const peer = canaryPlan(run());
      const sharedEmail = "sec-test+eh-paid@qa.ratking.sh";
      await connection.execute(
        "INSERT INTO egghead_VerificationToken(identifier,token,expires) VALUES (?,?,?)",
        [sharedEmail, peer.id("pending-token"), peer.expiresAt],
      );
      const [allTokensBefore] = await connection.query(
        "SELECT * FROM egghead_VerificationToken ORDER BY identifier,token",
      );
      await t.test(
        "default cleanup refuses fixture and peer tokens without deleting any auth rows",
        async () => {
          await assert.rejects(
            applyCanary(connection, plan, "cleanup"),
            /Unattributed verification tokens/,
          );
          const [tokensAfterRefusal] = await connection.query(
            "SELECT * FROM egghead_VerificationToken ORDER BY identifier,token",
          );
          assert.deepEqual(tokensAfterRefusal, allTokensBefore);
          const held = await readback(connection, plan, true);
          assert.equal(held["egghead_Session"], 4);
          assert.equal(held["egghead_Account"], 4);
          assert.equal(held["egghead_VerificationToken"], 5);
          console.log(
            "PASS default token guard: fixture and peer tokens unchanged; sessions/accounts intact",
          );
        },
      );
      const cleaned = await applyCanary(connection, plan, "cleanup", { purgeFixtureTokens: true });
      assert.equal(cleaned["egghead_Session"], 0);
      assert.equal(cleaned["egghead_Account"], 0);
      assert.equal(cleaned["egghead_VerificationToken"], 0);
      assert.deepEqual(await foreignAuth(), authBefore);
      const [suppressionAfter] = await connection.query(
        "SELECT * FROM egghead_ErasureSuppression WHERE hmac = ?",
        [suppressionHmac],
      );
      assert.deepEqual(suppressionAfter, suppressionBefore);
      console.log(
        "PASS explicit sole-window purge: four sessions, four accounts and five fixture-address tokens reach zero; unrelated auth rows and standing erased suppression unchanged",
      );
      await t.test(
        "userless old run preserves peer token by default; explicit CLI purge is identifier-scoped",
        async () => {
          await connection.execute(
            "INSERT INTO egghead_VerificationToken(identifier,token,expires) VALUES (?,?,?)",
            [sharedEmail, peer.id("later-token"), peer.expiresAt],
          );
          const [beforeRefusal] = await connection.query(
            "SELECT * FROM egghead_VerificationToken ORDER BY identifier,token",
          );
          await assert.rejects(
            main(["cleanup", "--apply", "--run-id", plan.runId], targetEnv),
            /Unattributed verification tokens/,
          );
          const [afterRefusal] = await connection.query(
            "SELECT * FROM egghead_VerificationToken ORDER BY identifier,token",
          );
          assert.deepEqual(afterRefusal, beforeRefusal);
          await assert.rejects(
            readback(connection, plan, false),
            /FAIL readback egghead_VerificationToken: count=1/,
          );
          const loggedPlan = mock.method(console, "log");
          try {
            await main(["plan", "--purge-fixture-tokens", "--run-id", plan.runId], targetEnv);
            const logged = loggedPlan.mock.calls.find(
              (call) =>
                typeof call.arguments[0] === "string" &&
                call.arguments[0].startsWith('{"authRows":'),
            );
            assert.ok(logged);
            z.object({
              verificationTokenPurge: z.object({
                enabled: z.literal(true),
                count: z.literal(1),
                attestation: z.string().regex(/no other fixture window is open/),
              }),
            }).parse(JSON.parse(z.string().parse(logged.arguments[0])));
          } finally {
            loggedPlan.mock.restore();
          }
          await main(
            ["cleanup", "--apply", "--purge-fixture-tokens", "--run-id", plan.runId],
            targetEnv,
          );
          const zeroAfterPurge = await readback(connection, plan, false);
          assert.ok(Object.values(zeroAfterPurge).every((n) => n === 0));
          assert.deepEqual(await foreignAuth(), authBefore);
          console.log(
            "PASS userless old run: peer token survives default refusal; attested CLI purge reaches zero and preserves non-fixture identifier",
          );
        },
      );
      // Detect old-tool leftovers even when their parent user has already gone.
      await connection.execute(
        "INSERT INTO egghead_Session(sessionToken,userId,expires) VALUES (?,?,?)",
        [plan.id("leftover-session"), plan.id("eh-paid"), plan.expiresAt],
      );
      await assert.rejects(
        readback(connection, plan, false),
        /FAIL readback egghead_Session: count=1/,
      );
      const recovered = await applyCanary(connection, plan, "cleanup");
      assert.equal(recovered["egghead_Session"], 0);
      console.log(
        "PASS orphan session: zero-row readback refuses leftover; same-run cleanup removes it",
      );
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
      await applyCanary(connection, plan, "cleanup", { purgeFixtureTokens: true });
      await connection.execute("DELETE FROM egghead_Session WHERE userId = ?", [foreignId]);
      await connection.execute("DELETE FROM egghead_Account WHERE userId = ?", [foreignId]);
      await connection.execute("DELETE FROM egghead_VerificationToken WHERE identifier = ?", [
        `sec-test+${foreignId}@qa.ratking.sh`,
      ]);
      await connection.execute("DELETE FROM egghead_User WHERE id = ?", [foreignId]);
      await connection.execute("DELETE FROM egghead_ErasureSuppression WHERE hmac = ?", [
        suppressionHmac,
      ]);
      await connection.end();
    }
  },
);
