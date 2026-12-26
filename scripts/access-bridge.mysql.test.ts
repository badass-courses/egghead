// Opt-in physical MySQL 8 proof. Only a new disposable loopback *_test schema.
// ACCESS_BRIDGE_MYSQL_URL=mysql://root@127.0.0.1:<port>/access_bridge_<unique>_test
// pnpm exec tsx --tsconfig apps/web/tsconfig.json --test scripts/access-bridge.mysql.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { mkdtemp, writeFile, readFile, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { resolve } from "node:path";
import { runAccessBridge } from "./access-bridge";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { FIXTURE_DDL, ids } from "./access-delta.fixtures";
import { bridgeFixture, BRIDGE_KEY } from "./access-bridge.test";
import { privateScratchRoot } from "./private-scratch";
import { applyBridgePlan, type BridgeStore } from "../apps/web/src/access/access-bridge-apply";
import { buildBridgePlan, bridgeMismatch } from "../apps/web/src/access/access-bridge-plan";
import {
  bridgeTarget,
  BRIDGE_MYSQL_INTEGER_OPTIONS,
  bridgeRows,
  readBridgeSnapshot,
  bridgeMysqlStore,
} from "../apps/web/src/access/access-bridge-mysql";
import {
  sequenceBridge,
  parseBridgePlan,
  bridgeHash,
  canonicalBridge,
} from "../apps/web/src/access/access-bridge-model";
const exec = promisify(execFile);

const raw = process.env["ACCESS_BRIDGE_MYSQL_URL"];
if (!raw)
  throw new Error("ACCESS_BRIDGE_MYSQL_URL must name a fresh disposable local *_test schema");
const guarded = bridgeTarget(raw, "root", "root");
if (!guarded.local || !/^[a-z0-9_]+_test$/.test(guarded.url.pathname.slice(1)))
  throw new Error("Physical bridge suite refuses nonlocal or non-test schemas");

const handoverFields = (state: string) => ({
  handover: { state, sourceId: "9001", organizationId: ids.org("7001") },
});

await test("physical MySQL grant-only refresh: exclusions, concurrent custody changes, readback and no-op rerun", async (t) => {
  const db = await mysql.createConnection({
    host: guarded.url.hostname,
    port: Number(guarded.url.port || 3306),
    user: decodeURIComponent(guarded.url.username),
    password: decodeURIComponent(guarded.url.password),
    ...BRIDGE_MYSQL_INTEGER_OPTIONS,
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
    // FIXTURE_DDL creates GrantSubscriptionMap as in its migration (R5).
    await sequenceBridge(FIXTURE_DDL, (ddl) => db.execute(ddl));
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
      "a plan and a batch both read the teams CourseBuilder owns, and refuse a marker they can't read",
      async () => {
        const insert = (id: string, fields: unknown) =>
          db.execute(
            "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, fields) VALUES (?, ?, 'p', 'm', ?)",
            [id, ids.org("7001"), JSON.stringify(fields)],
          );
        const batch = () => store.transaction((tx) => tx.snapshot([]));
        const adopted = [{ sourceId: "9001", organizationId: ids.org("7001") }];
        await insert("plain", { seats: 1 });
        await insert("released", handoverFields("released"));
        assert.deepEqual((await read()).handedOver, []);
        await insert("adopted", handoverFields("adopted"));
        assert.deepEqual((await read()).handedOver, adopted);
        assert.deepEqual((await batch()).handedOver, adopted);
        await db.execute("DELETE FROM egghead_Subscription WHERE id = 'adopted'");
        // The same marker, stored as a JSON string.
        await insert("adopted", JSON.stringify(handoverFields("adopted")));
        assert.deepEqual((await read()).handedOver, adopted);
        assert.deepEqual((await batch()).handedOver, adopted);
        await db.execute("DELETE FROM egghead_Subscription WHERE id = 'adopted'");
        await insert("broken", { handover: { state: "adopted" } });
        await assert.rejects(read(), /does not parse/);
        await assert.rejects(batch(), /does not parse/);
        await db.execute("DELETE FROM egghead_Subscription");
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
          [ids.user("105")],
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
          f.snapshot.entitlements.find((row) => row.userId === ids.user("105"))?.expiresAt,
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
      "SQL and planner both refuse shortening and NULL replacement; SQL also pins org and membership scope",
      async () => {
        const seatId = ids.seatEntitlement("9001", "8005");
        await db.execute(
          "UPDATE egghead_Entitlement SET expiresAt = '2026-11-20 12:00:00' WHERE id = ?",
          [seatId],
        );
        f.snapshot = await read();
        const plan = await buildBridgePlan(f);
        const op = plan.ops.find((row) => row.after.id === seatId);
        assert.ok(op?.before);
        assert.deepEqual(
          (await read()).entitlements.find((row) => row.id === seatId),
          op.before,
        );
        const affected: number[] = [];
        const boundary = bridgeMysqlStore(
          {
            execute: async (sql, values) => {
              const reply = await db.execute(sql, values);
              if (sql.startsWith("UPDATE egghead_Entitlement"))
                affected.push(
                  z.tuple([z.object({ affectedRows: z.number() }), z.unknown()]).parse(reply)[0]
                    .affectedRows,
                );
              return reply;
            },
            beginTransaction: () => db.beginTransaction(),
            commit: () => db.commit(),
            rollback: () => db.rollback(),
          },
          false,
        );
        await sequenceBridge(["2026-11-19T12:00:00.000Z", null], async (expiresAt) => {
          assert.equal(
            await boundary.transaction((tx) =>
              tx.write({ ...op, after: { ...op.after, expiresAt } }),
            ),
            "held",
          );
          assert.deepEqual(
            (await read()).entitlements.find((row) => row.id === seatId),
            op.before,
          );
        });
        assert.deepEqual(affected, [0, 0]);
        const orgAdd = {
          ...op,
          kind: "add" as const,
          before: null,
          after: {
            ...op.after,
            id: "synthetic-forbidden-org-add",
            organizationId: ids.org("7001"),
          },
        };
        await assert.rejects(
          boundary.transaction((tx) => tx.write(orgAdd)),
          /organization-scoped/,
        );
        assert.equal(
          (await read()).entitlements.some((row) => row.id === orgAdd.after.id),
          false,
        );
        await db.execute("UPDATE egghead_Entitlement SET expiresAt = NULL WHERE id = ?", [seatId]);
        f.snapshot = await read();
        assert.equal((await buildBridgePlan(f)).counts["would-shorten-or-end"], 1);
        assert.equal(await store.transaction((tx) => tx.write(op)), "held");
        assert.equal((await read()).entitlements.find((row) => row.id === seatId)?.expiresAt, null);
        await db.execute(
          "UPDATE egghead_Entitlement SET expiresAt = '2027-01-01 00:00:00' WHERE id = ?",
          [seatId],
        );
        f.snapshot = await read();
        assert.equal((await buildBridgePlan(f)).counts["would-shorten-or-end"], 1);
        assert.equal(await store.transaction((tx) => tx.write(op)), "held");
        assert.equal(
          (await read()).entitlements.find((row) => row.id === seatId)?.expiresAt,
          "2027-01-01T00:00:00.000Z",
        );
        await db.execute(
          "UPDATE egghead_Entitlement SET expiresAt = '2026-11-20 12:00:00', organizationId = ? WHERE id = ?",
          [ids.org("7001"), seatId],
        );
        assert.equal(await store.transaction((tx) => tx.write(op)), "held");
        await db.execute(
          "UPDATE egghead_Entitlement SET organizationId = NULL, organizationMembershipId = NULL WHERE id = ?",
          [seatId],
        );
        assert.equal(await store.transaction((tx) => tx.write(op)), "held");
        await db.execute(
          "UPDATE egghead_Entitlement SET organizationMembershipId = ? WHERE id = ?",
          [ids.membership("8005"), seatId],
        );
        assert.equal(await store.transaction((tx) => tx.write(op)), "written");
        await db.execute(
          "UPDATE egghead_Entitlement SET expiresAt = '2026-11-20 12:00:00' WHERE userId = ?",
          [ids.user("104")],
        );
        f.snapshot = await read();
        const openEnded = await buildBridgePlan(f);
        assert.equal(openEnded.counts.would_become_open_ended, 1);
        assert.equal(
          openEnded.held.find((row) => row.userId === ids.user("104"))?.reason,
          "would_become_open_ended",
        );
        // Restore only this test's synthetic permanent grant; not a bridge write.
        await db.execute("UPDATE egghead_Entitlement SET expiresAt = NULL WHERE userId = ?", [
          ids.user("104"),
        ]);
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
        assert.equal((await apply(p)).heldCount, 1);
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
      "shared-org apply rechecks a paying peer's fresh exclusion and locked seat, not the plan verdict",
      async () => {
        const originalRails = f.rails;
        const originalOpen = structuredClone(f.inputs.open);
        const subscription = f.rails.subscriptions[0];
        assert.ok(subscription);
        const memberId = ids.membership("8004");
        const peerSeat = ids.seatEntitlement("9001", "8004");
        try {
          // This case exercises bridge ownership; restore the preceding
          // mapping-race fixture after its assertions finish.
          await db.execute("DELETE FROM GrantSubscriptionMap WHERE sourceId = '9001'");
          f.rails = Object.assign({}, f.rails, {
            subscriptions: [
              Object.assign({}, subscription, {
                members: [
                  ...subscription.members,
                  {
                    railsAccountUserId: "8004",
                    railsUserId: "104",
                    hasMemberRole: true,
                    hasOwnerRole: false,
                    createdAt: null,
                  },
                ],
              }),
            ],
          });
          await db.execute(
            "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById, role, fields) VALUES (?, ?, ?, ?, 'member', ?)",
            [
              memberId,
              ids.org("7001"),
              ids.user("104"),
              ids.user("104"),
              JSON.stringify({
                legacyRailsUserId: "104",
                legacyRailsAccountId: "7001",
                hasAccountMemberRole: true,
              }),
            ],
          );
          f.snapshot = await read();
          await apply(await buildBridgePlan(f));
          await db.execute(
            "UPDATE egghead_Entitlement SET expiresAt = '2026-11-20 12:00:00', organizationId = ? WHERE id = ?",
            [ids.org("7001"), ids.seatEntitlement("9001", "8005")],
          );
          f.snapshot = await read();
          const plan = await buildBridgePlan(f);
          assert.equal(plan.counts.extend, 1);
          f.inputs.open.hmacs.push(await suppressionHmac("u104@example.test", BRIDGE_KEY));
          const excluded = await apply(plan);
          assert.equal(excluded.written, 0);
          assert.equal(excluded.heldCount, 1);
          f.inputs.open = structuredClone(originalOpen);
          await db.execute(
            "UPDATE egghead_Entitlement SET deletedAt = UTC_TIMESTAMP(3) WHERE id = ?",
            [peerSeat],
          );
          const changedSeat = await apply(plan);
          assert.equal(changedSeat.written, 0);
          assert.equal(changedSeat.heldCount, 1);
          assert.equal(
            (await read()).entitlements.find(
              (row) => row.id === ids.seatEntitlement("9001", "8005"),
            )?.expiresAt,
            "2026-11-20T12:00:00.000Z",
          );
          await db.execute(
            "UPDATE egghead_Entitlement SET deletedAt = NULL, metadata = JSON_SET(metadata, '$.bridgeOrganizationId', ?) WHERE id = ?",
            [ids.org("7999"), peerSeat],
          );
          const driftedOrg = await apply(plan);
          assert.equal(driftedOrg.written, 0);
          assert.equal(driftedOrg.heldCount, 1);
          assert.equal(
            (await read()).entitlements.find(
              (row) => row.id === ids.seatEntitlement("9001", "8005"),
            )?.expiresAt,
            "2026-11-20T12:00:00.000Z",
          );
          await db.execute(
            "UPDATE egghead_Entitlement SET metadata = JSON_SET(metadata, '$.bridgeOrganizationId', ?) WHERE id = ?",
            [ids.org("7001"), peerSeat],
          );
          assert.equal((await apply(plan)).written, 1);
        } finally {
          f.rails = originalRails;
          f.inputs.open = originalOpen;
          await db.execute("DELETE FROM egghead_Entitlement WHERE id = ?", [peerSeat]);
          await db.execute("DELETE FROM egghead_OrganizationMembership WHERE id = ?", [memberId]);
          await db.execute("UPDATE egghead_Entitlement SET organizationId = NULL WHERE id = ?", [
            ids.seatEntitlement("9001", "8005"),
          ]);
          await db.execute(
            "INSERT INTO GrantSubscriptionMap VALUES ('sub_synthetic_bridge', '9001')",
          );
        }
      },
    );
    await t.test(
      "a new pre-COMMIT open erasure rolls back the physical batch; a deletion between batches preserves the first commit",
      async () => {
        await db.execute("DELETE FROM egghead_Entitlement WHERE userId = ?", [ids.user("104")]);
        f.snapshot = await read();
        const plan = await buildBridgePlan(f);
        const hmac = await suppressionHmac("u104@example.test", BRIDGE_KEY);
        const changing: BridgeStore = {
          transaction: (work) =>
            store.transaction((tx) =>
              work({
                ...tx,
                write: async (op) => {
                  const result = await tx.write(op);
                  f.inputs.open.hmacs.push(hmac);
                  return result;
                },
              }),
            ),
        };
        await assert.rejects(apply(plan, changing), /before commit/);
        assert.equal(
          (await read()).entitlements.some((row) => row.userId === ids.user("104")),
          false,
        );
        f.inputs.open.hmacs = [];
        await apply(plan);
        await db.execute("DELETE FROM egghead_Entitlement WHERE userId IN (?, ?)", [
          ids.user("102"),
          ids.user("103"),
        ]);
        f.snapshot = await read();
        const race = await buildBridgePlan(f);
        assert.equal(race.ops.length, 2);
        const second = race.ops[1];
        assert.ok(second);
        let commits = 0;
        const interleaved: BridgeStore = {
          transaction: async (work) => {
            const value = await store.transaction(work);
            commits++;
            if (commits === 1)
              f.inputs.pending.hmacs.push(await suppressionHmac(second.subject.email, BRIDGE_KEY));
            return value;
          },
        };
        const result = await applyBridgePlan({
          plan: race,
          rails: f.rails,
          target: f.target,
          store: interleaved,
          loadInputs: async () => f.inputs,
          apply: true,
          batchSize: 1,
        });
        assert.equal(result.written, 1);
        assert.equal(result.excluded, 1);
        const after = await read();
        assert.equal(
          after.entitlements.some((row) => row.id === race.ops[0]?.after.id),
          true,
        );
        assert.equal(
          after.entitlements.some((row) => row.id === second.after.id),
          false,
        );
        f.inputs.pending.hmacs = [];
        await apply(race);
      },
    );
    await t.test(
      "CLI plan, explicit apply and independent readback use frozen hashes and custody-only files",
      async () => {
        const directory = await mkdtemp(resolve(await privateScratchRoot(), "access-bridge-cli-"));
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
          await db.execute("DELETE FROM egghead_Entitlement WHERE userId = ?", [ids.user("104")]);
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
              "--would-shorten-or-end",
              resolve(directory, "plan-would.json"),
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
              "--would-shorten-or-end",
              resolve(directory, "apply-would.json"),
              "--receipt",
              resolve(directory, "apply-receipt.json"),
            ],
            notify,
          );
          assert.ok("applied" in applyResult);
          assert.ok("counts" in planResult);
          assert.equal(planResult.counts.add, 1);
          assert.equal(applyResult.applied?.written, 1);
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
              "--would-shorten-or-end",
              resolve(directory, "readback-would.json"),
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

          // Exercise the actual executable and capture BOTH real output streams.
          // A fake Rat King is first in PATH, so no test can send outward mail.
          const marker = "PRIVATE_LEAK_MARKER_customer@example.test";
          const bin = resolve(directory, "bin");
          await mkdir(bin);
          await writeFile(
            resolve(bin, "ratking"),
            `#!/usr/bin/env node\nconsole.error(${JSON.stringify(marker)}); process.exit(9);\n`,
            { mode: 0o700 },
          );
          const executable = fileURLToPath(import.meta.resolve("tsx/cli"));
          const childEnv = {
            ...process.env,
            ...environment,
            PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          };
          const capture = async (args: string[], env: NodeJS.ProcessEnv = childEnv) => {
            try {
              const result = await exec(
                process.execPath,
                [
                  executable,
                  "--tsconfig",
                  "apps/web/tsconfig.json",
                  "scripts/access-bridge.ts",
                  ...args,
                ],
                { env, timeout: 30_000, maxBuffer: 65536 },
              );
              return { code: 0, ...result };
            } catch (error) {
              return z
                .object({ code: z.number(), stdout: z.string(), stderr: z.string() })
                .parse(error);
            }
          };
          const noLeak = (result: { stdout: string; stderr: string }) => {
            const output = result.stdout + result.stderr;
            [
              marker,
              "PRIVATE_LEAK_MARKER",
              BRIDGE_KEY,
              "sub_synthetic_suffix_ABC123",
              "u104@example.test",
              ids.user("104"),
            ].forEach((privateValue) => assert.equal(output.includes(privateValue), false));
            const parsed = result.stdout
              ? z.record(z.string(), z.unknown()).parse(JSON.parse(result.stdout))
              : {};
            const { hash: publicHash, ...payload } = parsed;
            // Only the explicitly public approved-plan hash is exempt. Every
            // other field and all stderr are swept, not just seeded values.
            const swept =
              (typeof publicHash === "string" && /^[a-f0-9]{64}$/.test(publicHash)
                ? JSON.stringify(payload)
                : result.stdout) + result.stderr;
            assert.doesNotMatch(swept, /[^\s"'<>@]+@[^\s"'<>@]+\.[^\s"'<>@]+/);
            assert.doesNotMatch(swept, /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/i);
            assert.doesNotMatch(swept, /[a-f0-9]{32,}/i);
          };
          const refused = (result: { code: number; stdout: string; stderr: string }) => {
            noLeak(result);
            assert.equal(result.code, 1);
            assert.equal(result.stdout, "");
            assert.match(result.stderr, /earlier batches may have committed/);
            assert.match(result.stderr, /readback/);
          };
          const outputs = (name: string) => [
            "--held",
            resolve(directory, `${name}-held.json`),
            "--would-shorten-or-end",
            resolve(directory, `${name}-would.json`),
            "--receipt",
            resolve(directory, `${name}-receipt.json`),
          ];
          const executablePlan = resolve(directory, "executable-plan.json");
          const cliBase = [...base.slice(0, -2), "--plan", executablePlan];
          await db.execute("DELETE FROM egghead_Entitlement WHERE userId = ?", [ids.user("104")]);
          const planned = await capture([...cliBase, ...outputs("executable-plan")]);
          noLeak(planned);
          assert.equal(planned.code, 0);
          const approved = z
            .object({ hash: z.string(), counts: z.object({ add: z.literal(1) }) })
            .parse(JSON.parse(planned.stdout));
          assert.equal(approved.hash, bridgeHash(await readFile(executablePlan, "utf8")));
          const applyArgs = [...cliBase, "--command", "apply", "--apply"];
          refused(
            await capture([
              ...applyArgs,
              "--hash",
              "0".repeat(64),
              "--pending-reader",
              reader,
              ...outputs("wrong-hash"),
            ]),
          );
          refused(
            await capture([...applyArgs, "--pending-reader", reader, ...outputs("missing-hash")]),
          );
          refused(
            await capture([
              ...applyArgs,
              "--hash",
              approved.hash,
              "--pending-reader",
              reader,
              "--batch-size",
              "51",
              ...outputs("oversized-batch"),
            ]),
          );
          assert.equal(
            (await read()).entitlements.some((row) => row.userId === ids.user("104")),
            false,
          );
          const brokenExport = resolve(directory, "bad-export.jsonl");
          await writeFile(brokenExport, JSON.stringify({ email: marker }), { mode: 0o600 });
          refused(
            await capture([
              ...cliBase.map((arg) =>
                arg === resolve(directory, "rails.jsonl") ? brokenExport : arg,
              ),
              ...outputs("bad-input"),
            ]),
          );
          const denied = new URL(raw);
          denied.username = "PRIVATE_LEAK_MARKER";
          denied.password = marker;
          refused(
            await capture([...cliBase, ...outputs("driver-error")], {
              ...childEnv,
              ACCESS_BRIDGE_DATABASE_URL: denied.toString(),
              ACCESS_BRIDGE_READER_USERNAME: denied.username,
            }),
          );
          type ReaderScenario =
            | { kind: "steady" }
            | { kind: "fail"; at: number }
            | { kind: "race"; at: number; hmac: string };
          const makeReader = async (name: string, scenario: ReaderScenario) => {
            const counter = resolve(directory, `${name}-counter`);
            const path = resolve(directory, name);
            const program = `#!/usr/bin/env node\nimport fs from 'node:fs';\nconst counter = ${JSON.stringify(counter)}; const rule = ${JSON.stringify(scenario)}; const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) + 1 : 1; fs.writeFileSync(counter, String(n), { mode: 0o600 }); if (rule.kind === 'fail' && n === rule.at) { console.error(${JSON.stringify(marker)}); process.exit(1); } const frame = ${JSON.stringify(f.inputs.pending)}; frame.generatedAt = new Date().toISOString(); if (rule.kind === 'race' && n >= rule.at) frame.hmacs.push(rule.hmac); console.log(JSON.stringify(frame));\n`;
            await writeFile(path, program, { mode: 0o700 });
            return { path, counter };
          };
          const initialFailure = await makeReader("initial-failing-reader.mjs", {
            kind: "fail",
            at: 1,
          });
          refused(
            await capture([
              ...applyArgs,
              "--hash",
              approved.hash,
              "--pending-reader",
              initialFailure.path,
              ...outputs("reader-failure"),
            ]),
          );
          const commitFailure = await makeReader("commit-failing-reader.mjs", {
            kind: "fail",
            at: 4,
          });
          refused(
            await capture([
              ...applyArgs,
              "--hash",
              approved.hash,
              "--pending-reader",
              commitFailure.path,
              ...outputs("commit-reader-failure"),
            ]),
          );
          assert.equal(await readFile(commitFailure.counter, "utf8"), "4");
          assert.equal(
            (await read()).entitlements.some((row) => row.userId === ids.user("104")),
            false,
          );
          const steady = await makeReader("steady-reader.mjs", { kind: "steady" });
          const written = await capture([
            ...applyArgs,
            "--hash",
            approved.hash,
            "--pending-reader",
            steady.path,
            "--batch-size",
            "1",
            ...outputs("executable-apply"),
          ]);
          noLeak(written);
          assert.equal(written.code, 0);
          assert.equal(
            z
              .object({ applied: z.object({ written: z.number() }) })
              .parse(JSON.parse(written.stdout)).applied.written,
            1,
          );
          assert.equal(await readFile(steady.counter, "utf8"), "5");

          // Two real batches: the second subject becomes pending only after
          // the first batch has committed. The first remains, the second skips.
          await db.execute("DELETE FROM egghead_Entitlement WHERE userId IN (?, ?)", [
            ids.user("102"),
            ids.user("103"),
          ]);
          const racePlanPath = resolve(directory, "executable-race-plan.json");
          const raceBase = cliBase.map((arg) => (arg === executablePlan ? racePlanPath : arg));
          const racePlanning = await capture([...raceBase, ...outputs("race-plan")]);
          noLeak(racePlanning);
          assert.equal(racePlanning.code, 0);
          const raceHash = z
            .object({ hash: z.string() })
            .parse(JSON.parse(racePlanning.stdout)).hash;
          const racePlan = parseBridgePlan(await readFile(racePlanPath, "utf8"), raceHash);
          assert.equal(racePlan.ops.length, 2);
          const second = racePlan.ops[1];
          assert.ok(second);
          const raceReader = await makeReader("racing-reader.mjs", {
            kind: "race",
            at: 5,
            hmac: await suppressionHmac(second.subject.email, BRIDGE_KEY),
          });
          const raced = await capture([
            ...raceBase,
            "--command",
            "apply",
            "--apply",
            "--hash",
            raceHash,
            "--pending-reader",
            raceReader.path,
            "--batch-size",
            "1",
            ...outputs("race-apply"),
          ]);
          noLeak(raced);
          assert.equal(raced.code, 0);
          const raceCounts = z
            .object({ applied: z.object({ written: z.number(), excluded: z.number() }) })
            .parse(JSON.parse(raced.stdout));
          assert.equal(raceCounts.applied.written, 1);
          assert.equal(raceCounts.applied.excluded, 1);
          assert.equal(await readFile(raceReader.counter, "utf8"), "7");
          const racedRows = await read();
          assert.equal(
            racedRows.entitlements.some((row) => row.id === racePlan.ops[0]?.after.id),
            true,
          );
          assert.equal(
            racedRows.entitlements.some((row) => row.id === second.after.id),
            false,
          );
          const completed = await capture([
            ...raceBase,
            "--command",
            "apply",
            "--apply",
            "--hash",
            raceHash,
            "--pending-reader",
            reader,
            ...outputs("race-completion"),
          ]);
          noLeak(completed);
          assert.equal(completed.code, 0);

          // Transport stderr may contain customer-shaped data; none escapes.
          const suppressed = await suppressionHmac("u104@example.test", BRIDGE_KEY);
          await db.execute(
            "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'synthetic-leak-test', UTC_TIMESTAMP(3))",
            [suppressed],
          );
          refused(
            await capture([
              ...cliBase,
              "--command",
              "readback",
              "--hash",
              approved.hash,
              ...outputs("ratking-failure"),
            ]),
          );
          await db.execute("DELETE FROM egghead_ErasureSuppression WHERE hmac = ?", [suppressed]);
        } finally {
          for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }
      },
    );
    await t.test(
      "source-bound returned provenance enables only access; re-arm before FIRST apply wins",
      async () => {
        const hash = await suppressionHmac("u101@example.test", BRIDGE_KEY);
        const at = new Date(f.inputs.now).toISOString().slice(0, 23).replace("T", " ");
        await db.execute(
          "UPDATE egghead_ErasureSuppression SET liftedAt=?,railsReturnedAt=?,railsReturnedUserId='101',reErasedAt=NULL WHERE hmac=?",
          [at, at, hash],
        );
        f.snapshot = await read();
        const frozen = await buildBridgePlan(f);
        assert.equal(
          frozen.ops.some((op) => op.subject.railsUserId === "101"),
          true,
        );
        await db.execute(
          "UPDATE egghead_ErasureSuppression SET liftedAt=NULL,railsReturnedAt=NULL,railsReturnedUserId=NULL,reErasedAt=? WHERE hmac=?",
          [at, hash],
        );
        assert.equal(
          (await read()).entitlements.some((row) => row.userId === ids.user("101")),
          false,
        );
        const beforeFirstApply = canonicalBridge(await read());
        const refused = await apply(frozen);
        assert.equal(refused.excluded, 1);
        assert.equal(refused.written, 0);
        assert.equal(canonicalBridge(await read()), beforeFirstApply);
        assert.equal(
          (await read()).entitlements.some((row) => row.userId === ids.user("101")),
          false,
        );
        await db.execute(
          "UPDATE egghead_ErasureSuppression SET liftedAt=?,railsReturnedAt=?,railsReturnedUserId='101',reErasedAt=NULL WHERE hmac=?",
          [at, at, hash],
        );
        f.snapshot = await read();
        const authorized = await buildBridgePlan(f);
        assert.equal((await apply(authorized)).written, 1);
        assert.equal(
          (await read()).entitlements.some((row) => row.userId === ids.user("101")),
          true,
        );
        assert.equal(
          (await bridgeRows(db, "SELECT hmac FROM egghead_ErasureSuppression WHERE hmac=?", [hash]))
            .length,
          1,
        );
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
