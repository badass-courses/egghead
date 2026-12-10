// Synthetic-only physical proof. Requires a fresh local returned_lift_*_test database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import { bridgeRows, bridgeTarget } from "../apps/web/src/access/access-bridge-mysql";
import { sequenceBridge, canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { planReturnedLifts, applyReturnedLifts } from "../apps/web/src/access/returned-payer-lift";
import {
  readLiftSnapshot,
  returnedLiftMysqlStore,
  rearmErasureRows,
} from "../apps/web/src/access/returned-payer-mysql";
import { renewalSuppression } from "../apps/web/src/subscriptions/renewal/delivery";
import { liftFixture } from "./returned-payer-lift.test";
import { FIXTURE_DDL } from "./access-delta.fixtures";

const raw = process.env["RETURNED_LIFT_MYSQL_URL"];
if (!raw)
  throw new Error("RETURNED_LIFT_MYSQL_URL must name a fresh disposable local test database");
const target = bridgeTarget(raw, "root", "root");
const schema = target.url.pathname.slice(1);
if (!target.local || !/^returned_lift_[a-z0-9_]+_test$/.test(schema))
  throw new Error("Returned lift physical suite refuses nonlocal or non-test schemas");

await test("native MySQL: fresh proof, lift-only update, audit, retry, rollback and re-erasure", async (t) => {
  const options = {
    host: target.url.hostname,
    port: Number(target.url.port),
    user: "root",
    timezone: "Z",
  };
  const db = await mysql.createConnection({ ...options, dateStrings: true });
  let renewalDb: mysql.Connection | undefined;
  try {
    await db.execute(`CREATE DATABASE \`${schema}\``);
    await db.changeUser({ database: schema });
    await db.execute("SET time_zone = '+00:00'");
    await sequenceBridge(FIXTURE_DDL, (ddl) => db.execute(ddl));
    const ddl = await readFile(new URL("./sql/returned-payer-lift.sql", import.meta.url), "utf8");
    await db.execute(ddl.slice(ddl.indexOf("CREATE TABLE egghead_ErasureSuppressionAudit")));
    const f = await liftFixture();
    const hash = f.proof.subjects[0]?.hmac;
    assert.ok(hash);
    await db.execute("INSERT INTO egghead_User (id,email,fields) VALUES (?,?,?)", [
      "cb20",
      "payer@example.invalid",
      JSON.stringify({ legacyRailsUserId: "20" }),
    ]);
    await db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt,liftedAt,liftedSource,selfSignInNonce) VALUES (?,?,'2026-01-01','2026-12-02',?,?)",
      [hash, "rails_mailkick", "self sign-in", "synthetic-nonce"],
    );
    const originalUser = canonicalBridge(await bridgeRows(db, "SELECT * FROM egghead_User"));
    const planned = await planReturnedLifts({ ...f, snapshot: await readLiftSnapshot(db) });
    assert.equal(planned.counts.paidPlanned, 1);
    const now = Date.parse("2026-12-10T00:01:00.000Z");
    const store = returnedLiftMysqlStore(db);
    const input = {
      ...f,
      plan: planned.plan,
      hash: planned.hash,
      store,
      now: () => now,
      loadProof: async (challenge: string) => ({
        ...f.proof,
        challenge,
        capturedAt: new Date(now).toISOString(),
      }),
    };
    await t.test("stale source refuses with no update or audit", async () => {
      const before = canonicalBridge(await readLiftSnapshot(db));
      await assert.rejects(
        applyReturnedLifts({
          ...input,
          loadProof: async (challenge) => ({ ...f.proof, challenge }),
        }),
      );
      assert.equal(canonicalBridge(await readLiftSnapshot(db)), before);
      assert.equal(
        (await bridgeRows(db, "SELECT id FROM egghead_ErasureSuppressionAudit")).length,
        0,
      );
    });
    await t.test("a replay at or before the earlier lift cannot re-arm it", async () => {
      const before = canonicalBridge(await readLiftSnapshot(db));
      await db.beginTransaction();
      try {
        await assert.rejects(
          rearmErasureRows(db, {
            hmacs: [hash],
            evidenceSha256: "d".repeat(64),
            approvalSha256: "a".repeat(64),
            at: "2026-12-02T00:00:00.000Z",
            source: "confirmed_erasure",
            authority: "custody_erase_receipt",
          }),
        );
      } finally {
        await db.rollback();
      }
      assert.equal(canonicalBridge(await readLiftSnapshot(db)), before);
    });
    await t.test("an audit write failure rolls back the preceding lift update", async () => {
      const before = canonicalBridge(await readLiftSnapshot(db));
      await db.query(
        "CREATE TRIGGER returned_lift_audit_refusal BEFORE INSERT ON egghead_ErasureSuppressionAudit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic audit failure'",
      );
      try {
        await assert.rejects(applyReturnedLifts(input));
        assert.equal(canonicalBridge(await readLiftSnapshot(db)), before);
        assert.equal(
          (await bridgeRows(db, "SELECT id FROM egghead_ErasureSuppressionAudit")).length,
          0,
        );
      } finally {
        await db.query("DROP TRIGGER returned_lift_audit_refusal");
      }
    });
    await t.test(
      "only lift provenance changes; earlier self-sign-in and marketing tombstone survive",
      async () => {
        assert.deepEqual(await applyReturnedLifts(input), { lifted: 1, alreadyApplied: 0 });
        const lifted = (await readLiftSnapshot(db)).rows[0];
        assert.equal(lifted?.liftedAt, "2026-12-02T00:00:00.000Z");
        assert.equal(lifted?.liftedSource, "self sign-in");
        assert.equal(lifted?.railsReturnedUserId, "20");
        assert.equal(
          canonicalBridge(await bridgeRows(db, "SELECT * FROM egghead_User")),
          originalUser,
        );
        assert.equal(
          (await bridgeRows(db, "SELECT hmac FROM egghead_ErasureSuppression WHERE hmac=?", [hash]))
            .length,
          1,
        );
        assert.equal(
          (await bridgeRows(db, "SELECT selfSignInNonce FROM egghead_ErasureSuppression"))[0]?.[
            "selfSignInNonce"
          ],
          "synthetic-nonce",
        );
        assert.equal((await bridgeRows(db, "SELECT id FROM egghead_Entitlement")).length, 0);
        assert.equal(
          (await bridgeRows(db, "SELECT id FROM egghead_ErasureSuppressionAudit")).length,
          1,
        );
        assert.deepEqual(await applyReturnedLifts(input), { lifted: 0, alreadyApplied: 1 });
        assert.equal(
          (await bridgeRows(db, "SELECT id FROM egghead_ErasureSuppressionAudit")).length,
          1,
        );
      },
    );
    renewalDb = await mysql.createConnection({ ...options, database: schema });
    const checkRenewal = renewalSuppression({
      db: renewalDb,
      key: f.key,
      subscriptionCreated: Math.floor((now + 1000) / 1000),
      now: () => now + 10_000,
    });
    assert.equal(await checkRenewal("payer@example.invalid"), false);
    await t.test(
      "re-arm is atomic and audited; old source return cannot authorize replay or a new plan",
      async () => {
        await db.beginTransaction();
        await rearmErasureRows(db, {
          hmacs: [hash],
          evidenceSha256: "e".repeat(64),
          approvalSha256: "a".repeat(64),
          at: new Date(now + 1).toISOString(),
          source: "confirmed_erasure",
          authority: "custody_erase_receipt",
        });
        await db.commit();
        const row = (await readLiftSnapshot(db)).rows[0];
        assert.equal(row?.liftedAt, null);
        assert.equal(row?.railsReturnedUserId, null);
        assert.equal(row?.reErasedAt, new Date(now + 1).toISOString());
        assert.equal(
          (await bridgeRows(db, "SELECT selfSignInNonce FROM egghead_ErasureSuppression"))[0]?.[
            "selfSignInNonce"
          ],
          null,
        );
        assert.equal(
          (await bridgeRows(db, "SELECT id FROM egghead_ErasureSuppressionAudit")).length,
          2,
        );
        assert.equal(await checkRenewal("payer@example.invalid"), true);
        await assert.rejects(applyReturnedLifts(input));
        const replanned = await planReturnedLifts({
          ...f,
          now: now + 2,
          snapshot: await readLiftSnapshot(db),
        });
        assert.equal(replanned.counts.planned, 0);
        assert.equal(replanned.held[0]?.reason, "re_erasure_newer_than_return");
        assert.equal(
          canonicalBridge(await bridgeRows(db, "SELECT * FROM egghead_User")),
          originalUser,
        );
      },
    );
  } finally {
    await renewalDb?.end();
    await db.end();
  }
});
