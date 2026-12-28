// Synthetic-only physical proof. Requires a fresh local returned_lift_*_test database.
// Run it once per kind: RETURNED_LIFT_KIND=proven_return (the default) or kept_account.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import {
  bridgeRows,
  bridgeTarget,
  type BridgeDb,
} from "../apps/web/src/access/access-bridge-mysql";
import { sequenceBridge, canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { planReturnedLifts, applyReturnedLifts } from "../apps/web/src/access/returned-payer-lift";
import {
  readLiftSnapshot,
  returnedLiftMysqlStore,
  rearmErasureRows,
} from "../apps/web/src/access/returned-payer-mysql";
import {
  renewalSuppression,
  renewalEmail,
  sendRenewalNotice,
} from "../apps/web/src/subscriptions/renewal/delivery";
import { mysqlSuppressionLookup } from "../apps/web/src/access/erasure-suppression";
import { sendEmail } from "../apps/web/src/coursebuilder/email-delivery";
import { getEggheadMysqlPool } from "../apps/web/src/db/local-docker";
import {
  importProgressBatch,
  emptyProgressImportReceipt,
  UnmappedContentTally,
} from "../apps/web/src/progress/import";
import { deletionFiles, keptLiftFixture, liftFixture } from "./returned-payer-lift.test";
import { FIXTURE_DDL } from "./access-delta.fixtures";

const raw = process.env["RETURNED_LIFT_MYSQL_URL"];
if (!raw)
  throw new Error("RETURNED_LIFT_MYSQL_URL must name a fresh disposable local test database");
const target = bridgeTarget(raw, "root", "root");
const schema = target.url.pathname.slice(1);
if (!target.local || !/^returned_lift_[a-z0-9_]+_test$/.test(schema))
  throw new Error("Returned lift physical suite refuses nonlocal or non-test schemas");

const kind = process.env["RETURNED_LIFT_KIND"] ?? "proven_return";
if (kind !== "proven_return" && kind !== "kept_account")
  throw new Error("RETURNED_LIFT_KIND must be proven_return or kept_account");
const keptRun = kind === "kept_account";

await test(`native MySQL (${kind}): fresh proof, lift-only update, audit, retry, rollback and re-erasure`, async (t) => {
  const options = {
    host: target.url.hostname,
    port: Number(target.url.port),
    user: "root",
    // Keep the URL's password: CI's root has one (root:root); a local root may not.
    password: decodeURIComponent(target.url.password),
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
    const f = keptRun ? await keptLiftFixture() : await liftFixture();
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
    assert.equal(planned.counts.kinds[kind], 1);
    const now = Date.parse("2026-12-10T00:01:00.000Z");
    const liftStatements: string[] = [];
    const rearmStatements: string[] = [];
    const capture = (statements: string[]): BridgeDb => ({
      async execute(sql, values) {
        statements.push(sql);
        return db.execute(sql, values);
      },
      beginTransaction: () => db.beginTransaction(),
      commit: () => db.commit(),
      rollback: () => db.rollback(),
    });
    const store = returnedLiftMysqlStore(capture(liftStatements));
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
      loadDeletionRequests: async () => deletionFiles(new Date(now).toISOString()),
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
    await t.test(
      "confirmed re-arm committed between planning and FIRST lift apply wins",
      async () => {
        const baseline = (await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression"))[0];
        assert.ok(baseline);
        try {
          await db.beginTransaction();
          await rearmErasureRows(db, {
            hmacs: [hash],
            evidenceSha256: "c".repeat(64),
            approvalSha256: "b".repeat(64),
            at: new Date(now).toISOString(),
            source: "confirmed_erasure",
            authority: "custody_erase_receipt",
          });
          await db.commit();
          const before = canonicalBridge(
            await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression"),
          );
          const audits = canonicalBridge(
            await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit"),
          );
          await assert.rejects(applyReturnedLifts(input), /target changed/);
          assert.equal(
            canonicalBridge(await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppression")),
            before,
          );
          assert.equal(
            canonicalBridge(await bridgeRows(db, "SELECT * FROM egghead_ErasureSuppressionAudit")),
            audits,
          );
        } finally {
          await db.query("UPDATE egghead_ErasureSuppression SET ? WHERE hmac=?", [baseline, hash]);
          await db.execute("DELETE FROM egghead_ErasureSuppressionAudit");
        }
      },
    );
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
        assert.deepEqual(await applyReturnedLifts(input), {
          lifted: 1,
          liftedKept: keptRun ? 1 : 0,
          alreadyApplied: 0,
        });
        assert.deepEqual(
          await bridgeRows(
            db,
            "SELECT action, authorityKind FROM egghead_ErasureSuppressionAudit WHERE hmac=?",
            [hash],
          ),
          [
            keptRun
              ? { action: "kept_on_rails", authorityKind: "rails_kept_deletion_opt_out" }
              : { action: "returned_on_rails", authorityKind: "rails_return_proof" },
          ],
        );
        const lifted = (await readLiftSnapshot(db)).rows[0];
        assert.equal(lifted?.liftedAt, "2026-12-02T00:00:00.000Z");
        assert.equal(lifted?.liftedSource, "self sign-in");
        assert.equal(lifted?.railsReturnedUserId, "20");
        // A kept account is dated by the deletion, not by its age or activity.
        assert.equal(
          lifted?.railsReturnedAt,
          keptRun ? "2026-11-01T00:00:00.000Z" : "2026-12-01T00:00:00.000Z",
        );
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
        assert.deepEqual(await applyReturnedLifts(input), {
          lifted: 0,
          liftedKept: 0,
          alreadyApplied: 1,
        });
        assert.equal(
          (await bridgeRows(db, "SELECT id FROM egghead_ErasureSuppressionAudit")).length,
          1,
        );
      },
    );
    await t.test(
      "a genuinely lifted payer gets no generic mail; only their own Rails account is imported, and the fixed renewal path sends",
      async () => {
        const noticeDb = await mysql.createConnection({ ...options, database: schema });
        const names = [
          "DATABASE_URL",
          "EGGHEAD_RUNTIME",
          "VERCEL_ENV",
          "VERCEL_PROJECT_ID",
          "VERCEL_PROJECT_NAME",
          "VERCEL_PROJECT_PRODUCTION_URL",
          "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
          "SEND_EMAILS",
          "EGGHEAD_RENEWAL_SEND_ENABLED",
        ];
        const previous = names.map((name) => [name, process.env[name]] as const);
        try {
          process.env["EGGHEAD_RUNTIME"] = "local";
          process.env["DATABASE_URL"] = raw;
          process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = f.key;
          process.env["SEND_EMAILS"] = "true";
          process.env["EGGHEAD_RENEWAL_SEND_ENABLED"] = "true";
          const recipient = {
            userId: "cb20",
            legacyUserId: "20",
            firstName: "Synthetic",
            email: "payer@example.invalid",
          };
          let sends = 0;
          let envelope = "";
          const fetchEmail: typeof fetch = async (_url, request) => {
            sends++;
            assert.equal(typeof request?.body, "string");
            envelope = typeof request?.body === "string" ? request.body : "";
            return Response.json({ ErrorCode: 0, MessageID: "synthetic" });
          };
          await Promise.all(
            [
              renewalEmail(recipient),
              {
                from: "test@example.invalid",
                to: recipient.email,
                subject: "caller template",
                text: "caller body",
                html: "caller body",
              },
            ].map(async (email) =>
              assert.deepEqual(
                await sendEmail(email, {
                  apiKey: "synthetic",
                  deliveryEnabled: true,
                  fetchEmail,
                  log: () => {},
                }),
                { status: "erased" },
              ),
            ),
          );
          assert.equal(sends, 0);
          const catalog = {
            lessonByRailsId: new Map(),
            lessonBySlug: new Map(),
            courseByRailsPlaylistId: new Map(),
            courseBySlug: new Map(),
            stats: {
              lessonRows: 0,
              lessonRowsWithRailsId: 0,
              duplicateLessonRowsForRailsId: 0,
              courseRows: 0,
              courseRowsWithRailsPlaylistId: 0,
            },
          };
          const before = canonicalBridge(await bridgeRows(db, "SELECT * FROM egghead_User"));
          const imported = async (railsUserId: number, at: number) => {
            const receipt = emptyProgressImportReceipt({
              mode: "apply",
              runId: "synthetic",
              source: "fixture",
              afterRailsUserId: 0,
              catalog,
              startedAt: new Date(at),
            });
            await importProgressBatch({
              db,
              catalog,
              receipt,
              unmapped: new UnmappedContentTally(),
              apply: true,
              now: new Date(at),
              users: [
                {
                  railsUserId,
                  email: recipient.email,
                  lastActiveAt: new Date(at),
                  lessons: [],
                  series: [],
                },
              ],
            });
            assert.equal(receipt.transactions, 0);
            const { suppressedByErasure, matchedByLegacyRailsUserId } = receipt.users;
            return { suppressedByErasure, matchedByLegacyRailsUserId };
          };
          const held = { suppressedByErasure: 1, matchedByLegacyRailsUserId: 0 };
          assert.deepEqual(await imported(20, now), {
            suppressedByErasure: 0,
            matchedByLegacyRailsUserId: 1,
          });
          // The deleted account's own history, and a run from before the lift.
          assert.deepEqual(await imported(10, now), held);
          assert.deepEqual(await imported(20, Date.parse("2026-12-01T12:00:00.000Z")), held);
          // The stored times mean the same whatever zone the session is in.
          await sequenceBridge(["+05:30", "-08:00", "+00:00"], async (zone) => {
            await db.query("SET time_zone = ?", [zone]);
            const lookup = mysqlSuppressionLookup(db, () => Date.parse("2026-12-02T00:00:00.000Z"));
            assert.equal(await lookup.forAccount("20").check(recipient.email), false, zone);
            const early = mysqlSuppressionLookup(db, () => Date.parse("2026-12-01T23:59:59.999Z"));
            assert.equal(await early.forAccount("20").check(recipient.email), true, zone);
          });
          assert.equal(canonicalBridge(await bridgeRows(db, "SELECT * FROM egghead_User")), before);
          const callerInput = {
            recipient,
            db: noticeDb,
            subscriptionCreated: Math.floor((now + 1000) / 1000),
            now: () => now + 10000,
            apiKey: "synthetic",
            enabled: true,
            fetchEmail,
            template: "caller template",
            subject: "caller template",
            html: "caller body",
          };
          assert.deepEqual(await sendRenewalNotice(callerInput), { status: "disabled" });
          // Simulate the approved sender only for the mocked transport on the open local DB.
          process.env["EGGHEAD_RUNTIME"] = "production";
          process.env["VERCEL_ENV"] = "production";
          process.env["VERCEL_PROJECT_ID"] = "prj_T1t8OV2WYbs0KFfbaAPEYKl6OIDC";
          process.env["VERCEL_PROJECT_NAME"] = "egghead-web";
          process.env["VERCEL_PROJECT_PRODUCTION_URL"] = "egghead.io";
          assert.deepEqual(await sendRenewalNotice(callerInput), { status: "sent" });
          assert.equal(sends, 1);
          assert.equal(envelope.includes("caller template"), false);
          assert.equal(envelope.includes("caller body"), false);
          assert.equal(envelope.includes("RenewalMailer.reminder"), true);
        } finally {
          await noticeDb.end();
          await getEggheadMysqlPool().end();
          for (const [name, value] of previous) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }
      },
    );
    renewalDb = await mysql.createConnection({ ...options, database: schema });
    const checkRenewal = renewalSuppression({
      db: renewalDb,
      key: f.key,
      // The plan is newer than the lift, so nobody needs to know who owns it.
      ownerRailsUserId: null,
      subscriptionCreated: Math.floor((now + 1000) / 1000),
      now: () => now + 10_000,
    });
    assert.equal(await checkRenewal("payer@example.invalid"), false);
    await t.test(
      "re-arm is atomic and audited; old source return cannot authorize replay or a new plan",
      async () => {
        await db.beginTransaction();
        await rearmErasureRows(capture(rearmStatements), {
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
        assert.equal(
          replanned.held[0]?.reason,
          keptRun ? "kept_re_erased" : "re_erasure_newer_than_return",
        );
        assert.equal(
          canonicalBridge(await bridgeRows(db, "SELECT * FROM egghead_User")),
          originalUser,
        );
      },
    );
    await t.test("lift and re-erasure writes lock suppression rows before mutation", () => {
      for (const statements of [liftStatements, rearmStatements]) {
        const reads = statements.filter(
          (sql) =>
            sql.startsWith("SELECT hmac, source,") &&
            sql.includes("FROM egghead_ErasureSuppression"),
        );
        assert.ok(reads.length >= 2, "locked snapshot and readback must both execute");
        assert.ok(reads.every((sql) => sql.endsWith("FOR UPDATE")));
        const firstLock = statements.findIndex(
          (sql) => sql.includes("FROM egghead_ErasureSuppression") && sql.endsWith("FOR UPDATE"),
        );
        const firstWrite = statements.findIndex((sql) =>
          /^(UPDATE|INSERT INTO) egghead_ErasureSuppression /.test(sql),
        );
        assert.ok(firstLock >= 0 && firstWrite > firstLock, "lock precedes the first write");
      }
    });
  } finally {
    await renewalDb?.end();
    await db.end();
  }
});
