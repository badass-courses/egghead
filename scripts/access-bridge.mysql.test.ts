// Opt-in physical MySQL 8 proof. Only a new disposable loopback *_test schema.
// ACCESS_BRIDGE_MYSQL_URL=mysql://root@127.0.0.1:<port>/access_bridge_<unique>_test
// pnpm exec tsx --tsconfig apps/web/tsconfig.json --test scripts/access-bridge.mysql.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runAccessBridge } from "./access-bridge";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { FIXTURE_DDL, ids } from "./access-delta.fixtures";
import { bridgeFixture, BRIDGE_KEY } from "./access-bridge.test";
import { applyBridgePlan, type BridgeStore } from "../apps/web/src/access/access-bridge-apply";
import { buildBridgePlan, bridgeMismatch } from "../apps/web/src/access/access-bridge-plan";
import {
  bridgeTarget,
  readBridgeSnapshot,
  bridgeMysqlStore,
} from "../apps/web/src/access/access-bridge-mysql";
import { sequenceBridge } from "../apps/web/src/access/access-bridge-model";

const raw = process.env["ACCESS_BRIDGE_MYSQL_URL"];
if (!raw)
  throw new Error("ACCESS_BRIDGE_MYSQL_URL must name a fresh disposable local *_test schema");
const guarded = bridgeTarget(raw, "root", "root");
if (!guarded.local || !/^[a-z0-9_]+_test$/.test(guarded.url.pathname.slice(1)))
  throw new Error("Physical bridge suite refuses nonlocal or non-test schemas");

await test("physical MySQL grant-only refresh: exclusions, concurrent custody changes, readback and no-op rerun", async (t) => {
  const db = await mysql.createConnection({
    host: guarded.url.hostname,
    port: Number(guarded.url.port || 3306),
    user: decodeURIComponent(guarded.url.username),
    password: decodeURIComponent(guarded.url.password),
    multipleStatements: false,
    dateStrings: true,
    timezone: "Z",
  });
  try {
    // No IF NOT EXISTS: never reuse or alter someone else's existing schema.
    const schema = guarded.url.pathname.slice(1);
    await db.execute(`CREATE DATABASE \`${schema}\``);
    await db.changeUser({ database: schema });
    await db.execute("SET time_zone = '+00:00'");
    await db.execute("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await sequenceBridge(FIXTURE_DDL, (ddl) => db.execute(ddl));
    await db.execute(
      "CREATE TABLE GrantSubscriptionMap (stripeSubscriptionId varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, sourceId varchar(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE) ENGINE=InnoDB",
    );
    const f = await bridgeFixture();
    await sequenceBridge(f.snapshot.users, (user) =>
      db.execute("INSERT INTO egghead_User (id, email, fields) VALUES (?, ?, ?)", [
        user.id,
        user.email,
        JSON.stringify({ legacyRailsUserId: user.legacyRailsUserId }),
      ]),
    );
    await sequenceBridge(f.snapshot.organizationIds, (id) =>
      db.execute("INSERT INTO egghead_Organization (id) VALUES (?)", [id]),
    );
    await sequenceBridge(f.snapshot.memberships, (m) =>
      db.execute(
        "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById, role, fields) VALUES (?, ?, ?, ?, ?, ?)",
        [m.id, m.organizationId, m.userId, m.userId, m.role, JSON.stringify(m.fields)],
      ),
    );
    const firstCanary = f.inputs.canaries[0];
    assert.ok(firstCanary);
    await db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'synthetic', UTC_TIMESTAMP(3))",
      [firstCanary.hmac],
    );
    const read = () => readBridgeSnapshot(db, false);
    f.snapshot = await read();
    const store = bridgeMysqlStore(db, false);
    const apply = (
      plan: Awaited<ReturnType<typeof buildBridgePlan>>,
      selectedStore: BridgeStore = store,
    ) =>
      applyBridgePlan({
        plan,
        rails: f.rails,
        target: f.target,
        store: selectedStore,
        loadInputs: async () => f.inputs,
        apply: true,
        batchSize: 2,
      });

    await t.test(
      "a lifted SQL suppression row still excludes, while a scrubbed Rails row with an intact CB binding cannot grant",
      async () => {
        const suppressed = await suppressionHmac("u101@example.test", BRIDGE_KEY);
        await db.execute(
          "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'synthetic', UTC_TIMESTAMP(3))",
          [suppressed],
        );
        const sourceUsers = f.rails.users;
        f.rails = {
          ...f.rails,
          users: sourceUsers.map((u) =>
            u.railsUserId === "102" ? Object.assign({}, u, { email: null }) : u,
          ),
        };
        f.snapshot = await read();
        const p = await buildBridgePlan(f);
        assert.equal(p.counts["excluded-suppressed"], 1);
        assert.equal(p.counts.unmatched, 1);
        assert.equal(
          p.ops.some((op) => ["101", "102"].includes(op.subject.railsUserId)),
          false,
        );
        const result = await apply(p);
        assert.equal(result.written, 3);
        f.snapshot = await read();
        assert.equal(
          f.snapshot.entitlements.some(
            (row) => row.userId === ids.user("101") || row.userId === ids.user("102"),
          ),
          false,
        );
        f.rails = { ...f.rails, users: sourceUsers };
      },
    );
    await t.test(
      "pending deletion newly discovered at apply never writes its frozen grant",
      async () => {
        f.snapshot = await read();
        const plan = await buildBridgePlan(f);
        f.inputs.pending.hmacs.push(await suppressionHmac("u102@example.test", BRIDGE_KEY));
        const result = await apply(plan);
        assert.equal(result.excluded, 1);
        assert.equal(result.written, 0);
        f.inputs.pending.hmacs = [];
      },
    );
    await t.test(
      "every written physical row reads back exactly; rerunning the frozen plan is a no-op",
      async () => {
        f.snapshot = await read();
        const plan = await buildBridgePlan(f);
        const applied = await apply(plan);
        assert.equal(applied.written, 1);
        assert.equal(applied.readback, 1);
        const again = await apply(plan);
        assert.equal(again.written, 0);
        assert.equal(again.alreadyApplied, 1);
        f.snapshot = await read();
        assert.equal((await buildBridgePlan(f)).ops.length, 0);
        assert.equal((await bridgeMismatch(f)).alarm, false);
      },
    );
    await t.test(
      "SELECT-only plan cannot write, and partial write/readback failure physically rolls back",
      async () => {
        await db.execute("SET SESSION TRANSACTION READ ONLY");
        await db.beginTransaction();
        await read();
        await assert.rejects(
          db.execute("UPDATE egghead_User SET role = 'banned' WHERE id = ?", [ids.user("104")]),
        );
        await db.rollback();
        await db.execute("SET SESSION TRANSACTION READ WRITE");
        await db.execute(
          "UPDATE egghead_Entitlement SET expiresAt = '2026-11-20 12:00:00' WHERE userId = ?",
          [ids.user("104")],
        );
        f.snapshot = await read();
        const p = await buildBridgePlan(f);
        assert.equal(p.counts.extend, 1);
        const failing: BridgeStore = {
          transaction: (work) =>
            store.transaction((tx) =>
              work({
                ...tx,
                write: async (op) => {
                  await tx.write(op);
                  throw new Error("synthetic post-write fault");
                },
              }),
            ),
        };
        await assert.rejects(apply(p, failing), /post-write/);
        f.snapshot = await read();
        assert.equal(
          f.snapshot.entitlements.find((row) => row.userId === ids.user("104"))?.expiresAt,
          "2026-11-20T12:00:00.000Z",
        );
        await apply(p);
      },
    );
    await t.test(
      "exhausted-retry sources preserve their physical expiry and never advance at apply",
      async () => {
        const seat = ids.seatEntitlement("9001", "8005");
        await db.execute(
          "UPDATE egghead_Entitlement SET expiresAt = '2026-11-20 12:00:00' WHERE id = ?",
          [seat],
        );
        f.snapshot = await read();
        const p = await buildBridgePlan(f);
        f.inputs.exhausted.pairs = [
          { stripeSubscriptionId: "sub_synthetic_exhausted", railsAccountSubscriptionId: "9001" },
        ];
        assert.equal((await apply(p)).exhausted, 1);
        f.snapshot = await read();
        assert.equal((await buildBridgePlan(f)).counts["excluded-exhausted"], 1);
        assert.equal(
          f.snapshot.entitlements.find((row) => row.id === seat)?.expiresAt,
          "2026-11-20T12:00:00.000Z",
        );
        f.inputs.exhausted.pairs = [];
        await apply(p);
      },
    );
    await t.test(
      "existing shared seats retain organization scope, but a new nonpaying flagged peer holds the frozen update",
      async () => {
        const seat = ids.seatEntitlement("9001", "8005");
        await db.execute(
          "UPDATE egghead_Entitlement SET organizationId = ?, expiresAt = '2026-11-20 12:00:00' WHERE id = ?",
          [ids.org("7001"), seat],
        );
        f.snapshot = await read();
        const p = await buildBridgePlan(f);
        assert.equal(p.counts.extend, 1);
        assert.equal(p.ops[0]?.after.organizationId, ids.org("7001"));
        await db.execute(
          "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById, fields) VALUES ('synthetic-peer', ?, ?, ?, ?)",
          [
            ids.org("7001"),
            ids.user("104"),
            ids.user("104"),
            JSON.stringify({
              hasAccountMemberRole: "true",
              legacyRailsUserId: "104",
              legacyRailsAccountId: "7001",
            }),
          ],
        );
        await assert.rejects(apply(p), /authorized/);
        f.snapshot = await read();
        assert.equal((await buildBridgePlan(f)).counts.ambiguous, 1);
        assert.ok((await bridgeMismatch(f)).sharedReach > 0);
        assert.equal(
          f.snapshot.entitlements.find((row) => row.id === seat)?.expiresAt,
          "2026-11-20T12:00:00.000Z",
        );
        await db.execute("DELETE FROM egghead_OrganizationMembership WHERE id = 'synthetic-peer'");
        await apply(p);
        f.snapshot = await read();
        assert.equal(
          f.snapshot.entitlements.find((row) => row.id === seat)?.organizationId,
          ids.org("7001"),
        );
        // Restore only this run's fixture to the subject-only shape for subsequent cases.
        await db.execute("UPDATE egghead_Entitlement SET organizationId = NULL WHERE id = ?", [
          seat,
        ]);
      },
    );
    await t.test(
      "new mappings discovered at apply prevent expiry writes even while writer flag is off",
      async () => {
        const seat = ids.seatEntitlement("9001", "8005");
        await db.execute(
          "UPDATE egghead_Entitlement SET expiresAt = '2026-11-20 12:00:00' WHERE id = ?",
          [seat],
        );
        f.snapshot = await read();
        const p = await buildBridgePlan(f);
        assert.equal(p.counts.extend, 1);
        await db.execute(
          "INSERT INTO GrantSubscriptionMap VALUES ('sub_synthetic_bridge', '9001')",
        );
        assert.equal((await apply(p)).writerOwned, 1);
        f.snapshot = await read();
        assert.equal(
          f.snapshot.entitlements.find((row) => row.id === seat)?.expiresAt,
          "2026-11-20T12:00:00.000Z",
        );
        assert.equal((await buildBridgePlan(f)).mappedExpiringWriterOff, 1);
      },
    );
    await t.test(
      "CLI plan, explicit apply and independent readback use frozen hashes and custody-only files",
      async () => {
        const directory = await mkdtemp(
          resolve(process.env["TMPDIR"] ?? "/home/joel/.cache", "access-bridge-cli-"),
        );
        const asOf = new Date().toISOString();
        const manifest = { ...f.rails.manifest, exportedAt: asOf };
        const source = [
          ...f.rails.users,
          ...f.rails.roleGrants,
          ...f.rails.basicGrants,
          ...f.rails.subscriptions,
          ...f.rails.purchases,
          ...f.rails.proHolders,
          ...f.rails.backingGrants,
          manifest,
        ]
          .map((line) => JSON.stringify(line))
          .join("\n");
        await writeFile(resolve(directory, "rails.jsonl"), source, { mode: 0o600 });
        await writeFile(
          resolve(directory, "pending.json"),
          JSON.stringify({ ...f.inputs.pending, generatedAt: asOf }),
          { mode: 0o600 },
        );
        await writeFile(
          resolve(directory, "open.json"),
          JSON.stringify({ ...f.inputs.open, generatedAt: asOf }),
          { mode: 0o600 },
        );
        await writeFile(resolve(directory, "canaries.json"), JSON.stringify(f.inputs.canaries), {
          mode: 0o600,
        });
        await writeFile(
          resolve(directory, "exhausted.json"),
          JSON.stringify({
            capturedAt: asOf,
            pairs: [
              {
                stripeSubscriptionId: "sub_synthetic_suffix_ABC123",
                railsAccountSubscriptionId: "9999",
              },
            ],
          }),
          { mode: 0o600 },
        );
        const reader = resolve(directory, "pending-reader.mjs");
        await writeFile(
          reader,
          '#!/usr/bin/env node\nconsole.log(JSON.stringify({format:"egghead-bridge-pending/v1",generatedAt:new Date().toISOString(),coverage:["queues","scheduled","retry","dead"],hmacs:[]}));\n',
          { mode: 0o700 },
        );
        const environment = {
          ACCESS_BRIDGE_DATABASE_URL: raw,
          ACCESS_BRIDGE_READER_USERNAME: "root",
          ACCESS_BRIDGE_WRITER_USERNAME: "root",
          EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: BRIDGE_KEY,
          EGGHEAD_GRANT_WRITER_ENABLED: "0",
        };
        const previous = Object.fromEntries(
          Object.keys(environment).map((name) => [name, process.env[name]]),
        );
        Object.assign(process.env, environment);
        try {
          const base = [
            "--export",
            resolve(directory, "rails.jsonl"),
            "--pending",
            resolve(directory, "pending.json"),
            "--open",
            resolve(directory, "open.json"),
            "--canaries",
            resolve(directory, "canaries.json"),
            "--exhausted",
            resolve(directory, "exhausted.json"),
            "--plan",
            resolve(directory, "plan.json"),
          ];
          const alarms: boolean[] = [];
          const notify = async (mismatch: Awaited<ReturnType<typeof bridgeMismatch>>) => {
            alarms.push(mismatch.alarm);
          };
          const planResult = await runAccessBridge(
            [
              ...base,
              "--held",
              resolve(directory, "plan-held.json"),
              "--receipt",
              resolve(directory, "plan-receipt.json"),
            ],
            notify,
          );
          assert.ok("hash" in planResult);
          const hash = planResult.hash;
          assert.equal(typeof hash, "string");
          if (!hash) throw new Error("CLI did not return a frozen hash");
          assert.equal(alarms.length, 0);
          const applyResult = await runAccessBridge(
            [
              ...base,
              "--command",
              "apply",
              "--apply",
              "--hash",
              hash,
              "--pending-reader",
              reader,
              "--held",
              resolve(directory, "apply-held.json"),
              "--receipt",
              resolve(directory, "apply-receipt.json"),
            ],
            notify,
          );
          assert.ok("applied" in applyResult);
          assert.equal(applyResult.applied?.written, 0);
          assert.equal(applyResult.mismatch?.alarm, false);
          const readback = await runAccessBridge(
            [
              ...base,
              "--command",
              "readback",
              "--hash",
              hash,
              "--held",
              resolve(directory, "readback-held.json"),
              "--receipt",
              resolve(directory, "readback-receipt.json"),
            ],
            notify,
          );
          assert.ok("mismatch" in readback);
          assert.equal(readback.mismatch?.alarm, false);
          assert.equal(/example\.test|eh_user|hmac/.test(JSON.stringify(readback)), false);
          assert.equal(
            (await readFile(resolve(directory, "plan.json"), "utf8")).includes(BRIDGE_KEY),
            false,
          );
          const receipt = await readFile(resolve(directory, "apply-receipt.json"), "utf8");
          assert.equal(receipt.includes("ABC123"), true);
          assert.equal(receipt.includes("sub_synthetic_suffix"), false);
          assert.equal(applyResult.railsRepeatableReadAt, asOf);
          assert.deepEqual(alarms, [false, false]);
        } finally {
          for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }
      },
    );
    await t.test("missing suppression table refuses the entire SELECT snapshot", async () => {
      await db.execute("RENAME TABLE egghead_ErasureSuppression TO synthetic_suppression_hidden");
      await assert.rejects(read());
      await db.execute("RENAME TABLE synthetic_suppression_hidden TO egghead_ErasureSuppression");
    });
    // Source fixtures are never mutated by the bridge. All five people and one seat remain.
    assert.equal((await read()).users.length, 5);
    assert.equal((await read()).memberships.length, 1);
  } finally {
    await db.end();
  }
});
