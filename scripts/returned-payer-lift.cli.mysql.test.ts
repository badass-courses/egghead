import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import { runReturnedPayerLift } from "./returned-payer-lift";
import { fixture, capture } from "./returned-payer-proof.test";
import { FIXTURE_DDL } from "./access-delta.fixtures";
import { appendSuppressionHashes } from "./erasure-suppression-load";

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
    timezone: "Z",
    dateStrings: true,
  });
  const previous = new Map<string, string | undefined>();
  try {
    await db.execute(`CREATE DATABASE \`${schema}\``);
    await db.changeUser({ database: schema });
    await sequenceBridge(FIXTURE_DDL, (ddl) => db.execute(ddl));
    const ddl = await readFile(new URL("./sql/returned-payer-lift.sql", import.meta.url), "utf8");
    await db.execute(ddl.slice(ddl.indexOf("CREATE TABLE egghead_ErasureSuppressionAudit")));
    const f = await fixture();
    await db.execute(
      "INSERT INTO egghead_User (id,email,fields) VALUES ('cb20','payer@example.invalid',?)",
      [JSON.stringify({ legacyRailsUserId: "20" })],
    );
    await db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'rails_mailkick','2026-01-01')",
      [f.hash],
    );
    const captured = await capture(f.rows, f.hash);
    const dir = join(captured.fixturePaths.data, "..");
    const candidatePath = join(dir, "operator-candidates.json");
    const proofPath = join(dir, "operator-proof.json");
    const planPath = join(dir, "operator-plan.json");
    const heldPath = join(dir, "operator-held.json");
    const reader = join(dir, "source-reader.cjs");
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
      "dry run and bad hash cannot lift; missing receipt refuses before writes",
      async () => {
        assert.equal((await runReturnedPayerLift(base)).dryRun, true);
        await assert.rejects(runReturnedPayerLift([...base, "--hash", "f".repeat(64), "--apply"]));
        await assert.rejects(runReturnedPayerLift([...base, "--apply", "--proof-reader", reader]));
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
    await t.test("world-readable proof and overwriting custody files refuse", async () => {
      await chmod(proofPath, 0o644);
      await assert.rejects(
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
      await assert.rejects(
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
      "historical replay preserves the lift and reports its count; explicit approved event re-arms it",
      async () => {
        const before = await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression");
        await db.beginTransaction();
        assert.deepEqual(await appendSuppressionHashes(db, [f.hash]), {
          verified: 1,
          liftedInReplay: 1,
        });
        await db.commit();
        assert.deepEqual(await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression"), before);
        const hashes = join(dir, "confirmed-hashes.txt");
        await writeFile(hashes, `${f.hash}\n`, { mode: 0o600 });
        const checked = await runReturnedPayerLift(["--command", "lift-check", "--hashes", hashes]);
        assert.equal("activeLifts" in checked && checked.activeLifts, 1);
        await assert.rejects(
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
            assert.equal(String(stdout).includes(f.hash), false);
            assert.equal(String(stdout).includes("pnpm erasure:rearm"), true);
            return true;
          },
        );
        const authority = join(dir, "custody-event.json");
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
        await assert.rejects(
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
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db.end();
  }
});
