import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, readFile, writeFile, readdir, mkdir, stat, unlink } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import mysql from "mysql2/promise";
import { bridgeTarget, bridgeRows } from "../apps/web/src/access/access-bridge-mysql";
import {
  sequenceBridge,
  bridgeHash,
  canonicalBridge,
} from "../apps/web/src/access/access-bridge-model";
import { runReturnedPayerLift as invokeOperator } from "./returned-payer-lift";
import { fixture, capture } from "./returned-payer-proof.test";
import { parseLiftPlan, parseReturnedProof } from "../apps/web/src/access/returned-payer-lift";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { FIXTURE_DDL } from "./access-delta.fixtures";
import { appendSuppressionHashes } from "./erasure-suppression-load";

const sourceCanaries = {
  ownerId: 7143001,
  returnedId: 8254003,
  contactId: 9365007,
  accountId: 6476009,
  adjacentReturnedId: 5739001,
  normalisedAddress: "returned.canary.48217@example.invalid",
  hmacInput: "  Returned.Canary.48217@Example.Invalid  ",
  cbAccount: "cb-private-account-canary",
  heldRailsId: 4682009,
  heldEmail: "held.canary.4682009@example.invalid",
  heldStripeId: "cus_held_private_canary_4682009",
};
function assertPrivateOutput(bytes: string) {
  assert.equal(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(bytes), false, "Email in output");
  for (const [label, canary] of Object.entries(sourceCanaries))
    assert.equal(bytes.includes(String(canary)), false, `Private source ${label} in output`);
  assert.equal(bytes.includes("Sensitive Person"), false);
  assert.equal(bytes.includes("raw-provenance-canary"), false);
}
const raw = process.env["RETURNED_LIFT_MYSQL_URL"];
if (!raw) throw new Error("RETURNED_LIFT_MYSQL_URL must name a fresh disposable test schema");
const guarded = bridgeTarget(raw, "root", "root");
const schema = guarded.url.pathname.slice(1);
if (!guarded.local || !/^returned_lift_[a-z0-9_]+_test$/.test(schema))
  throw new Error("CLI physical suite refuses nonlocal or non-test schemas");
await test("actual operator CLI: reader-only custody, frozen hash, real Ruby fresh proof, lift, retry", async (t) => {
  const db = await mysql.createConnection({
    host: guarded.url.hostname,
    port: Number(guarded.url.port),
    user: "root",
    // Keep the URL's password: CI's root has one (root:root); a local root may not.
    password: decodeURIComponent(guarded.url.password),
    timezone: "Z",
    dateStrings: true,
  });
  const previous = new Map<string, string | undefined>();
  const readerUser = `lift_reader_${Date.now()}`;
  const errorStreams: string[] = [];
  const operatorResults: string[] = [];
  const runReturnedPayerLift = async (argv: string[]) => {
    const result = await invokeOperator(argv);
    operatorResults.push(canonicalBridge(result));
    return result;
  };
  const rejectedErrors: { label: string; message: string; stack: string }[] = [];
  const streamInventory: string[] = [];
  const captureRejected = (label: string, error: unknown) => {
    assert.ok(error instanceof Error);
    rejectedErrors.push({ label, message: error.message, stack: error.stack ?? "" });
  };
  const rejectExpected = async (
    label: string,
    action: Promise<unknown>,
    matcher?: RegExp | ((error: unknown) => boolean),
  ) => {
    await assert.rejects(action, (error: unknown) => {
      captureRejected(label, error);
      if (matcher instanceof RegExp) {
        assert.ok(error instanceof Error);
        assert.match(error.message, matcher);
      } else if (matcher) return matcher(error);
      return true;
    });
  };
  try {
    await db.execute(`CREATE DATABASE \`${schema}\``);
    await db.changeUser({ database: schema });
    await sequenceBridge(FIXTURE_DDL, (ddl) => db.execute(ddl));
    const ddl = await readFile(new URL("./sql/returned-payer-lift.sql", import.meta.url), "utf8");
    await db.execute(ddl.slice(ddl.indexOf("CREATE TABLE egghead_ErasureSuppressionAudit")));
    const f = await fixture({ ...sourceCanaries, email: sourceCanaries.normalisedAddress });
    const binding = f.rows.optouts[0];
    assert.ok(binding);
    binding.email = sourceCanaries.hmacInput;
    await db.execute("INSERT INTO egghead_User (id,email,fields) VALUES (?,?,?)", [
      sourceCanaries.cbAccount,
      sourceCanaries.normalisedAddress,
      JSON.stringify({ legacyRailsUserId: String(sourceCanaries.returnedId) }),
    ]);
    await db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,?,'2026-01-01')",
      [f.hash, "Sensitive Person payer@example.invalid raw-provenance-canary"],
    );
    const captured = await capture(f.rows, f.hash);
    const inputDir = join(captured.fixturePaths.data, "..");
    const dir = join(inputDir, "operator-output");
    await mkdir(dir, { mode: 0o700 });
    const candidatePath = join(dir, "operator-candidates.json");
    const proofPath = join(inputDir, "operator-proof.json");
    const planPath = join(dir, "operator-plan.json");
    const heldPath = join(dir, "operator-held.json");
    const reader = join(inputDir, "source-reader.cjs");
    await writeFile(proofPath, captured.stdout, { mode: 0o600 });
    const runner = fileURLToPath(
      new URL("./fixtures/erasure-cb/returned-proof-runner.rb", import.meta.url),
    );
    const source = fileURLToPath(new URL("./rails-returned-payer-proof.rb", import.meta.url));
    await writeFile(
      reader,
      `#!/usr/bin/env node\nconst {spawnSync}=require('node:child_process');\nif(process.env.RETURNED_LIFT_DATABASE_URL){process.stderr.write('target capability leaked');process.exit(1)}\nconst r=spawnSync(${JSON.stringify(process.env["RUBY_BIN"] ?? "ruby")},${JSON.stringify([runner, source])},{env:process.env,encoding:'utf8'});process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');process.exit(r.status??1);\n`,
      { mode: 0o700 },
    );
    const env = {
      RETURNED_LIFT_DATABASE_URL: raw,
      RETURNED_LIFT_READER_USERNAME: "root",
      RETURNED_LIFT_WRITER_USERNAME: "root",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-returned-proof-key",
      ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-returned-proof-key",
      RETURNED_PROOF_FIXTURE: captured.fixturePaths.data,
      RETURNED_PROOF_TRACE: captured.fixturePaths.trace,
      RETURNED_LIFT_CANDIDATES_FILE: candidatePath,
    };
    for (const [name, value] of Object.entries(env)) {
      previous.set(name, process.env[name]);
      process.env[name] = value;
    }
    await db.query(`CREATE USER '${readerUser}'@'%' IDENTIFIED BY 'synthetic'`);
    await db.query(`GRANT SELECT ON \`${schema}\`.* TO '${readerUser}'@'%'`);
    const readEnv = {
      RETURNED_LIFT_DATABASE_URL: `mysql://${readerUser}:synthetic@127.0.0.1:${guarded.url.port}/${schema}`,
      RETURNED_LIFT_READER_USERNAME: readerUser,
    };
    const hashes = join(inputDir, "confirmed-hashes.txt");
    await writeFile(hashes, `${f.hash}\n`, { mode: 0o600 });
    const checkProcess = async (
      path: string,
      expected: number,
      override: Record<string, string> = {},
    ) => {
      const ledgerBeforeCheck = canonicalBridge(
        await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
      );
      const auditBeforeCheck = canonicalBridge(
        await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
      );
      let status = 0;
      let stdout = "";
      let stderr = "";
      try {
        const result = await promisify(execFile)(
          "pnpm",
          ["--silent", "erasure:lift-check", "--hashes", path],
          { env: { ...process.env, ...readEnv, ...override } },
        );
        stdout = result.stdout;
        stderr = result.stderr;
      } catch (error) {
        captureRejected(
          `lift-check-${expected === 2 ? "active" : override["RETURNED_LIFT_DATABASE_URL"] ? "db-error" : "parse-error"}`,
          error,
        );
        assert.ok(error instanceof Error);
        const code: unknown = Reflect.get(error, "code");
        assert.equal(typeof code, "number");
        status = Number(code);
        stdout = String(Reflect.get(error, "stdout"));
        stderr = String(Reflect.get(error, "stderr"));
      }
      streamInventory.push(
        `lift-check-${expected === 0 ? "clear" : expected === 2 ? "active" : override["RETURNED_LIFT_DATABASE_URL"] ? "db-error" : "parse-error"}:stdout`,
        `lift-check-${expected === 0 ? "clear" : expected === 2 ? "active" : override["RETURNED_LIFT_DATABASE_URL"] ? "db-error" : "parse-error"}:stderr`,
      );
      errorStreams.push(stdout, stderr);
      assert.equal(status, expected);
      assert.equal(
        canonicalBridge(
          await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
        ),
        ledgerBeforeCheck,
      );
      assert.equal(
        canonicalBridge(
          await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
        ),
        auditBeforeCheck,
      );
      if (expected === 1) {
        assert.equal(stdout, "");
        assert.equal(stderr.includes("RETURNED_LIFT_FAILED"), true);
      } else
        assert.deepEqual(JSON.parse(stdout), {
          command: "lift-check",
          dryRun: true,
          checked: 1,
          present: 1,
          activeLifts: expected === 2 ? 1 : 0,
          missing: 0,
          nextCommand: expected === 2 ? "pnpm erasure:rearm" : null,
          readFirst:
            expected === 2 ? "docs/runbooks/returned-payer-lift.md#a-first-account-here" : null,
        });
    };
    await t.test(
      "lift-check exit 0 and DB/parse exit 1 use SELECT-only credentials and never write",
      async () => {
        const before = canonicalBridge(
          await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
        );
        await checkProcess(hashes, 0);
        await checkProcess(hashes, 1, {
          RETURNED_LIFT_DATABASE_URL: `${readEnv.RETURNED_LIFT_DATABASE_URL}_missing`,
        });
        const malformed = join(inputDir, "malformed-hashes.txt");
        await writeFile(malformed, "Sensitive Person payer@example.invalid\n", { mode: 0o600 });
        await checkProcess(malformed, 1);
        const readonly = await mysql.createConnection({
          host: "127.0.0.1",
          port: Number(guarded.url.port),
          user: readerUser,
          password: "synthetic",
          database: schema,
        });
        try {
          await rejectExpected(
            "readonly-write-denied",
            readonly.execute("UPDATE egghead_ErasureSuppression SET liftedAt=NULL"),
          );
        } finally {
          await readonly.end();
        }
        assert.equal(
          canonicalBridge(
            await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
          ),
          before,
        );
        assert.equal(
          (await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit")).length,
          0,
        );
      },
    );
    await t.test(
      "non-empty held CLI output uses only HMAC and an opaque CB reference",
      async () => {
        const heldHash = await suppressionHmac(
          sourceCanaries.heldEmail,
          env.EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY,
        );
        const proof = parseReturnedProof(captured.stdout);
        const first = proof.subjects[0];
        const live = first?.liveUsers[0];
        assert.ok(first && live);
        const mixedProofPath = join(inputDir, "mixed-held-proof.json");
        const mixedHeldPath = join(dir, "nonempty-held.json");
        const receiptPath = join(dir, "nonempty-held-receipt.json");
        await db.execute("INSERT INTO egghead_User (id,email,fields) VALUES (?,?,?)", [
          "cb-held-opaque-ref",
          sourceCanaries.heldEmail,
          JSON.stringify({
            legacyRailsUserId: String(sourceCanaries.heldRailsId),
            stripeCustomerId: sourceCanaries.heldStripeId,
          }),
        ]);
        await db.execute("INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,?)", [
          heldHash,
          "synthetic-held",
        ]);
        await writeFile(
          mixedProofPath,
          `${canonicalBridge({
            ...proof,
            subjects: [
              ...proof.subjects,
              {
                ...first,
                hmac: heldHash,
                liveUsers: [
                  {
                    ...live,
                    railsUserId: String(sourceCanaries.heldRailsId),
                    identityHmac: heldHash,
                  },
                ],
                bindings: [],
              },
            ],
          })}\n`,
          { mode: 0o600 },
        );
        try {
          const { stdout, stderr } = await promisify(execFile)(
            "pnpm",
            [
              "--silent",
              "returned:lift",
              "--proof",
              mixedProofPath,
              "--plan",
              planPath,
              "--held",
              mixedHeldPath,
            ],
            { env: process.env },
          );
          streamInventory.push("nonempty-held:stdout", "nonempty-held:stderr");
          errorStreams.push(stdout, stderr);
          assertPrivateOutput(stdout);
          assertPrivateOutput(stderr);
          await writeFile(receiptPath, stdout, { mode: 0o600 });
          const heldBytes = await readFile(mixedHeldPath, "utf8");
          assertPrivateOutput(heldBytes);
          assert.deepEqual(JSON.parse(heldBytes), [
            {
              hmac: heldHash,
              userId: "cb-held-opaque-ref",
              paid: first.paid,
              kind: "unproven",
              reason: "missing_owner_link",
            },
          ]);
          const result: unknown = JSON.parse(stdout);
          assert.ok(typeof result === "object" && result !== null);
          assert.deepEqual(Reflect.get(result, "currentPayers"), {
            listed: 2,
            planned: 1,
            held: 1,
            alreadyLifted: 0,
          });
          operatorResults.push(canonicalBridge(result));
          assert.equal(
            parseLiftPlan(
              await readFile(planPath, "utf8"),
              bridgeHash(await readFile(planPath, "utf8")),
            ).ops.length,
            1,
          );
        } finally {
          // Only this subtest's approved plan is removed; subsequent workflow creates its own.
          await unlink(planPath);
          await db.execute("DELETE FROM egghead_User WHERE id=?", ["cb-held-opaque-ref"]);
          await db.execute("DELETE FROM egghead_ErasureSuppression WHERE hmac=?", [heldHash]);
        }
      },
    );
    await runReturnedPayerLift(["--command", "candidates", "--candidates", candidatePath]);
    const report = await runReturnedPayerLift([
      "--proof",
      proofPath,
      "--plan",
      planPath,
      "--held",
      heldPath,
    ]);
    assert.equal("currentPayers" in report && report.currentPayers?.planned, 1);
    const hash = bridgeHash(await readFile(planPath, "utf8"));
    const base = ["--command", "apply", "--plan", planPath, "--hash", hash];
    await t.test(
      "every reachable dispatcher refusal is captured without changing ledger or audit",
      async () => {
        const state = () =>
          Promise.all([
            bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
            bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
          ]).then(canonicalBridge);
        const before = await state();
        const empty = join(inputDir, "empty-hashes.txt");
        await writeFile(empty, "", { mode: 0o600 });
        const driftPath = join(inputDir, "drift-input-plan.json");
        const driftText = `${canonicalBridge({ ...parseLiftPlan(await readFile(planPath, "utf8"), hash), target: "f".repeat(64) })}\n`;
        await writeFile(driftPath, driftText, { mode: 0o600 });
        const diagnosticReader = join(inputDir, "diagnostic-reader.cjs");
        const failedReader = join(inputDir, "failed-reader.cjs");
        await writeFile(
          diagnosticReader,
          "#!/usr/bin/env node\nprocess.stderr.write('unexpected diagnostic');\n",
          { mode: 0o700 },
        );
        await writeFile(
          failedReader,
          `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(sourceCanaries.normalisedAddress)}); process.exit(1);\n`,
          { mode: 0o700 },
        );
        const planning = ["--proof", proofPath, "--plan", planPath, "--held", heldPath];
        const cases: { label: string; argv: string[]; missing?: string; match: RegExp }[] = [
          {
            label: "nonregular-proof",
            argv: ["--proof", inputDir, "--plan", planPath, "--held", heldPath],
            match: /private regular file/,
          },
          { label: "unknown-command", argv: ["--command", "unknown"], match: /Invalid/ },
          { label: "unknown-option", argv: ["--unknown"], match: /Unknown option/ },
          {
            label: "apply-nonwrite-command",
            argv: ["--command", "candidates", "--apply"],
            match: /write command/,
          },
          ...[
            "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
            "RETURNED_LIFT_DATABASE_URL",
            "RETURNED_LIFT_READER_USERNAME",
            "RETURNED_LIFT_WRITER_USERNAME",
          ].map((name) => ({
            label: `missing-env-${name}`,
            argv: planning,
            missing: name,
            match: /required input/,
          })),
          {
            label: "missing-apply-plan",
            argv: ["--command", "apply", "--hash", hash],
            match: /required input/,
          },
          {
            label: "missing-apply-hash",
            argv: ["--command", "apply", "--plan", planPath],
            match: /required input/,
          },
          {
            label: "missing-plan-proof",
            argv: ["--plan", planPath, "--held", heldPath],
            match: /required input/,
          },
          {
            label: "missing-plan-output",
            argv: ["--proof", proofPath, "--held", heldPath],
            match: /required input/,
          },
          {
            label: "missing-held-output",
            argv: ["--proof", proofPath, "--plan", planPath],
            match: /required input/,
          },
          {
            label: "missing-candidates-output",
            argv: ["--command", "candidates"],
            match: /required input/,
          },
          {
            label: "missing-members-proof",
            argv: ["--command", "members", "--members", join(inputDir, "refused-members.json")],
            match: /required input/,
          },
          {
            label: "missing-members-output",
            argv: ["--command", "members", "--proof", proofPath],
            match: /required input/,
          },
          {
            label: "members-is-read-only",
            argv: ["--command", "members", "--apply"],
            match: /write command/,
          },
          {
            label: "empty-lift-check",
            argv: ["--command", "lift-check", "--hashes", empty],
            match: /Empty lift check/,
          },
          {
            label: "target-drift",
            argv: ["--command", "apply", "--plan", driftPath, "--hash", bridgeHash(driftText)],
            match: /target drift/,
          },
          {
            label: "empty-flag",
            argv: [...planning, "--approved", "", "--approvals", ""],
            match: /--approved is empty/,
          },
          ...["--open", "--pending", "--pending-reader"].map((flag) => ({
            label: `unused${flag}`,
            argv: [...base, flag, proofPath],
            match: /didn't check for deletion requests/,
          })),
          {
            label: "relative-proof-reader",
            argv: [
              ...base,
              "--apply",
              "--proof-reader",
              "relative.cjs",
              "--receipt",
              join(dir, "relative-refused.json"),
            ],
            match: /absolute path/,
          },
          {
            label: "proof-reader-diagnostics",
            argv: [
              ...base,
              "--apply",
              "--proof-reader",
              diagnosticReader,
              "--receipt",
              join(dir, "diagnostics-refused.json"),
            ],
            match: /unexpected diagnostics/,
          },
          {
            label: "proof-reader-failure",
            argv: [
              ...base,
              "--apply",
              "--proof-reader",
              failedReader,
              "--receipt",
              join(dir, "source-failure-refused.json"),
            ],
            match: /proof reader unavailable/,
          },
        ];
        await sequenceBridge(cases, async (entry) => {
          const previousValue = entry.missing ? process.env[entry.missing] : undefined;
          if (entry.missing) delete process.env[entry.missing];
          try {
            await rejectExpected(entry.label, runReturnedPayerLift(entry.argv), entry.match);
          } finally {
            if (entry.missing) {
              if (previousValue === undefined) delete process.env[entry.missing];
              else process.env[entry.missing] = previousValue;
            }
          }
          assert.equal(await state(), before);
        });
      },
    );
    await t.test(
      "dry run and bad hash cannot lift; missing receipt refuses before writes",
      async () => {
        assert.equal((await runReturnedPayerLift(base)).dryRun, true);
        await rejectExpected(
          "bad-hash-preflight",
          runReturnedPayerLift([...base, "--hash", "f".repeat(64), "--apply"]),
        );
        await rejectExpected(
          "missing-receipt",
          runReturnedPayerLift([...base, "--apply", "--proof-reader", reader]),
        );
        assert.equal(
          (await bridgeRows(db, "SELECT liftedAt FROM egghead_ErasureSuppression"))[0]?.[
            "liftedAt"
          ],
          null,
        );
        assert.equal(
          (await bridgeRows(db, "SELECT id FROM egghead_ErasureSuppressionAudit")).length,
          0,
        );
      },
    );
    await t.test(
      "bad hash is the sole invalid field of a complete writer invocation and changes no ledger or audit row",
      async () => {
        const before = canonicalBridge(
          await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
        );
        const audits = canonicalBridge(
          await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
        );
        await rejectExpected(
          "bad-hash-complete-writer",
          runReturnedPayerLift([
            ...base.map((value) => (value === hash ? "f".repeat(64) : value)),
            "--apply",
            "--proof-reader",
            reader,
            "--receipt",
            join(dir, "bad-hash-receipt.json"),
          ]),
          /hash mismatch/,
        );
        assert.equal(
          canonicalBridge(
            await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
          ),
          before,
        );
        assert.equal(
          canonicalBridge(
            await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
          ),
          audits,
        );
      },
    );
    await t.test("world-readable proof and overwriting custody files refuse", async () => {
      await chmod(proofPath, 0o644);
      await rejectExpected(
        "world-readable-proof",
        runReturnedPayerLift([
          "--proof",
          proofPath,
          "--plan",
          join(dir, "bad-plan.json"),
          "--held",
          join(dir, "bad-held.json"),
        ]),
      );
      await chmod(proofPath, 0o600);
      await rejectExpected(
        "overwrite-plan",
        runReturnedPayerLift(["--proof", proofPath, "--plan", planPath, "--held", heldPath]),
      );
    });
    await t.test(
      "genuinely fresh source child lifts once; repeat returns an audited no-op",
      async () => {
        const first = await runReturnedPayerLift([
          ...base,
          "--apply",
          "--proof-reader",
          reader,
          "--receipt",
          join(dir, "applied.json"),
        ]);
        assert.equal("lifted" in first && first.lifted, 1);
        assert.equal(
          (await bridgeRows(db, "SELECT id FROM egghead_ErasureSuppressionAudit")).length,
          1,
        );
        const second = await runReturnedPayerLift([
          ...base,
          "--apply",
          "--proof-reader",
          reader,
          "--receipt",
          join(dir, "repeated.json"),
        ]);
        assert.equal("alreadyApplied" in second && second.alreadyApplied, 1);
        assert.equal(
          (await bridgeRows(db, "SELECT hmac FROM egghead_ErasureSuppression")).length,
          1,
        );
        assert.equal((await bridgeRows(db, "SELECT id FROM egghead_Entitlement")).length, 0);
        assert.equal((await bridgeRows(db, "SELECT id FROM egghead_User")).length, 1);
        assert.equal(JSON.stringify(first).includes(f.hash), false);
        assert.equal(JSON.stringify(first).includes("payer@example.invalid"), false);
      },
    );
    await t.test(
      "members: a SELECT-only login writes a private list of ids and shows only counts",
      async () => {
        const state = () =>
          Promise.all([
            bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
            bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
          ]).then(canonicalBridge);
        const before = await state();
        const membersPath = join(inputDir, "lift-members.json");
        const run = (
          path: string,
          override: Record<string, string> = {},
          proof = proofPath,
          age = ["--max-age-seconds", "7200"],
        ) =>
          promisify(execFile)(
            "pnpm",
            [
              "--silent",
              "returned:lift",
              "--command",
              "members",
              "--proof",
              proof,
              "--members",
              path,
              ...age,
            ],
            { env: { ...process.env, ...readEnv, ...override } },
          );
        const { stdout, stderr } = await run(membersPath);
        streamInventory.push("members:stdout", "members:stderr");
        errorStreams.push(stdout, stderr);
        assert.deepEqual(JSON.parse(stdout), {
          command: "members",
          dryRun: true,
          membersRead: 1,
          lifted: 1,
          withoutMemberAtAddress: 0,
          withoutRailsAccount: 0,
          withSeveralRailsAccounts: 0,
        });
        const text = await readFile(membersPath, "utf8");
        const returned = String(sourceCanaries.returnedId);
        const proofSha256 = bridgeHash(await readFile(proofPath, "utf8"));
        const [stored] = await bridgeRows(db, "SELECT liftedAt FROM egghead_ErasureSuppression");
        const liftedAt = new Date(`${String(stored?.["liftedAt"])}Z`).toISOString();
        assert.deepEqual(JSON.parse(text), {
          format: "egghead-lift-members/v1",
          proofSha256,
          capturedAt: parseReturnedProof(captured.stdout).capturedAt,
          rows: [
            {
              row: 1,
              liftedAt,
              fromSignIn: false,
              liftRailsUserId: returned,
              members: [{ id: sourceCanaries.cbAccount, railsUserId: returned }],
              railsUserIds: [returned],
            },
          ],
        });
        // The proof file's own fingerprint is the only hash in it.
        assert.doesNotMatch(text.replace(proofSha256, ""), /@|[0-9a-f]{64}/);
        assert.equal((await stat(membersPath)).mode & 0o777, 0o600);
        const refusedPath = join(inputDir, "wrong-key-members.json");
        await rejectExpected(
          "members-wrong-key",
          run(refusedPath, { EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "another-synthetic-key" }),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal(Reflect.get(error, "code"), 1);
            const refused = String(Reflect.get(error, "stderr"));
            streamInventory.push("members-wrong-key:stdout", "members-wrong-key:stderr");
            errorStreams.push(String(Reflect.get(error, "stdout")), refused);
            assert.match(refused, /^RETURNED_LIFT_REFUSED: The key check failed/);
            return true;
          },
        );
        const captureProof = parseReturnedProof(captured.stdout);
        const oldPath = join(inputDir, "old-members-proof.json");
        const old = new Date(Date.now() - 301_000).toISOString();
        await writeFile(oldPath, `${canonicalBridge({ ...captureProof, capturedAt: old })}\n`, {
          mode: 0o600,
        });
        await rejectExpected(
          "members-old-proof",
          // Without the flag, five minutes is the limit.
          run(refusedPath, {}, oldPath, []),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            const refused = String(Reflect.get(error, "stderr"));
            streamInventory.push("members-old-proof:stdout", "members-old-proof:stderr");
            errorStreams.push(String(Reflect.get(error, "stdout")), refused);
            assert.match(refused, /^RETURNED_LIFT_REFUSED: The Rails proof is too old/);
            return true;
          },
        );
        await assert.rejects(stat(refusedPath), { code: "ENOENT" });
        assert.equal(await state(), before);
        // Three more lifted rows without a member. Two have no Rails account and one has
        // two, so every count is a different number.
        const template = captureProof.subjects[0];
        const live = template?.liveUsers[0];
        assert.ok(template && live);
        const nobody = [
          { hmac: "c".repeat(64), ids: [] },
          { hmac: "d".repeat(64), ids: ["9100001", "9100002"] },
          { hmac: "e".repeat(64), ids: [] },
        ];
        const extraUsers = ["cb-extra-1", "cb-extra-2", "cb-extra-3", "cb-extra-4"];
        await sequenceBridge(nobody, ({ hmac }) =>
          db.execute(
            "INSERT INTO egghead_ErasureSuppression (hmac,source,liftedAt) VALUES (?,'synthetic',NOW(3))",
            [hmac],
          ),
        );
        await sequenceBridge(extraUsers, (id) =>
          db.execute("INSERT INTO egghead_User (id,email,fields) VALUES (?,?,'{}')", [
            id,
            `${id}@example.invalid`,
          ]),
        );
        const countsProof = join(inputDir, "counts-members-proof.json");
        await writeFile(
          countsProof,
          `${canonicalBridge({
            ...captureProof,
            subjects: [
              ...captureProof.subjects,
              ...nobody.map(({ hmac, ids }) => ({
                ...template,
                hmac,
                bindings: [],
                liveUsers: ids.map((railsUserId) => ({ ...live, railsUserId, identityHmac: hmac })),
              })),
            ],
          })}\n`,
          { mode: 0o600 },
        );
        const counted = await run(join(inputDir, "counts-members.json"), {}, countsProof);
        streamInventory.push("members-counts:stdout", "members-counts:stderr");
        errorStreams.push(counted.stdout, counted.stderr);
        assert.deepEqual(JSON.parse(counted.stdout), {
          command: "members",
          dryRun: true,
          membersRead: 5,
          lifted: 4,
          withoutMemberAtAddress: 3,
          withoutRailsAccount: 2,
          withSeveralRailsAccounts: 1,
        });
        await sequenceBridge(nobody, ({ hmac }) =>
          db.execute("DELETE FROM egghead_ErasureSuppression WHERE hmac=?", [hmac]),
        );
        await sequenceBridge(extraUsers, (id) =>
          db.execute("DELETE FROM egghead_User WHERE id=?", [id]),
        );
        assert.equal(await state(), before);
      },
    );
    await t.test(
      "historical replay preserves lifted and non-lifted metadata; explicit approved event re-arms it",
      async (history) => {
        const adjacent = "b".repeat(64);
        await db.execute(
          "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt,liftedSource,railsReturnedAt,railsReturnedUserId,reErasedAt,selfSignInNonce) VALUES (?,?,'2026-01-01',?,'2026-02-01',?,'2026-03-01','synthetic-kept-nonce')",
          [
            adjacent,
            "Sensitive Person",
            "Sensitive Person payer@example.invalid",
            String(sourceCanaries.adjacentReturnedId),
          ],
        );
        const before = await bridgeRows(
          db,
          "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac",
        );
        await db.beginTransaction();
        assert.deepEqual(await appendSuppressionHashes(db, [f.hash, adjacent]), {
          verified: 2,
          liftedInReplay: 1,
        });
        await db.commit();
        assert.deepEqual(
          await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
          before,
        );
        await checkProcess(hashes, 2);
        const checked = await runReturnedPayerLift(["--command", "lift-check", "--hashes", hashes]);
        assert.equal("activeLifts" in checked && checked.activeLifts, 1);
        await rejectExpected(
          "node-active-exit-2",
          promisify(execFile)(process.execPath, [
            "--import",
            "tsx",
            fileURLToPath(new URL("./returned-payer-lift.ts", import.meta.url)),
            "--command",
            "lift-check",
            "--hashes",
            hashes,
          ]),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal(Reflect.get(error, "code"), 2);
            const stdout: unknown = Reflect.get(error, "stdout");
            assert.equal(typeof stdout, "string");
            streamInventory.push("node-active:stdout", "node-active:stderr");
            errorStreams.push(String(stdout), String(Reflect.get(error, "stderr")));
            assert.equal(String(stdout).includes(f.hash), false);
            assert.equal(String(stdout).includes("pnpm erasure:rearm"), true);
            return true;
          },
        );
        const authority = join(inputDir, "custody-event.json");
        const authorityBytes = `${canonicalBridge({ format: "egghead-custody-erasure-receipt/v1", approvalRef: "synthetic-approved-erase", confirmed: true, confirmedAt: new Date().toISOString(), target: guarded.hash, hmacs: [f.hash] })}\n`;
        await writeFile(authority, authorityBytes, { mode: 0o600 });
        const rearmPlan = join(dir, "confirmed-plan.json");
        const sourceArgs = [
          "--command",
          "rearm",
          "--authority",
          authority,
          "--authority-hash",
          bridgeHash(authorityBytes),
        ];
        await runReturnedPayerLift([...sourceArgs, "--hashes", hashes, "--plan", rearmPlan]);
        const approvedHash = bridgeHash(await readFile(rearmPlan, "utf8"));
        await history.test(
          "re-arm event and authority drift refusals are scanned and write nothing",
          async () => {
            const ledger = canonicalBridge(
              await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
            );
            const audits = canonicalBridge(
              await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
            );
            const earlyPath = join(inputDir, "early-authority.json");
            const earlyBytes = `${canonicalBridge({ format: "egghead-custody-erasure-receipt/v1", approvalRef: "synthetic-early-erase", confirmed: true, confirmedAt: "2026-01-01T00:00:00.000Z", target: guarded.hash, hmacs: [f.hash] })}\n`;
            await writeFile(earlyPath, earlyBytes, { mode: 0o600 });
            await rejectExpected(
              "rearm-before-active-lift",
              runReturnedPayerLift([
                "--command",
                "rearm",
                "--hashes",
                hashes,
                "--authority",
                earlyPath,
                "--authority-hash",
                bridgeHash(earlyBytes),
                "--plan",
                rearmPlan,
              ]),
              /strictly after the active lift/,
            );
            const driftPath = join(inputDir, "drift-authority.json");
            const driftBytes = authorityBytes.replace(
              "synthetic-approved-erase",
              "synthetic-different-approval",
            );
            await writeFile(driftPath, driftBytes, { mode: 0o600 });
            await rejectExpected(
              "rearm-authority-drift",
              runReturnedPayerLift([
                "--command",
                "rearm",
                "--authority",
                driftPath,
                "--authority-hash",
                bridgeHash(driftBytes),
                "--plan",
                rearmPlan,
                "--hash",
                approvedHash,
                "--apply",
                "--receipt",
                join(dir, "authority-drift-refused.json"),
              ]),
              /scope or source drift/,
            );
            assert.equal(
              canonicalBridge(
                await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
              ),
              ledger,
            );
            assert.equal(
              canonicalBridge(
                await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
              ),
              audits,
            );
          },
        );
        await history.test(
          "confirmed re-erasure audit failure rolls back all row and allowance changes",
          async () => {
            const priorLedger = canonicalBridge(
              await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
            );
            const auditBefore = canonicalBridge(
              await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
            );
            await db.query(
              "CREATE TRIGGER confirmed_audit_refusal BEFORE INSERT ON egghead_ErasureSuppressionAudit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic audit failure'",
            );
            try {
              await rejectExpected(
                "confirmed-rearm-audit-failure",
                runReturnedPayerLift([
                  ...sourceArgs,
                  "--plan",
                  rearmPlan,
                  "--hash",
                  approvedHash,
                  "--apply",
                  "--receipt",
                  join(dir, "failed-rearm-receipt.json"),
                ]),
                /synthetic audit failure/,
              );
              assert.equal(
                canonicalBridge(
                  await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression ORDER BY hmac"),
                ),
                priorLedger,
              );
              assert.equal(
                canonicalBridge(
                  await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit ORDER BY id"),
                ),
                auditBefore,
              );
            } finally {
              await db.query("DROP TRIGGER confirmed_audit_refusal");
            }
          },
        );
        const rearmed = await runReturnedPayerLift([
          ...sourceArgs,
          "--plan",
          rearmPlan,
          "--hash",
          approvedHash,
          "--apply",
          "--receipt",
          join(dir, "rearmed.json"),
        ]);
        assert.equal("rearmed" in rearmed && rearmed.rearmed, 1);
        const cleared = await runReturnedPayerLift(["--command", "lift-check", "--hashes", hashes]);
        assert.equal("activeLifts" in cleared && cleared.activeLifts, 0);
        const repeated = await runReturnedPayerLift([
          ...sourceArgs,
          "--plan",
          rearmPlan,
          "--hash",
          approvedHash,
          "--apply",
          "--receipt",
          join(dir, "rearmed-repeat.json"),
        ]);
        assert.equal("alreadyArmed" in repeated && repeated.alreadyArmed, 1);
        assert.equal(
          (await bridgeRows(db, "SELECT id FROM egghead_ErasureSuppressionAudit")).length,
          2,
        );
        await rejectExpected(
          "old-return-after-rearm",
          runReturnedPayerLift([
            ...base,
            "--apply",
            "--proof-reader",
            reader,
            "--receipt",
            join(dir, "old-return-refused.json"),
          ]),
        );
      },
    );
    await t.test(
      "all artifacts, subprocess streams and expected rejection messages/stacks exclude names, addresses and provenance",
      async () => {
        const outputPaths = (await readdir(dir)).map((name) => join(dir, name));
        const excluded = outputPaths.filter((path) => path === planPath);
        assert.deepEqual(excluded, [planPath]);
        const paths = outputPaths.filter((path) => path !== planPath);
        assert.ok(!paths.includes(planPath));
        // The exclusion is an exact custody path, never a name pattern or fixture exemption.
        const approvedPlan = await readFile(planPath, "utf8");
        assert.ok(approvedPlan.includes(String(sourceCanaries.returnedId)));
        assert.throws(() => assertPrivateOutput(approvedPlan), /Private source/);
        for (const canary of Object.values(sourceCanaries))
          assert.throws(() => assertPrivateOutput(String(canary)), /in output/);
        assert.ok(paths.includes(heldPath));
        assert.ok(paths.includes(join(dir, "applied.json")));
        assert.ok(paths.includes(join(dir, "rearmed.json")));
        const contents = await Promise.all(paths.map((path) => readFile(path, "utf8")));
        const expectedLabels = [
          "nonregular-proof",
          "unknown-command",
          "unknown-option",
          "unused--open",
          "unused--pending",
          "unused--pending-reader",
          "apply-nonwrite-command",
          ...[
            "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
            "RETURNED_LIFT_DATABASE_URL",
            "RETURNED_LIFT_READER_USERNAME",
            "RETURNED_LIFT_WRITER_USERNAME",
          ].map((name) => `missing-env-${name}`),
          "missing-apply-plan",
          "missing-apply-hash",
          "missing-plan-proof",
          "missing-plan-output",
          "missing-held-output",
          "missing-candidates-output",
          "missing-members-proof",
          "missing-members-output",
          "members-is-read-only",
          "members-wrong-key",
          "members-old-proof",
          "empty-flag",
          "empty-lift-check",
          "target-drift",
          "relative-proof-reader",
          "proof-reader-diagnostics",
          "proof-reader-failure",
          "rearm-before-active-lift",
          "rearm-authority-drift",
          "readonly-write-denied",
          "bad-hash-preflight",
          "missing-receipt",
          "bad-hash-complete-writer",
          "world-readable-proof",
          "overwrite-plan",
          "node-active-exit-2",
          "confirmed-rearm-audit-failure",
          "old-return-after-rearm",
          "lift-check-db-error",
          "lift-check-parse-error",
          "lift-check-active",
        ];
        assert.deepEqual(
          rejectedErrors.map((error) => error.label).toSorted(),
          expectedLabels.toSorted(),
        );
        assert.ok(
          rejectedErrors.every((error) => error.message.length > 0 && error.stack.length > 0),
        );
        const inventory = {
          artifacts: paths.map((path) => basename(path)).toSorted(),
          excludedInputCustody: [basename(planPath)],
          forbiddenSourceLabels: Object.keys(sourceCanaries),
          streams: streamInventory.toSorted(),
          rejections: expectedLabels.toSorted(),
          scannedErrorFields: ["message", "stack"],
          inProcessResults: operatorResults.length,
        };
        const inventoryBytes = `${canonicalBridge(inventory)}\n`;
        for (const bytes of [
          ...contents,
          ...errorStreams,
          ...operatorResults,
          ...rejectedErrors.flatMap((error) => [error.message, error.stack]),
          inventoryBytes,
        ]) {
          assertPrivateOutput(bytes);
        }
        const inventoryPath = process.env["RETURNED_LIFT_PRIVACY_INVENTORY_PATH"];
        if (inventoryPath)
          await writeFile(inventoryPath, inventoryBytes, { mode: 0o600, flag: "wx" });
      },
    );
  } finally {
    await db.query(`DROP USER IF EXISTS '${readerUser}'@'%'`);
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db.end();
  }
});

await test("actual operator CLI: a kept account needs its approved id, its case and both deletion files", async () => {
  const keptSchema = schema.replace(/_test$/, "_kept_test");
  const keptUrl = new URL(raw);
  keptUrl.pathname = `/${keptSchema}`;
  const db = await mysql.createConnection({
    host: guarded.url.hostname,
    port: Number(guarded.url.port),
    user: "root",
    password: decodeURIComponent(guarded.url.password),
    timezone: "Z",
    dateStrings: true,
  });
  try {
    await db.execute(`CREATE DATABASE \`${keptSchema}\``);
    await db.changeUser({ database: keptSchema });
    await sequenceBridge(FIXTURE_DDL, (ddl) => db.execute(ddl));
    const ddl = await readFile(new URL("./sql/returned-payer-lift.sql", import.meta.url), "utf8");
    await db.execute(ddl.slice(ddl.indexOf("CREATE TABLE egghead_ErasureSuppressionAudit")));
    const f = await fixture({ ...sourceCanaries, email: sourceCanaries.normalisedAddress });
    const [deleted, live] = f.rows.users;
    assert.ok(deleted && live);
    live.created_at = "2024-01-01 00:00:00";
    // Something touched the deleted row weeks later, so its opt-out dates nothing.
    deleted.updated_at = "2026-11-17 00:00:00";
    await db.execute("INSERT INTO egghead_User (id,email,fields) VALUES (?,?,?)", [
      sourceCanaries.cbAccount,
      sourceCanaries.normalisedAddress,
      JSON.stringify({ legacyRailsUserId: String(sourceCanaries.returnedId) }),
    ]);
    await db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'synthetic')",
      [f.hash],
    );
    const captured = await capture(f.rows, f.hash);
    const inputDir = join(captured.fixturePaths.data, "..");
    const dir = join(inputDir, "kept-output");
    await mkdir(dir, { mode: 0o700 });
    const file = async (name: string, value: unknown, mode = 0o600) => {
      const path = join(inputDir, name);
      await writeFile(path, typeof value === "string" ? value : JSON.stringify(value), { mode });
      return path;
    };
    const runner = fileURLToPath(
      new URL("./fixtures/erasure-cb/returned-proof-runner.rb", import.meta.url),
    );
    const source = fileURLToPath(new URL("./rails-returned-payer-proof.rb", import.meta.url));
    const proofReader = await file(
      "kept-proof-reader.cjs",
      `#!/usr/bin/env node\nconst {spawnSync}=require('node:child_process');\nconst r=spawnSync(${JSON.stringify(process.env["RUBY_BIN"] ?? "ruby")},${JSON.stringify([runner, source])},{env:process.env,encoding:'utf8'});process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');process.exit(r.status??1);\n`,
      0o700,
    );
    const pendingReader = (name: string, hmacs: string[]) =>
      file(
        name,
        `#!/usr/bin/env node\nif(process.env.RETURNED_LIFT_DATABASE_URL){process.stderr.write('target capability leaked');process.exit(1)}\nprocess.stdout.write(JSON.stringify({format:'egghead-bridge-pending/v1',generatedAt:new Date().toISOString(),coverage:['queues','scheduled','retry','dead'],hmacs:${JSON.stringify(hmacs)}}));\n`,
        0o700,
      );
    const approved = (name: string, userId: string, caseRef: string | null) =>
      file(name, {
        format: "egghead-returned-payer-approved/v1",
        accounts: [{ userId, caseRef }],
      });
    const generatedAt = new Date().toISOString();
    const pending = await file("pending.json", {
      format: "egghead-bridge-pending/v1",
      generatedAt,
      coverage: ["queues", "scheduled", "retry", "dead"],
      hmacs: [],
    });
    const openFile = (name: string, hmacs: string[] = []) =>
      file(name, {
        format: "egghead-bridge-open/v1",
        generatedAt: new Date().toISOString(),
        hmacs,
      });
    const open = await openFile("open.json");
    const env = {
      ...process.env,
      RETURNED_LIFT_DATABASE_URL: keptUrl.toString(),
      RETURNED_LIFT_READER_USERNAME: "root",
      RETURNED_LIFT_WRITER_USERNAME: "root",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-returned-proof-key",
      ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-returned-proof-key",
      RETURNED_PROOF_FIXTURE: captured.fixturePaths.data,
      RETURNED_PROOF_TRACE: captured.fixturePaths.trace,
      RETURNED_LIFT_CANDIDATES_FILE: captured.fixturePaths.candidates,
    };
    const run = async (args: string[]) => {
      try {
        const { stdout, stderr } = await promisify(execFile)(
          "pnpm",
          ["--silent", "returned:lift", ...args],
          { env },
        );
        assertPrivateOutput(stdout);
        return { stdout, stderr, code: 0 };
      } catch (error) {
        assert.ok(error instanceof Error);
        const stderr = String(Reflect.get(error, "stderr"));
        assertPrivateOutput(stderr);
        return { stdout: "", stderr, code: Number(Reflect.get(error, "code")) };
      }
    };
    const proof = await file("kept-proof.json", captured.stdout);
    const plan = async (name: string, extra: string[]) => {
      const path = join(dir, `${name}.json`);
      const result = await run([
        "--payers-only",
        "--proof",
        proof,
        "--plan",
        path,
        "--held",
        join(dir, `${name}-held.json`),
        ...extra,
      ]);
      return { path, ...result };
    };
    const files = ["--pending", pending, "--open", open];
    const list = async (name: string, path: string) =>
      plan(name, [
        ...files,
        "--approved",
        path,
        "--approvals",
        join(dir, `${name}-approvals.json`),
      ]);
    const json = async (name: string) =>
      JSON.parse(await readFile(join(dir, name), "utf8")) as unknown;

    const railsId = await list(
      "rails-id",
      await approved("rails-id.json", String(sourceCanaries.returnedId), "case-1"),
    );
    assert.equal(railsId.code, 1);
    assert.match(railsId.stderr, /RETURNED_LIFT_REFUSED: The approved list has a Rails account id/);
    const oneFile = await plan("one-file", ["--pending", pending]);
    assert.match(oneFile.stderr, /--pending and --open go together/);
    const oneList = await plan("one-list", ["--approved", pending]);
    assert.match(oneList.stderr, /--approved and --approvals go together/);
    // What an unset shell variable looks like. It must not plan without the files.
    const unset = await plan("unset", ["--pending", "", "--open", ""]);
    assert.equal(unset.code, 1);
    assert.match(unset.stderr, /RETURNED_LIFT_REFUSED: --pending is empty/);

    assert.equal(
      (await list("no-case", await approved("no-case.json", sourceCanaries.cbAccount, null))).code,
      0,
    );
    assert.deepEqual(await json("no-case-approvals.json"), [
      {
        userId: sourceCanaries.cbAccount,
        caseRef: null,
        outcome: "unused",
        reason: "approval_needs_case_reference",
      },
    ]);
    const ready = await list(
      "ready",
      await approved("ready-list.json", sourceCanaries.cbAccount, "case-1"),
    );
    const hash = bridgeHash(await readFile(ready.path, "utf8"));
    const readyPlan = parseLiftPlan(await readFile(ready.path, "utf8"), hash);
    assert.equal(readyPlan.payersOnly, true);
    assert.deepEqual(readyPlan.ops[0]?.kept, {
      moveProof: "read_by_person",
      caseRef: "case-1",
      readFor: "kept_move_undated",
      addressUnconfirmed: true,
      lastActiveAt: "2026-12-05T00:00:00.000Z",
    });
    const apply = (receipt: string, extra: string[], reader = proofReader) =>
      run([
        "--command",
        "apply",
        "--apply",
        "--plan",
        ready.path,
        "--hash",
        hash,
        "--proof-reader",
        reader,
        "--receipt",
        join(dir, receipt),
        ...extra,
      ]);
    const state = () =>
      bridgeRows(
        db,
        "SELECT liftedAt, liftedSource, railsReturnedAt FROM egghead_ErasureSuppression",
      );
    const untouched = [{ liftedAt: null, liftedSource: null, railsReturnedAt: null }];
    const missing = await apply("missing.json", ["--open", open]);
    assert.match(missing.stderr, /apply needs --pending-reader/);
    const clear = await pendingReader("clear.cjs", []);
    // The plan's own open file can't show who has asked since.
    const same = await apply("same.json", ["--open", open, "--pending-reader", clear]);
    assert.match(same.stderr, /Apply needs both deletion files captured after the plan/);
    assert.deepEqual(await state(), untouched);
    const askedOpen = await openFile("asked-open.json", [f.hash]);
    const askedThere = await apply("there.json", ["--open", askedOpen, "--pending-reader", clear]);
    assert.equal(askedThere.code, 1);
    assert.deepEqual(await state(), untouched);
    const openNow = await openFile("open-now.json");
    const asked = await apply("asked.json", [
      "--open",
      openNow,
      "--pending-reader",
      await pendingReader("asked.cjs", [f.hash]),
    ]);
    assert.equal(asked.code, 1);
    assert.deepEqual(await state(), untouched);
    // What stopped the Rails script reaches the operator, and nothing else does.
    await writeFile(captured.fixturePaths.data, JSON.stringify({ ...f.rows, fail: "users" }));
    const stopped = await apply("stopped.json", ["--open", openNow, "--pending-reader", clear]);
    assert.match(
      stopped.stderr,
      /RETURNED_LIFT_REFUSED: The Rails proof script stopped at step=load_users rows=0 code=unexpected\./,
    );
    assert.deepEqual(await state(), untouched);
    const chatty = await file(
      "chatty.cjs",
      "#!/usr/bin/env node\nprocess.stderr.write('RETURNED_PAYER_PROOF_REFUSED step=load_users rows=0 code=unexpected near row 7\\n');process.exit(1);\n",
      0o700,
    );
    const garbled = await apply(
      "garbled.json",
      ["--open", openNow, "--pending-reader", clear],
      chatty,
    );
    assert.equal(garbled.code, 1);
    assert.doesNotMatch(garbled.stderr, /RETURNED_LIFT_REFUSED|row 7/);
    await writeFile(captured.fixturePaths.data, JSON.stringify(f.rows));
    const lifted = await apply("lifted.json", ["--open", openNow, "--pending-reader", clear]);
    assert.equal(lifted.code, 0, lifted.stderr);
    assert.equal(Reflect.get(Object(await json("lifted.json")), "liftedKept"), 1);
    const [row] = await state();
    assert.equal(row?.["liftedSource"], "kept on Rails");
    assert.equal(row?.["railsReturnedAt"], "2026-11-17 00:00:00");
    assert.deepEqual(
      await bridgeRows(db, "SELECT action, authorityKind FROM egghead_ErasureSuppressionAudit"),
      [{ action: "kept_on_rails", authorityKind: "rails_kept_read_by_person" }],
    );
    // The check that runs before every erasure finds the lift and stops.
    const hashes = await file("kept-hashes.txt", `${f.hash}\n`);
    const check = await run(["--command", "lift-check", "--hashes", hashes]);
    assert.equal(check.code, 2);
  } finally {
    await db.end();
  }
});
