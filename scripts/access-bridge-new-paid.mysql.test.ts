import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { mkdtemp, readFile, writeFile, stat, readdir, lstat } from "node:fs/promises";
import { resolve } from "node:path";
import mysql from "mysql2/promise";
import { FIXTURE_DDL } from "./access-delta.fixtures";
import { privateScratchRoot } from "./private-scratch";
import { bridgeFixture, BRIDGE_NOW, BRIDGE_TARGET } from "./access-bridge.test";
import { newPaidFixture, threePaidFixture } from "./access-bridge-new-paid.test";
import { runAccessBridge } from "./access-bridge";
import { runNewPaidRollback } from "./access-bridge-new-paid-rollback";
import { buildNewPaidPlan, freezePaidPlan } from "../apps/web/src/access/access-bridge-new-paid";
import { buildBridgePlan, bridgeMismatch } from "../apps/web/src/access/access-bridge-plan";
import {
  applyNewPaidPlan,
  parsePaidReceipt,
  previewPaidRollback,
  rollbackNewPaid,
  readPaidUser,
  readPaidBindings,
  readPaidOrganization,
  type PaidJournalEvent,
  type PaidPreviewDb,
  paidJournalEvent,
} from "../apps/web/src/access/access-bridge-new-paid-store";
import {
  bridgeTarget,
  BRIDGE_MYSQL_INTEGER_OPTIONS,
  readBridgeSnapshot,
  bridgeRows,
  type BridgeDb,
} from "../apps/web/src/access/access-bridge-mysql";
import {
  bridgeHash,
  sequenceBridge,
  canonicalBridge,
} from "../apps/web/src/access/access-bridge-model";
import { inventory, queryRows, identifier } from "./erasure-cb-store";
import { discover } from "./erasure-cb-reads";
import { buildPlan as buildErasurePlan, type Snapshot } from "./erasure-cb-model";
import { projectionIds } from "../apps/web/src/access/rails-access-delta";
import { suppressionHmac } from "@egghead/core/erasure-suppression";

const raw = process.env["ACCESS_BRIDGE_MYSQL_URL"];
if (!raw) throw new Error("physical new-paid proof requires disposable MySQL URL");
const guarded = bridgeTarget(raw, "root", "root");
if (!guarded.local || !/^[a-z0-9_]+_test$/.test(guarded.url.pathname.slice(1)))
  throw new Error("physical new-paid proof refuses nonlocal target");
let sequence = 0;
async function physical(
  configure?: (f: Awaited<ReturnType<typeof newPaidFixture>>) => void | Promise<void>,
  boundRailsUserId?: string,
) {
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
  sequence++;
  const schema = `access_bridge_paid_${Date.now()}_${sequence}_test`;
  await db.execute(`CREATE DATABASE \`${schema}\``);
  await db.changeUser({ database: schema });
  await db.execute("SET time_zone = '+00:00'");
  // FIXTURE_DDL creates GrantSubscriptionMap as in its migration (R5).
  await sequenceBridge(FIXTURE_DDL, (ddl) => db.execute(ddl));
  await sequenceBridge(
    ["Session", "Account", "ResourceProgress", "Purchase", "MerchantCustomer"],
    (name) =>
      db.execute(
        `CREATE TABLE egghead_${name} (id varchar(191) PRIMARY KEY, userId varchar(255), INDEX(userId)) ENGINE=InnoDB`,
      ),
  );
  const f = await newPaidFixture(Date.now() - 500);
  if (configure) await configure(f);
  if (boundRailsUserId) {
    const source = f.rails.users.find((user) => user.railsUserId === boundRailsUserId);
    assert.ok(source?.email);
    await db.execute(
      "INSERT INTO egghead_User (id, email, name, fields) VALUES (?, ?, 'Preserve existing person', ?)",
      [
        projectionIds.user(boundRailsUserId),
        source.email,
        JSON.stringify({ legacyRailsUserId: boundRailsUserId }),
      ],
    );
  }
  const canary = f.inputs.canaries[0];
  assert.ok(canary);
  await db.execute(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'synthetic', UTC_TIMESTAMP(3))",
    [canary.hmac],
  );
  f.snapshot = await readBridgeSnapshot(db, false);
  const plan = freezePaidPlan(await buildNewPaidPlan(f)).plan;
  assert.ok(plan.ops.length > 0);
  const op = plan.ops[0];
  assert.ok(op);
  const receiptId = randomUUID();
  const events: PaidJournalEvent[] = [
    {
      type: "header",
      format: "egghead-new-paid-receipt/v2",
      receiptId,
      target: f.target,
      planHash: freezePaidPlan(Object.assign({}, plan, { held: [] })).hash,
      startedAt: new Date().toISOString(),
    },
  ];
  const hooks: {
    afterJournal?: (event: PaidJournalEvent) => Promise<void>;
    beforeInput?: (capture: number) => Promise<void>;
  } = {};
  let captures = 0;
  const loadInputs = async () => {
    await hooks.beforeInput?.(++captures);
    const pending = Object.assign({}, f.inputs.pending, { generatedAt: new Date().toISOString() });
    return Object.assign({}, f.inputs, { pending, now: Date.now() });
  };
  const readPaid = async () => ({
    evidence: Object.assign({}, f.evidence, { capturedAt: new Date().toISOString() }),
    cardTesting: f.cardTesting,
  });
  const apply = (selected: BridgeDb = db, chosenPlan = plan) =>
    applyNewPaidPlan({
      flag: true,
      approval: "1",
      db: selected,
      writerEnabled: false,
      plan: chosenPlan,
      context: f,
      loadInputs,
      readPaid,
      journal: async (event) => {
        events.push(event);
        await hooks.afterJournal?.(event);
      },
    });
  const receipt = () => {
    const text = `${events.map(canonicalBridge).join("\n")}\n`;
    return parsePaidReceipt(
      text,
      receiptId,
      bridgeHash(text),
      f.target,
      plan,
      freezePaidPlan(Object.assign({}, plan, { held: [] })).hash,
    );
  };
  const rollback = (selected: BridgeDb = db) =>
    rollbackNewPaid({
      flag: true,
      approval: "1",
      db: selected,
      writerEnabled: false,
      receipt: receipt(),
      journal: async () => {},
    });
  return { db, f, plan, op, apply, events, receipt, rollback, hooks };
}

await test("physical paid-user creation is atomic, collision-safe and reversible only with proof", async (t) => {
  await t.test("no mode or approval creates nothing", async () => {
    const p = await physical();
    try {
      await assert.rejects(
        applyNewPaidPlan({
          flag: false,
          approval: "1",
          db: p.db,
          writerEnabled: false,
          plan: p.plan,
          context: p.f,
          loadInputs: async () => p.f.inputs,
          readPaid: async () => p.f,
          journal: async () => {},
        }),
        /approval/,
      );
      await assert.rejects(
        applyNewPaidPlan({
          flag: true,
          approval: undefined,
          db: p.db,
          writerEnabled: false,
          plan: p.plan,
          context: p.f,
          loadInputs: async () => p.f.inputs,
          readPaid: async () => p.f,
          journal: async () => {},
        }),
        /approval/,
      );
      assert.equal(await readPaidUser(p.db, p.op.user.id, false), null);
    } finally {
      await p.db.end();
    }
  });
  await t.test(
    "importer row and exact individual grant read back; no organization or membership is inserted",
    async () => {
      const p = await physical();
      try {
        assert.equal((await p.apply()).created, 1);
        assert.deepEqual(await readPaidUser(p.db, p.op.user.id, false), p.op.user);
        const after = await readBridgeSnapshot(p.db, false);
        assert.deepEqual(after.entitlements, [p.op.grant]);
        assert.equal(after.organizationIds.length, 0);
        assert.equal(after.memberships.length, 0);
        assert.equal((await p.apply()).created, 0);
      } finally {
        await p.db.end();
      }
    },
  );
  await t.test(
    "a concurrent signup between plan and apply becomes a hold, never a merge",
    async () => {
      const p = await physical();
      try {
        await p.db.execute(
          "INSERT INTO egghead_User (id, email, fields) VALUES ('synthetic-signup', 'U105@EXAMPLE.TEST', JSON_OBJECT())",
        );
        const result = await p.apply();
        assert.equal(result.created, 0);
        assert.equal(result.held[0]?.reason, "identity-collision");
        assert.equal(await readPaidUser(p.db, p.op.user.id, false), null);
        assert.equal((await readBridgeSnapshot(p.db, false)).entitlements.length, 0);
      } finally {
        await p.db.end();
      }
    },
  );
  await t.test(
    "a newly lifted suppression, pending deletion, card list or fresh fraud signal blocks apply",
    async (st) => {
      await sequenceBridge(
        [
          "suppression",
          "pending",
          "open",
          "exhausted",
          "cards",
          "card-customer",
          "card-hmac",
          "fraud",
          "early-warning",
          "risk",
          "refund",
          "full-refund",
          "email",
          "email-changed",
          "mapping",
          "missing",
          "banned",
          "scrubbed",
          "inactive-rails",
          "inactive-stripe",
          "unpaid",
          "old-subscription",
          "old-first-paid",
        ],
        (kind) =>
          st.test(kind, async () => {
            const p = await physical();
            try {
              const hmac = await suppressionHmac(p.op.user.email, p.f.inputs.key);
              if (kind === "suppression")
                await p.db.execute(
                  "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'synthetic', UTC_TIMESTAMP(3))",
                  [hmac],
                );
              if (kind === "pending") p.f.inputs.pending.hmacs.push(hmac);
              if (kind === "open") p.f.inputs.open.hmacs.push(hmac);
              if (kind === "exhausted")
                p.f.inputs.exhausted.pairs.push({
                  railsAccountSubscriptionId: "9001",
                  stripeSubscriptionId: "sub_synthetic_paid",
                });
              if (kind === "card-hmac") p.f.cardTesting.emailHmacs.push(hmac);
              if (kind === "cards") p.f.cardTesting.railsAccountIds.push("7001");
              const proof = p.f.evidence.subjects[0];
              assert.ok(proof);
              if (kind === "fraud") proof.disputed = true;
              if (kind === "card-customer")
                p.f.cardTesting.stripeCustomerIds.push(proof.stripeCustomerId);
              if (kind === "early-warning") proof.earlyFraudWarning = true;
              if (kind === "risk") proof.riskLevel = "highest";
              if (kind === "refund") proof.amountRefunded = 1;
              if (kind === "full-refund") proof.refunded = true;
              if (kind === "email-changed") proof.emailChangedAt = "2026-12-01T12:00:00Z";
              if (kind === "missing") proof.railsUserExists = false;
              if (kind === "banned") proof.railsUserBanned = true;
              if (kind === "scrubbed") proof.railsEmailScrubbed = true;
              if (kind === "inactive-rails") proof.railsStatus = "canceled";
              if (kind === "inactive-stripe") proof.stripeStatus = "past_due";
              if (kind === "unpaid") proof.latestInvoiceStatus = "open";
              if (kind === "old-subscription") proof.stripeCreatedAt = p.f.cutoff;
              if (kind === "old-first-paid") {
                proof.stripeCreatedAt = "2026-11-20T00:00:00Z";
                proof.firstPaidInvoicePaidAt = p.f.cutoff;
              }
              if (kind === "email") proof.emailHmac = "e".repeat(64);
              if (kind === "mapping")
                await p.db.execute(
                  "INSERT INTO GrantSubscriptionMap VALUES ('sub_synthetic_paid', '9001')",
                );
              const result = await p.apply();
              assert.equal(result.created, 0);
              assert.equal(result.held.length, 1);
              assert.equal(await readPaidUser(p.db, p.op.user.id, false), null);
            } finally {
              await p.db.end();
            }
          }),
      );
    },
  );
  await t.test(
    "grant write failure rolls the user insert back, not an orphan identity",
    async () => {
      const p = await physical();
      try {
        await p.db.query(
          "CREATE TRIGGER synthetic_grant_failure BEFORE INSERT ON egghead_Entitlement FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic grant failure'",
        );
        await assert.rejects(p.apply(), /synthetic grant failure/);
        assert.equal(await readPaidUser(p.db, p.op.user.id, false), null);
        assert.equal(p.events.filter((event) => event.type === "committed").length, 0);
      } finally {
        await p.db.end();
      }
    },
  );
  await t.test("rollback ends only its grants and always keeps users", async () => {
    const p = await physical();
    try {
      await p.apply();
      const statements: string[] = [];
      const result = await p.rollback({
        execute: (sql, values) => {
          statements.push(sql);
          return p.db.execute(sql, values);
        },
        beginTransaction: () => p.db.beginTransaction(),
        commit: () => p.db.commit(),
        rollback: () => p.db.rollback(),
      });
      assert.ok(statements.every((sql) => !/\bDELETE\b/i.test(sql)));
      assert.equal(result.grantsEnded, 1);
      assert.equal("usersDeleted" in result, false);
      assert.equal(result.kept[0]?.reason, "user_kept_access_rollback");
      assert.ok(await readPaidUser(p.db, p.op.user.id, false));
      const grant = (await readBridgeSnapshot(p.db, false)).entitlements[0];
      assert.ok(grant?.expiresAt && Date.parse(grant.expiresAt) <= Date.now());
    } finally {
      await p.db.end();
    }
  });
  await t.test(
    "rollback keeps all users and activity; grant drift prevents even grant expiry",
    async (st) => {
      await sequenceBridge(
        ["Session", "Account", "ResourceProgress", "user-drift", "grant-drift"],
        (kind) =>
          st.test(kind, async () => {
            const p = await physical();
            try {
              await p.apply();
              if (["Session", "Account", "ResourceProgress"].includes(kind))
                await p.db.execute(
                  `INSERT INTO egghead_${kind} (id, userId) VALUES ('synthetic', ?)`,
                  [p.op.user.id],
                );
              if (kind === "user-drift")
                await p.db.execute("UPDATE egghead_User SET name = 'Changed' WHERE id = ?", [
                  p.op.user.id,
                ]);
              if (kind === "grant-drift")
                await p.db.execute(
                  "UPDATE egghead_Entitlement SET metadata = JSON_OBJECT('changed', true) WHERE id = ?",
                  [p.op.grant.id],
                );
              const result = await p.rollback();
              assert.equal("usersDeleted" in result, false);
              assert.equal(result.kept.length, 1);
              assert.equal(result.grantsEnded, kind === "grant-drift" ? 0 : 1);
              assert.ok(await readPaidUser(p.db, p.op.user.id, false));
            } finally {
              await p.db.end();
            }
          }),
      );
    },
  );
});

await test("final custody change after writes rolls back both the new person and grant", async (t) => {
  await sequenceBridge(["pending", "open", "cards", "fraud"], (kind) =>
    t.test(kind, async () => {
      const p = await physical();
      try {
        const hmac = await suppressionHmac(p.op.user.email, p.f.inputs.key);
        p.hooks.afterJournal = async (event) => {
          if (event.type !== "prepared") return;
          if (kind === "cards") p.f.cardTesting.emailHmacs.push(hmac);
          if (kind === "fraud") {
            const proof = p.f.evidence.subjects[0];
            assert.ok(proof);
            proof.disputed = true;
          }
        };
        p.hooks.beforeInput = async (capture) => {
          if (capture !== 3) return;
          if (kind === "pending") p.f.inputs.pending.hmacs.push(hmac);
          if (kind === "open") p.f.inputs.open.hmacs.push(hmac);
        };
        await assert.rejects(p.apply(), /changed before/);
        assert.equal(await readPaidUser(p.db, p.op.user.id, false), null);
        assert.equal((await readBridgeSnapshot(p.db, false)).entitlements.length, 0);
      } finally {
        await p.db.end();
      }
    }),
  );
});
await test("physical target: two people plus one bound person's new account; rollback keeps every person and graph", async () => {
  const p = await physical(async (f) => {
    Object.assign(f, await threePaidFixture(f.inputs.now));
  }, "305");
  try {
    const existingId = projectionIds.user("305");
    const before = await readPaidUser(p.db, existingId, false);
    assert.equal(p.plan.ops.length, 3);
    const result = await p.apply();
    assert.equal(result.created, 2);
    assert.equal(result.createAccountForExistingUser, 1);
    assert.equal(result.held.length, 0);
    assert.deepEqual(await readPaidUser(p.db, existingId, false), before);
    const after = await readBridgeSnapshot(p.db, false);
    assert.equal(after.organizationIds.length, 1);
    assert.equal(after.memberships.length, 1);
    assert.equal(after.entitlements.length, 3);
    assert.ok(after.entitlements.every((row) => row.organizationId === null));
    const rolled = await p.rollback();
    assert.equal(rolled.grantsEnded, 3);
    assert.equal("usersDeleted" in rolled, false);
    assert.equal(rolled.kept.filter((row) => row.reason === "user_kept_access_rollback").length, 2);
    assert.equal((await readBridgeSnapshot(p.db, false)).organizationIds.length, 1);
    assert.equal((await readBridgeSnapshot(p.db, false)).memberships.length, 1);
    assert.deepEqual(await readPaidUser(p.db, existingId, false), before);
  } finally {
    await p.db.end();
  }
});
await test("unconfirmed Rails email stays unverified in physical MySQL", async () => {
  const p = await physical((f) => {
    f.rails = Object.assign({}, f.rails, {
      users: f.rails.users.map((user) =>
        user.railsUserId === "105" ? Object.assign({}, user, { confirmedAt: null }) : user,
      ),
    });
    const proof = f.evidence.subjects[0];
    assert.ok(proof);
    proof.railsConfirmedAt = null;
  });
  try {
    assert.equal((await p.apply()).created, 1);
    assert.equal((await readPaidUser(p.db, p.op.user.id, false))?.emailVerified, null);
  } finally {
    await p.db.end();
  }
});
await test("new-account scope stays ambiguous for other members and a concurrently inserted exact membership", async (t) => {
  await sequenceBridge(
    ["other-member", "same-member", "multi-seat", "banned-cb", "personal-org", "owner-role-drift"],
    (kind) =>
      t.test(kind, async () => {
        const p = await physical(undefined, "105");
        try {
          const op = p.op;
          assert.ok(op.kind === "create_account_for_existing_user");
          if (kind === "other-member" || kind === "same-member") {
            await p.db.execute(
              "INSERT INTO egghead_Organization (id, name, fields) VALUES (?, ?, ?)",
              [op.organization.id, op.organization.name, JSON.stringify(op.organization.fields)],
            );
            await p.db.execute(
              "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById, fields) VALUES (?, ?, ?, ?, JSON_OBJECT())",
              [
                kind === "same-member" ? op.membership.id : "synthetic-other-member",
                op.organization.id,
                kind === "same-member" ? op.user.id : "synthetic-other-person",
                op.user.id,
              ],
            );
          }
          if (kind === "multi-seat") {
            const proof = p.f.evidence.subjects[0];
            assert.ok(proof);
            proof.railsQuantity = 2;
          }
          if (kind === "personal-org")
            await p.db.execute(
              "INSERT INTO egghead_Organization (id, name, fields, personalOrganizationUserId) VALUES (?, 'Personal org must not be joined', ?, 'synthetic-other-user')",
              [op.organization.id, JSON.stringify(op.organization.fields)],
            );
          if (kind === "owner-role-drift") {
            const proof = p.f.evidence.subjects[0];
            assert.ok(proof);
            proof.railsHasOwnerRole = !proof.railsHasOwnerRole;
          }
          if (kind === "banned-cb")
            await p.db.execute("UPDATE egghead_User SET role = 'banned' WHERE id = ?", [
              op.user.id,
            ]);
          const result = await p.apply();
          assert.equal(result.createAccountForExistingUser, 0);
          assert.equal(result.held.length, 1);
          assert.equal((await readBridgeSnapshot(p.db, false)).entitlements.length, 0);
        } finally {
          await p.db.end();
        }
      }),
  );
});
await test("an empty existing exact-account organization is reused without changing it", async () => {
  const p = await physical(undefined, "105");
  try {
    const op = p.op;
    assert.ok(op.kind === "create_account_for_existing_user");
    await p.db.execute(
      "INSERT INTO egghead_Organization (id, name, fields, createdAt) VALUES (?, 'Preserve existing account', ?, NULL)",
      [op.organization.id, JSON.stringify(op.organization.fields)],
    );
    const organization = await readPaidOrganization(p.db, op.organization.id, false);
    assert.ok(organization);
    const replanned = freezePaidPlan(
      await buildNewPaidPlan(
        Object.assign({}, p.f, {
          snapshot: await readBridgeSnapshot(p.db, false),
          organizationRows: [organization],
        }),
      ),
    ).plan;
    assert.equal((await p.apply(p.db, replanned)).createAccountForExistingUser, 1);
    assert.deepEqual(await readPaidOrganization(p.db, op.organization.id, false), organization);
    assert.equal((await readBridgeSnapshot(p.db, false)).memberships.length, 1);
  } finally {
    await p.db.end();
  }
});
await test("rollback preserves FK-related and owned rows without identity deletion capability", async (t) => {
  await sequenceBridge(["fk", "ownership"], (kind) =>
    t.test(kind, async () => {
      const p = await physical();
      try {
        await p.apply();
        if (kind === "fk")
          await p.db.execute(
            "CREATE TABLE egghead_RollbackFk (id varchar(255) PRIMARY KEY, userId varchar(255), FOREIGN KEY (userId) REFERENCES egghead_User(id) ON DELETE CASCADE) ENGINE=InnoDB",
          );
        else {
          await p.db.execute(
            "CREATE TABLE egghead_RollbackOwner (sourceUserId varchar(255)) ENGINE=InnoDB",
          );
          await p.db.execute("INSERT INTO egghead_RollbackOwner VALUES (?)", [p.op.user.id]);
        }
        const result = await p.rollback();
        assert.equal(result.grantsEnded, 1);
        assert.equal("usersDeleted" in result, false);
        assert.equal(result.kept.length, 1);
        assert.ok(await readPaidUser(p.db, p.op.user.id, false));
      } finally {
        await p.db.end();
      }
    }),
  );
});
await test("the existing CB erasure path discovers the new user and handles the exact imported grant", async () => {
  const p = await physical();
  let reader: mysql.Connection | null = null;
  try {
    await p.apply();
    const hmac = await suppressionHmac(p.op.user.email, p.f.inputs.key);
    await p.db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'synthetic-new-erasure')",
      [hmac],
    );
    const dbName = (await bridgeRows(p.db, "SELECT DATABASE() AS name"))[0]?.["name"];
    assert.equal(typeof dbName, "string");
    if (typeof dbName !== "string") throw new Error("missing fixture database");
    reader = await mysql.createConnection({
      host: guarded.url.hostname,
      port: Number(guarded.url.port),
      user: decodeURIComponent(guarded.url.username),
      password: decodeURIComponent(guarded.url.password),
      database: dbName,
      dateStrings: true,
      jsonStrings: true,
      ...BRIDGE_MYSQL_INTEGER_OPTIONS,
      timezone: "Z",
    });
    await reader.execute("SET time_zone = '+00:00'");
    const columns = await inventory(reader);
    const discovered = await discover(reader, columns, p.f.inputs.key);
    assert.equal(discovered.matches.get(p.op.user.id)?.hmac, hmac);
    const snapshot: Snapshot = {};
    const connection = reader;
    await sequenceBridge([...new Set(columns.map((column) => column.table))], async (table) => {
      snapshot[table] = await queryRows(connection, `SELECT * FROM ${identifier(table)}`);
    });
    const erasedAt = new Date(Date.now() + 1000).toISOString();
    const facts = {
      erasureAt: erasedAt,
      importedAt: p.plan.generatedAt,
      userCreatedAt: p.plan.generatedAt,
      lastSignInAt: null,
      activityAfterDeletion: 0,
      customerIds: [],
      subscriptions: [],
      purchases: [],
      coverage: "complete" as const,
    };
    const plan = await buildErasurePlan({
      snapshot,
      columns,
      key: p.f.inputs.key,
      asOf: Date.parse(erasedAt) + 1000,
      matches: discovered.matches,
      rails: new Map([[hmac, facts]]),
      stripe: new Map([[p.op.user.id, { live: 0, latest: 0, recentPaid: false, complete: true }]]),
    });
    const candidate = plan.candidates.find((row) => row.id === p.op.user.id);
    assert.ok(candidate);
    assert.equal(candidate.group, "delete");
    assert.deepEqual(plan.blockers, []);
    assert.deepEqual(candidate.blockers, []);
    assert.ok(
      candidate.changes.some(
        (change) =>
          change.table === "egghead_Entitlement" &&
          change.key["id"] === p.op.grant.id &&
          change.set === null,
      ),
    );
    assert.ok(
      candidate.changes.some(
        (change) =>
          change.table === "egghead_User" &&
          change.key["id"] === p.op.user.id &&
          change.set === null,
      ),
    );
  } finally {
    if (reader) await reader.end();
    await p.db.end();
  }
});
await test("physical CLI defaults off; approved plan, apply, private receipt, readback and grant-first rollback", async () => {
  // Long canonical decimal sentinels avoid accidental matches in timestamps
  // or digests while checking raw values rather than just JSON field names.
  const railsIds = {
    user: "684297530864209101",
    account: "684297530864209102",
    subscription: "684297530864209103",
    member: "684297530864209104",
  };
  const p = await physical((f) => {
    const user = f.rails.users.find((row) => row.railsUserId === "105");
    const sub = f.rails.subscriptions[0];
    const member = sub?.members.find((row) => row.railsUserId === "105");
    assert.ok(user && sub && member);
    f.rails = Object.assign({}, f.rails, {
      users: [Object.assign({}, user, { railsUserId: railsIds.user })],
      roleGrants: [],
      basicGrants: [],
      purchases: [],
      proHolders: [],
      backingGrants: [],
      subscriptions: [
        Object.assign({}, sub, {
          railsAccountId: railsIds.account,
          railsAccountSubscriptionId: railsIds.subscription,
          members: [
            Object.assign({}, member, {
              railsUserId: railsIds.user,
              railsAccountUserId: railsIds.member,
            }),
          ],
        }),
      ],
      manifest: Object.assign({}, f.rails.manifest, {
        counts: {
          user: 1,
          role_grant: 0,
          basic_grant: 0,
          subscription: 1,
          purchase: 0,
          pro_holder: 0,
          backing_grant: 0,
        },
      }),
    });
    f.evidence.subjects = f.evidence.subjects.map((proof) =>
      Object.assign({}, proof, {
        railsUserId: railsIds.user,
        railsAccountId: railsIds.account,
        railsAccountSubscriptionId: railsIds.subscription,
        railsAccountUserId: railsIds.member,
      }),
    );
  });
  const directory = await mkdtemp(resolve(await privateScratchRoot(), "access-bridge-paid-cli."));
  const targetUrl = new URL(raw ?? "");
  const selected = await bridgeRows(p.db, "SELECT DATABASE() AS name");
  const database = selected[0]?.["name"];
  assert.equal(typeof database, "string");
  if (typeof database !== "string") throw new Error("missing synthetic schema");
  targetUrl.pathname = `/${database}`;
  const env = {
    ACCESS_BRIDGE_DATABASE_URL: targetUrl.toString(),
    ACCESS_BRIDGE_READER_USERNAME: "root",
    ACCESS_BRIDGE_WRITER_USERNAME: "root",
    EGGHEAD_GRANT_WRITER_ENABLED: "0",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: p.f.inputs.key,
    EGGHEAD_ACCESS_BRIDGE_CREATE_NEW_PAID_USERS_APPROVED: "1",
  };
  const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const inputEvidence = await mkdtemp(
    resolve(await privateScratchRoot(), "access-bridge-paid-input."),
  );
  const inputNames = new Set([
    "rails.jsonl",
    "pending.json",
    "open.json",
    "canaries.json",
    "exhausted.json",
    "paid.json",
    "cards.json",
    "pending-reader",
    "paid-reader",
    "bad-paid.json",
    "failing-paid-reader",
  ]);
  const path = (name: string) => resolve(inputNames.has(name) ? inputEvidence : directory, name);
  const streams: { name: string; content: string }[] = [];
  const put = (name: string, value: object) =>
    writeFile(path(name), JSON.stringify(value), { mode: 0o600, flag: "wx" });
  try {
    const source = [
      ...p.f.rails.users,
      ...p.f.rails.roleGrants,
      ...p.f.rails.basicGrants,
      ...p.f.rails.subscriptions,
      ...p.f.rails.purchases,
      ...p.f.rails.proHolders,
      ...p.f.rails.backingGrants,
      p.f.rails.manifest,
    ];
    await writeFile(path("rails.jsonl"), source.map((row) => JSON.stringify(row)).join("\n"), {
      mode: 0o600,
    });
    await put("pending.json", p.f.inputs.pending);
    await put("open.json", p.f.inputs.open);
    await put("canaries.json", p.f.inputs.canaries);
    await put("exhausted.json", p.f.inputs.exhausted);
    await put("paid.json", p.f.evidence);
    await put("cards.json", p.f.cardTesting);
    await writeFile(
      path("pending-reader"),
      `#!/usr/bin/env node\nconst frame = ${JSON.stringify(p.f.inputs.pending)}; frame.generatedAt = new Date().toISOString(); console.log(JSON.stringify(frame));\n`,
      { mode: 0o700 },
    );
    await writeFile(
      path("paid-reader"),
      `#!/usr/bin/env node\nconst frame = ${JSON.stringify(p.f.evidence)}; frame.capturedAt = new Date().toISOString(); console.log(JSON.stringify(frame));\n`,
      { mode: 0o700 },
    );
    const base = [
      "--create-new-paid-users",
      "--import-cutoff",
      p.f.cutoff,
      "--export",
      path("rails.jsonl"),
      "--plan",
      path("plan.json"),
      "--pending",
      path("pending.json"),
      "--open",
      path("open.json"),
      "--canaries",
      path("canaries.json"),
      "--exhausted",
      path("exhausted.json"),
      "--paid-evidence",
      path("paid.json"),
      "--card-testing",
      path("cards.json"),
    ];
    const execute = promisify(execFile);
    const capture = async (
      args: string[],
      override: Partial<NodeJS.ProcessEnv> = {},
      program = "scripts/access-bridge.ts",
    ) => {
      let captured: { code: number; stdout: string; stderr: string };
      try {
        const result = await execute(
          process.execPath,
          [
            createRequire(import.meta.url).resolve("tsx/cli"),
            "--tsconfig",
            "apps/web/tsconfig.json",
            resolve(program),
            ...args,
          ],
          { env: Object.assign({}, process.env, override), timeout: 15_000, maxBuffer: 1_048_576 },
        );
        captured = Object.assign({ code: 0 }, result);
      } catch (error) {
        captured = z
          .object({ code: z.number(), stdout: z.string(), stderr: z.string() })
          .parse(error);
      }
      streams.push(
        { name: "stdout-" + streams.length, content: captured.stdout },
        { name: "stderr-" + streams.length, content: captured.stderr },
      );
      return captured;
    };
    const noLeak = (result: { stdout: string; stderr: string }) => {
      const output = result.stdout + result.stderr;
      [p.op.user.id, p.op.user.email, p.f.inputs.key, "PRIVATE_PAID_LEAK"].forEach((value) =>
        assert.equal(output.includes(value), false),
      );
      const parsed = result.stdout
        ? z.record(z.string(), z.unknown()).parse(JSON.parse(result.stdout))
        : {};
      const { hash, ...data } = parsed;
      const swept =
        (typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)
          ? JSON.stringify(data)
          : result.stdout) + result.stderr;
      assert.doesNotMatch(swept, /[^\s"'<>@]+@[^\s"'<>@]+\.[^\s"'<>@]+/);
      assert.doesNotMatch(swept, /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/i);
      assert.doesNotMatch(swept, /[a-f0-9]{32,}/i);
    };
    const refused = (result: { code: number; stdout: string; stderr: string }) => {
      noLeak(result);
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
    };
    refused(await capture(base.filter((arg) => arg !== "--create-new-paid-users")));
    refused(
      await capture(base, { EGGHEAD_ACCESS_BRIDGE_CREATE_NEW_PAID_USERS_APPROVED: undefined }),
    );
    const execBase = base;
    const executablePlan = await capture([
      ...execBase,
      "--held-for-support",
      path("exec-plan-held.json"),
    ]);
    noLeak(executablePlan);
    assert.equal(executablePlan.code, 0);
    const execApproved = z
      .object({
        hash: z.string(),
        create_user: z.literal(1),
        create_account_for_existing_user: z.literal(0),
      })
      .parse(JSON.parse(executablePlan.stdout));
    assert.equal(execApproved.hash, bridgeHash(await readFile(path("plan.json"), "utf8")));
    await put("bad-paid.json", {
      email: "PRIVATE_PAID_LEAK@example.test",
      url: "https://example.test/",
      key: "e".repeat(64),
    });
    refused(
      await capture([
        ...base.map((arg) =>
          arg === path("plan.json")
            ? path("bad-input-plan.json")
            : arg === path("paid.json")
              ? path("bad-paid.json")
              : arg,
        ),
        "--held-for-support",
        path("bad-input-held.json"),
      ]),
    );
    const deniedUrl = new URL(targetUrl);
    deniedUrl.username = "PRIVATE_PAID_LEAK";
    refused(
      await capture(
        [
          ...base.map((arg) => (arg === path("plan.json") ? path("driver-plan.json") : arg)),
          "--held-for-support",
          path("driver-held.json"),
        ],
        {
          ACCESS_BRIDGE_DATABASE_URL: deniedUrl.toString(),
          ACCESS_BRIDGE_READER_USERNAME: "PRIVATE_PAID_LEAK",
        },
      ),
    );
    refused(
      await capture([
        ...execBase,
        "--command",
        "apply",
        "--apply",
        "--hash",
        "0".repeat(64),
        "--held-for-support",
        path("bad-hash-held.json"),
        "--receipt",
        path("bad-hash-receipt.jsonl"),
      ]),
    );
    await writeFile(
      path("failing-paid-reader"),
      '#!/usr/bin/env node\nconsole.error("PRIVATE_PAID_LEAK customer@example.test https://example.test/" + "e".repeat(64)); process.exit(1);\n',
      { mode: 0o700 },
    );
    refused(
      await capture([
        ...execBase,
        "--command",
        "apply",
        "--apply",
        "--hash",
        execApproved.hash,
        "--held-for-support",
        path("bad-reader-held.json"),
        "--receipt",
        path("bad-reader-receipt.jsonl"),
        "--paid-reader",
        path("failing-paid-reader"),
        "--pending-reader",
        path("pending-reader"),
      ]),
    );
    await assert.rejects(runAccessBridge(base.filter((arg) => arg !== "--create-new-paid-users")));
    delete process.env["EGGHEAD_ACCESS_BRIDGE_CREATE_NEW_PAID_USERS_APPROVED"];
    await assert.rejects(runAccessBridge(base), /approval/);
    assert.equal(await readPaidUser(p.db, p.op.user.id, false), null);
    Object.assign(process.env, env);
    const planned = execApproved;
    const changed = structuredClone(p.f);
    const changedProof = changed.evidence.subjects[0];
    assert.ok(changedProof);
    changedProof.riskLevel = "highest";
    assert.equal((await buildNewPaidPlan(changed)).ops.length, 0);
    await writeFile(path("paid.json"), JSON.stringify(changed.evidence), { mode: 0o600 });
    const preview = await capture([
      ...base,
      "--command",
      "apply",
      "--hash",
      planned.hash,
      "--held-for-support",
      path("preview-held.json"),
    ]);
    noLeak(preview);
    assert.equal(preview.code, 0);
    z.object({
      artifactOnly: z.literal(true),
      candidates: z.literal(1),
      create_user: z.literal(1),
    }).parse(JSON.parse(preview.stdout));
    const appliedProcess = await capture([
      ...base,
      "--command",
      "apply",
      "--apply",
      "--hash",
      planned.hash,
      "--pending-reader",
      path("pending-reader"),
      "--paid-reader",
      path("paid-reader"),
      "--receipt",
      path("receipt.jsonl"),
      "--held-for-support",
      path("apply-held.json"),
    ]);
    noLeak(appliedProcess);
    assert.equal(appliedProcess.code, 0);
    const applied = z
      .object({ created: z.literal(1), create_account_for_existing_user: z.literal(0) })
      .parse(JSON.parse(appliedProcess.stdout));
    const text = await readFile(path("receipt.jsonl"), "utf8");
    const header = paidJournalEvent.parse(JSON.parse(text.split("\n")[0] ?? "null"));
    if (header.type !== "header") throw new Error("receipt header missing");
    assert.equal((await stat(path("receipt.jsonl"))).mode & 0o777, 0o600);
    assert.ok(text.includes(p.op.user.id));
    assert.equal(text.includes(p.op.user.email), false);
    assert.equal(text.includes('"op":'), false);
    assert.equal(text.includes('"fields":'), false);
    assert.equal(text.includes('"railsUserId":'), false);
    const preparedEntry = text
      .split("\n")
      .filter(Boolean)
      .map((line) => paidJournalEvent.parse(JSON.parse(line)))
      .find((event) => event.type === "prepared");
    assert.ok(preparedEntry?.type === "prepared");
    assert.deepEqual(
      Object.keys(preparedEntry.entry).toSorted(),
      ["userId", "grantId", "emailHmac", "opHash", "insertedAt"].toSorted(),
    );
    assert.equal(
      preparedEntry.entry.emailHmac,
      await suppressionHmac(p.op.user.email, p.f.inputs.key),
    );
    assert.equal(JSON.stringify(applied).includes(p.op.user.id), false);
    assert.equal(JSON.stringify(applied).includes(p.op.user.email), false);
    const receiptArgs = [
      "--plan",
      path("plan.json"),
      "--plan-hash",
      planned.hash,
      "--create-new-paid-users",
      "--receipt",
      path("receipt.jsonl"),
      "--receipt-id",
      header.receiptId,
      "--hash",
      bridgeHash(text),
    ];
    const checked = await runAccessBridge([...receiptArgs, "--command", "readback"]);
    assert.ok("drift" in checked);
    assert.equal(checked.drift, 0);
    const executableReadback = await capture([...receiptArgs, "--command", "readback"]);
    noLeak(executableReadback);
    assert.equal(executableReadback.code, 0);
    assert.equal(
      z.object({ drift: z.number() }).parse(JSON.parse(executableReadback.stdout)).drift,
      0,
    );
    const rollbackArgs = [
      "--plan",
      path("plan.json"),
      "--plan-hash",
      planned.hash,
      "--rollback-created-paid-users",
      "--receipt",
      path("receipt.jsonl"),
      "--receipt-id",
      header.receiptId,
      "--hash",
      bridgeHash(text),
      "--apply",
      "--rollback-kept",
      path("rollback-kept.json"),
      "--rollback-receipt",
      path("rollback.jsonl"),
    ];
    const rollbackApproval = process.env["EGGHEAD_ACCESS_BRIDGE_ROLLBACK_NEW_PAID_USERS_APPROVED"];
    delete process.env["EGGHEAD_ACCESS_BRIDGE_ROLLBACK_NEW_PAID_USERS_APPROVED"];
    try {
      await assert.rejects(runNewPaidRollback(rollbackArgs), /own explicit approval/);
    } finally {
      if (rollbackApproval !== undefined)
        process.env["EGGHEAD_ACCESS_BRIDGE_ROLLBACK_NEW_PAID_USERS_APPROVED"] = rollbackApproval;
    }
    const rollbackPreview = await capture(
      rollbackArgs.filter((arg) => arg !== "--apply"),
      { EGGHEAD_ACCESS_BRIDGE_ROLLBACK_NEW_PAID_USERS_APPROVED: "1" },
      "scripts/access-bridge-new-paid-rollback.ts",
    );
    noLeak(rollbackPreview);
    assert.equal(rollbackPreview.code, 0);
    z.object({
      command: z.literal("rollback"),
      dryRun: z.literal(true),
      checked: z.literal(1),
      drift: z.literal(0),
      uncertain: z.literal(0),
    }).parse(JSON.parse(rollbackPreview.stdout));
    const rollbackProcess = await capture(
      rollbackArgs,
      { EGGHEAD_ACCESS_BRIDGE_ROLLBACK_NEW_PAID_USERS_APPROVED: "1" },
      "scripts/access-bridge-new-paid-rollback.ts",
    );
    noLeak(rollbackProcess);
    assert.equal(rollbackProcess.code, 0);
    const rolled = z
      .object({
        grantsEnded: z.literal(1),
        kept: z.literal(1),
        usersKept: z.literal(1),
      })
      .parse(JSON.parse(rollbackProcess.stdout));
    assert.ok("grantsEnded" in rolled);
    assert.equal(rolled.grantsEnded, 1);
    assert.ok("kept" in rolled);
    assert.equal(rolled.kept, 1);
    assert.ok(await readPaidUser(p.db, p.op.user.id, false));
    assert.ok(
      (await readFile(path("rollback-kept.json"), "utf8")).includes("user_kept_access_rollback"),
    );
    // The only exceptions are two exact private-source paths, never a glob
    // such as *plan*. Every other file (including failed-run reservations) and
    // every CLI stream is swept together, so a new output cannot be forgotten.
    const excluded = new Set([path("plan.json"), inputEvidence]);
    const emitted = async (root: string): Promise<{ name: string; content: string }[]> => {
      if (excluded.has(root)) return [];
      const info = await lstat(root);
      assert.equal(info.isSymbolicLink(), false);
      if (info.isDirectory()) {
        const children = await sequenceBridge(await readdir(root), (name) =>
          emitted(resolve(root, name)),
        );
        return children.flat();
      }
      assert.equal(info.isFile(), true);
      assert.equal(info.mode & 0o777, 0o600);
      return [{ name: root, content: await readFile(root, "utf8") }];
    };
    const artifacts = (await sequenceBridge([directory, inputEvidence], emitted)).flat();
    for (const required of [
      "receipt.jsonl",
      "rollback.jsonl",
      "rollback-kept.json",
      "apply-held.json",
      "exec-plan-held.json",
    ])
      assert.ok(artifacts.some((artifact) => artifact.name === path(required)));
    assert.equal((await stat(path("plan.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(inputEvidence)).mode & 0o777, 0o700);
    const frozenText = await readFile(path("plan.json"), "utf8");
    assert.ok(frozenText.includes(p.op.user.email));
    assert.ok(frozenText.includes(railsIds.user));
    const forbidden = [
      ...Object.values(railsIds),
      p.op.user.email,
      frozenText,
      JSON.stringify(frozenText),
    ];
    [...artifacts, ...streams].forEach((artifact) => {
      forbidden.forEach((value) =>
        assert.equal(
          artifact.content.includes(value),
          false,
          artifact.name + " leaked private source data",
        ),
      );
    });
  } finally {
    Object.entries(original).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    await p.db.end();
  }
});

async function observedLockWait(
  db: BridgeDb,
  threadId: number,
  deadline: number,
): Promise<boolean> {
  const waits = await bridgeRows(
    db,
    "SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID = ?",
    [threadId],
  );
  if (Number(waits[0]?.["n"]) > 0) return true;
  if (Date.now() >= deadline) return false;
  await new Promise<void>((resume) => setTimeout(resume, 5));
  return observedLockWait(db, threadId, deadline);
}
async function secondConnection(
  db: mysql.Connection,
  options: Pick<mysql.ConnectionOptions, "typeCast"> = {},
) {
  const selected = await bridgeRows(db, "SELECT DATABASE() AS name");
  const database = z.string().parse(selected[0]?.["name"]);
  return mysql.createConnection({
    host: guarded.url.hostname,
    port: Number(guarded.url.port || 3306),
    user: decodeURIComponent(guarded.url.username),
    password: decodeURIComponent(guarded.url.password),
    database,
    ...BRIDGE_MYSQL_INTEGER_OPTIONS,
    ...options,
    dateStrings: true,
    timezone: "Z",
  });
}
await test("production string-returning blocked CASE still holds a banned bound user", async () => {
  const p = await physical(undefined, "105");
  // Native MySQL and Vitess can report different integer metadata for CASE.
  // Model its decimal-string output after normal wire decoding, without
  // changing SQL, while retaining connectBridge's big-number options.
  const driver = await secondConnection(p.db, {
    typeCast: (field, next) => (field.name === "blocked" ? String(next()) : next()),
  });
  try {
    const probe = await bridgeRows(driver, "SELECT CAST(1 AS SIGNED) AS blocked");
    assert.equal(probe[0]?.["blocked"], "1");
    await p.db.execute("UPDATE egghead_User SET role = 'banned' WHERE id = ?", [p.op.user.id]);
    p.f.snapshot.users = await readPaidBindings(driver, false);
    const bound = p.f.snapshot.users.find((user) => user.id === p.op.user.id);
    assert.equal(z.object({ blocked: z.literal(1) }).parse(bound).blocked, 1);
    const banned = await buildNewPaidPlan(p.f);
    assert.equal(banned.ops.length, 0);
    assert.ok(banned.held.some((row) => row.reason === "source-ineligible"));
    await p.db.execute("UPDATE egghead_User SET role = 'user' WHERE id = ?", [p.op.user.id]);
    p.f.snapshot.users = await readPaidBindings(driver, false);
    const clear = await buildNewPaidPlan(p.f);
    assert.equal(clear.ops[0]?.kind, "create_account_for_existing_user");
  } finally {
    await driver.end();
    await p.db.end();
  }
});
await test("two connections: a suppression insert or lift after snapshot refuses before COMMIT", async (t) => {
  await sequenceBridge(["insert", "lift"], (kind) =>
    t.test(kind, async () => {
      const p = await physical();
      const other = await secondConnection(p.db);
      try {
        const canary = p.f.inputs.canaries[0];
        assert.ok(canary);
        if (kind === "lift")
          await other.execute(
            "UPDATE egghead_ErasureSuppression SET liftedAt = NULL WHERE hmac = ?",
            [canary.hmac],
          );
        p.hooks.afterJournal = async (event) => {
          if (event.type !== "prepared") return;
          await other.beginTransaction();
          if (kind === "insert")
            await other.execute(
              "INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'synthetic-race')",
              [await suppressionHmac(p.op.user.email, p.f.inputs.key)],
            );
          else
            await other.execute(
              "UPDATE egghead_ErasureSuppression SET liftedAt = UTC_TIMESTAMP(3) WHERE hmac = ?",
              [canary.hmac],
            );
          await other.commit();
        };
        await assert.rejects(p.apply(), /suppression state changed/);
        assert.equal(await readPaidUser(p.db, p.op.user.id, false), null);
        const after = await readBridgeSnapshot(p.db, false);
        assert.equal(after.entitlements.length, 0);
        assert.equal(after.organizationIds.length, 0);
        assert.equal(after.memberships.length, 0);
        assert.equal(p.events.filter((event) => event.type === "committed").length, 0);
        assert.equal(p.receipt().uncertain, 1);
      } finally {
        await other.end();
        await p.db.end();
      }
    }),
  );
});
await test("two overlapping transactions: canonical same-email signup refuses with no partial graph", async (t) => {
  await sequenceBridge(["new-user", "existing-account"], (kind) =>
    t.test(kind, async () => {
      const p = await physical(undefined, kind === "existing-account" ? "105" : undefined);
      const other = await secondConnection(p.db);
      try {
        let plan = p.plan;
        if (kind === "existing-account") {
          await p.db.execute("UPDATE egghead_User SET email = ? WHERE id = ?", [
            " " + p.op.user.email,
            p.op.user.id,
          ]);
          plan = freezePaidPlan(
            await buildNewPaidPlan(
              Object.assign({}, p.f, { snapshot: await readBridgeSnapshot(p.db, false) }),
            ),
          ).plan;
          assert.equal(plan.ops[0]?.kind, "create_account_for_existing_user");
        }
        await other.beginTransaction();
        await other.execute(
          "INSERT INTO egghead_User (id, email, fields) VALUES ('synthetic-overlapping-signup', ?, JSON_OBJECT())",
          [p.op.user.email],
        );
        const applying = p.apply(p.db, plan).then(
          (result) => ({ kind: "ok" as const, result }),
          (error: unknown) => ({ kind: "error" as const, error }),
        );
        // Prove a real InnoDB wait, not a sequential insert before apply. Two
        // connections only; the signup connection observes the blocked worker.
        const waited = await observedLockWait(other, p.db.threadId, Date.now() + 10_000);
        await other.commit();
        const settled = await applying;
        assert.equal(waited, true, "must observe an actual overlapping lock wait");
        if (settled.kind === "error") throw settled.error;
        assert.equal(settled.result.created, 0);
        assert.equal(settled.result.createAccountForExistingUser, 0);
        assert.equal(settled.result.held.length, 1);
        assert.ok(
          ["identity-collision", "concurrent-change"].includes(
            settled.result.held[0]?.reason ?? "",
          ),
        );
        const after = await readBridgeSnapshot(p.db, false);
        assert.equal(after.entitlements.length, 0);
        assert.equal(after.organizationIds.length, 0);
        assert.equal(after.memberships.length, 0);
        assert.equal(after.users.length, kind === "existing-account" ? 2 : 1);
        assert.equal(p.events.filter((event) => event.type === "committed").length, 0);
      } finally {
        await other.rollback();
        await other.end();
        await p.db.end();
      }
    }),
  );
});
await test("each of exported, live Rails and live Stripe boundaries independently caps the SQL grant", async (t) => {
  await sequenceBridge(["export", "rails", "stripe"], (earliest) =>
    t.test(earliest, async () => {
      const small = new Date(Date.now() + 7 * 86400000).toISOString();
      const large = new Date(Date.now() + 14 * 86400000).toISOString();
      const p = await physical((f) => {
        const sub = f.rails.subscriptions[0];
        const proof = f.evidence.subjects[0];
        assert.ok(sub && proof);
        sub.currentPeriodEnd = earliest === "export" ? small : large;
        proof.railsPeriodEnd = earliest === "rails" ? small : large;
        proof.stripePeriodEnd = earliest === "stripe" ? small : large;
      });
      try {
        assert.equal(p.op.grant.expiresAt, small);
        assert.equal((await p.apply()).created, 1);
        assert.equal((await readBridgeSnapshot(p.db, false)).entitlements[0]?.expiresAt, small);
      } finally {
        await p.db.end();
      }
    }),
  );
});

await test("packet-1 valid CLI plan is byte-identical to the 31a25a9 golden artifact", async () => {
  const p = await physical();
  const f = await bridgeFixture();
  const dir = await mkdtemp(resolve(await privateScratchRoot(), "bridge-golden."));
  const file = (name: string) => resolve(dir, name);
  const put = (name: string, value: unknown) =>
    writeFile(file(name), JSON.stringify(value), { mode: 0o600, flag: "wx" });
  try {
    await sequenceBridge(f.snapshot.users, (user) =>
      p.db.execute("INSERT INTO egghead_User (id, email, fields) VALUES (?, ?, ?)", [
        user.id,
        user.email,
        JSON.stringify({ legacyRailsUserId: user.legacyRailsUserId }),
      ]),
    );
    await sequenceBridge(f.snapshot.organizationIds, (id) =>
      p.db.execute(
        "INSERT INTO egghead_Organization (id, name, fields) VALUES (?, 'Synthetic team', JSON_OBJECT())",
        [id],
      ),
    );
    await sequenceBridge(f.snapshot.memberships, (member) =>
      p.db.execute(
        "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById, role, fields) VALUES (?, ?, ?, ?, ?, ?)",
        [
          member.id,
          member.organizationId,
          member.userId,
          member.userId,
          member.role,
          JSON.stringify(member.fields),
        ],
      ),
    );
    const source = [
      ...f.rails.users,
      ...f.rails.roleGrants,
      ...f.rails.basicGrants,
      ...f.rails.subscriptions,
      ...f.rails.purchases,
      ...f.rails.proHolders,
      ...f.rails.backingGrants,
      f.rails.manifest,
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    await writeFile(file("rails.jsonl"), source, { mode: 0o600, flag: "wx" });
    await put("pending.json", f.inputs.pending);
    await put("open.json", f.inputs.open);
    await put("exhausted.json", f.inputs.exhausted);
    await put("canaries.json", f.inputs.canaries);
    await writeFile(file("clock.mjs"), "Date.now = () => " + BRIDGE_NOW + ";\n", {
      mode: 0o600,
      flag: "wx",
    });
    const url = new URL(raw ?? "");
    url.pathname =
      "/" + z.string().parse((await bridgeRows(p.db, "SELECT DATABASE() AS name"))[0]?.["name"]);
    const result = await promisify(execFile)(
      process.execPath,
      [
        createRequire(import.meta.url).resolve("tsx/cli"),
        "--tsconfig",
        "apps/web/tsconfig.json",
        resolve("scripts/access-bridge.ts"),
        "--command",
        "plan",
        "--export",
        file("rails.jsonl"),
        "--pending",
        file("pending.json"),
        "--open",
        file("open.json"),
        "--exhausted",
        file("exhausted.json"),
        "--canaries",
        file("canaries.json"),
        "--plan",
        file("plan.json"),
        "--held",
        file("held.json"),
        "--would-shorten-or-end",
        file("shorten.json"),
        "--receipt",
        file("receipt.json"),
      ],
      {
        env: Object.assign({}, process.env, {
          ACCESS_BRIDGE_DATABASE_URL: url.toString(),
          ACCESS_BRIDGE_READER_USERNAME: "root",
          ACCESS_BRIDGE_WRITER_USERNAME: "root",
          EGGHEAD_GRANT_WRITER_ENABLED: "0",
          EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: f.inputs.key,
          NODE_OPTIONS: (process.env["NODE_OPTIONS"] ?? "") + " --import=" + file("clock.mjs"),
        }),
        timeout: 30000,
      },
    );
    const actual = await readFile(file("plan.json"), "utf8");
    const target = z
      .object({ target: z.string(), ops: z.array(z.unknown()) })
      .parse(JSON.parse(actual));
    assert.equal(target.ops.length, 5);
    const golden = await readFile(
      resolve("scripts/fixtures/access-bridge/packet1-plan.golden.txt"),
      "utf8",
    );
    // The golden was made from a v3 export. Its source hash proves that the
    // export here is the same bytes but for the format its manifest names.
    const asV3 = source.replace(f.rails.manifest.format, "egghead-rails-access-export/v3");
    const v3Export = '"exportSha256":"' + bridgeHash(asV3) + '"';
    assert.ok(golden.includes(v3Export));
    assert.equal(
      actual,
      golden
        .replace('"target":"' + BRIDGE_TARGET + '"', '"target":"' + target.target + '"')
        .replace(v3Export, '"exportSha256":"' + bridgeHash(source) + '"'),
    );
    assert.equal(result.stderr, "");
    assert.equal(
      z.object({ hash: z.string() }).parse(JSON.parse(result.stdout)).hash,
      bridgeHash(actual),
    );
  } finally {
    await p.db.end();
  }
});

await test("rollback preview keeps one read-only snapshot across concurrent mapping and paginated grant changes", async () => {
  const p = await physical();
  const other = await secondConnection(p.db);
  try {
    assert.equal((await p.apply()).created, 1);
    await sequenceBridge(
      Array.from({ length: 500 }, (_, index) => index),
      (index) =>
        p.db.execute(
          "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt, deletedAt) SELECT ?, entitlementType, userId, organizationId, organizationMembershipId, sourceType, ?, metadata, expiresAt, deletedAt FROM egghead_Entitlement WHERE id = ?",
          [
            "000-synthetic-page-" + String(index).padStart(3, "0"),
            String(800000 + index),
            p.op.grant.id,
          ],
        ),
    );
    assert.ok("000-synthetic-page-499" < p.op.grant.id);
    let changed = false;
    let commits = 0;
    let rollbacks = 0;
    const statements: string[] = [];
    const reader: PaidPreviewDb = {
      query: async (sql) => {
        statements.push(sql);
        const result = await p.db.query(sql);
        await assert.rejects(
          p.db.execute("UPDATE egghead_Entitlement SET expiresAt = expiresAt WHERE id = ?", [
            p.op.grant.id,
          ]),
          { code: "ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION" },
        );
        return result;
      },
      execute: async (sql, values) => {
        statements.push(sql);
        const result = await p.db.execute(sql, values);
        if (
          !changed &&
          sql.includes("FROM egghead_Entitlement WHERE id > ?") &&
          values?.[0] === ""
        ) {
          assert.equal(z.tuple([z.array(z.unknown()), z.unknown()]).parse(result)[0].length, 500);
          await other.beginTransaction();
          await other.execute(
            "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES ('sub_synthetic_preview_race', ?)",
            [p.op.grant.sourceId],
          );
          await other.execute(
            "UPDATE egghead_Entitlement SET expiresAt = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 DAY) WHERE id = ?",
            [p.op.grant.id],
          );
          await other.commit();
          changed = true;
        }
        return result;
      },
      beginTransaction: () => p.db.beginTransaction(),
      commit: async () => {
        commits++;
        await p.db.commit();
      },
      rollback: async () => {
        rollbacks++;
        await p.db.rollback();
      },
    };
    const receipt = p.receipt();
    const preview = await previewPaidRollback({ db: reader, writerEnabled: false, receipt });
    assert.equal(changed, true);
    assert.deepEqual(preview, {
      command: "rollback",
      dryRun: true,
      checked: 1,
      drift: 0,
      uncertain: 0,
    });
    assert.equal(statements[0], "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    assert.equal(commits, 1);
    assert.equal(rollbacks, 0);
    const fresh = await previewPaidRollback({ db: p.db, writerEnabled: false, receipt });
    assert.deepEqual(fresh, {
      command: "rollback",
      dryRun: true,
      checked: 1,
      drift: 1,
      uncertain: 0,
    });
    const after = await readBridgeSnapshot(p.db, false);
    assert.ok(after.mappedSourceIds.includes(p.op.grant.sourceId));
    assert.notEqual(
      after.entitlements.find((row) => row.id === p.op.grant.id)?.expiresAt,
      p.op.grant.expiresAt,
    );
    assert.equal(after.entitlements.length, 501);
  } finally {
    await other.rollback();
    await other.end();
    await p.db.end();
  }
});
await test("rollback preview rolls back its read transaction on a page-read failure", async () => {
  const p = await physical();
  try {
    await p.apply();
    let commits = 0;
    let rollbacks = 0;
    const reader: PaidPreviewDb = {
      query: (sql) => p.db.query(sql),
      execute: (sql, values) => {
        if (sql.includes("LIMIT 500"))
          return Promise.reject(new Error("synthetic-page-reader-failure"));
        return p.db.execute(sql, values);
      },
      beginTransaction: () => p.db.beginTransaction(),
      commit: async () => {
        commits++;
        await p.db.commit();
      },
      rollback: async () => {
        rollbacks++;
        await p.db.rollback();
      },
    };
    await assert.rejects(
      previewPaidRollback({ db: reader, writerEnabled: false, receipt: p.receipt() }),
      /synthetic-page-reader-failure/,
    );
    assert.equal(commits, 0);
    assert.equal(rollbacks, 1);
  } finally {
    await p.db.end();
  }
});
await test("rollback preview transaction-start errors leave no live read transaction", async (t) => {
  await sequenceBridge(["rejected", "ack-lost"], (phase) =>
    t.test(phase, async () => {
      const p = await physical();
      try {
        await p.apply();
        let commits = 0;
        let rollbacks = 0;
        const reader: PaidPreviewDb = {
          query: async (sql) => {
            assert.equal(sql, "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
            if (phase === "ack-lost") {
              await p.db.query(sql);
              await p.db.execute("SELECT id FROM egghead_User WHERE id = ?", [p.op.user.id]);
            }
            throw new Error("synthetic-transaction-start-" + phase);
          },
          execute: (sql, values) => p.db.execute(sql, values),
          beginTransaction: () => p.db.beginTransaction(),
          commit: async () => {
            commits++;
            await p.db.commit();
          },
          rollback: async () => {
            rollbacks++;
            await p.db.rollback();
          },
        };
        await assert.rejects(
          previewPaidRollback({ db: reader, writerEnabled: false, receipt: p.receipt() }),
          /synthetic-transaction-start/,
        );
        assert.equal(commits, 0);
        assert.equal(rollbacks, 1);
        // No new START or session reset: this would fail if the read-only
        // transaction from an acknowledged-lost START were still live.
        await p.db.execute("UPDATE egghead_User SET name = name WHERE id = ?", [p.op.user.id]);
        assert.ok(await readPaidUser(p.db, p.op.user.id, false));
      } finally {
        await p.db.end();
      }
    }),
  );
});

await test("physical: the bridge alarm counts a new paid individual packet 2 wrote as granted", async () => {
  const p = await physical();
  try {
    assert.equal(p.op.railsUserId, "105");
    // Live clock, not pinned: physical() stamps the fixture's Rails export,
    // pending/open captures and the paid proof from the wall clock (its
    // subscriptions end 30 days out), and the bridge refuses inputs older than
    // their freshness windows. Each read here runs within seconds of that.
    const world = async () => ({
      rails: p.f.rails,
      target: p.f.target,
      snapshot: await readBridgeSnapshot(p.db, false),
      inputs: Object.assign({}, p.f.inputs, { now: Date.now() }),
    });
    // Before packet 2 the buyer has no CourseBuilder account, so no seat to count.
    const before = (await bridgeMismatch(await world())).paidUnderGrant;
    const result = await p.apply();
    assert.equal(result.created, 1);
    const after = await world();
    const grant = after.snapshot.entitlements.find(
      (row) => row.metadata["bridgeNewPaidIndividual"] === true,
    );
    assert.ok(grant);
    assert.equal(grant.organizationMembershipId, null);
    assert.equal((await bridgeMismatch(after)).paidUnderGrant, before);
    // Packet 1 leaves it alone: 105 is held, not planned.
    const plan = await buildBridgePlan(after);
    assert.deepEqual(
      plan.held.filter((row) => row.railsUserId === "105").map((row) => row.reason),
      ["ambiguous"],
    );
    assert.equal(
      plan.ops.some((op) => op.subject.railsUserId === "105"),
      false,
    );
    // The same row without packet 2's individual flag is a gap again.
    await p.db.execute(
      "UPDATE egghead_Entitlement SET metadata = JSON_SET(metadata, '$.bridgeNewPaidIndividual', false) WHERE id = ?",
      [grant.id],
    );
    assert.equal((await bridgeMismatch(await world())).paidUnderGrant, before + 1);
  } finally {
    await p.db.end();
  }
});
