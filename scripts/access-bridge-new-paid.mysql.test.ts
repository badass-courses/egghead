import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";
import mysql from "mysql2/promise";
import { FIXTURE_DDL } from "./access-delta.fixtures";
import { newPaidFixture, threePaidFixture } from "./access-bridge-new-paid.test";
import { runAccessBridge } from "./access-bridge";
import { runNewPaidRollback } from "./access-bridge-new-paid-rollback";
import { buildNewPaidPlan, freezePaidPlan } from "../apps/web/src/access/access-bridge-new-paid";
import {
  applyNewPaidPlan,
  parsePaidReceipt,
  rollbackNewPaid,
  readPaidUser,
  readPaidOrganization,
  type PaidJournalEvent,
  type PaidAuthAudit,
  paidJournalEvent,
} from "../apps/web/src/access/access-bridge-new-paid-store";
import {
  bridgeTarget,
  readBridgeSnapshot,
  bridgeRows,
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
    multipleStatements: false,
    dateStrings: true,
    timezone: "Z",
  });
  sequence++;
  const schema = `access_bridge_paid_${Date.now()}_${sequence}_test`;
  await db.execute(`CREATE DATABASE \`${schema}\``);
  await db.changeUser({ database: schema });
  await db.execute("SET time_zone = '+00:00'");
  await sequenceBridge(FIXTURE_DDL, (ddl) => db.execute(ddl));
  await db.execute(
    "CREATE TABLE GrantSubscriptionMap (stripeSubscriptionId varchar(255) NOT NULL PRIMARY KEY, sourceId varchar(191) NOT NULL UNIQUE) ENGINE=InnoDB",
  );
  await sequenceBridge(
    ["Session", "Account", "ResourceProgress", "Purchase", "MerchantCustomer"],
    (name) =>
      db.execute(
        `CREATE TABLE egghead_${name} (id varchar(191) PRIMARY KEY, userId varchar(255), INDEX(userId)) ENGINE=InnoDB`,
      ),
  );
  const f = await newPaidFixture();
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
      format: "egghead-new-paid-receipt/v1",
      receiptId,
      target: f.target,
      planHash: "b".repeat(64),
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
  const apply = (selected: typeof db = db, chosenPlan = plan) =>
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
    return parsePaidReceipt(text, receiptId, bridgeHash(text), f.target);
  };
  const audit = (): PaidAuthAudit => ({
    receiptId,
    capturedAt: new Date().toISOString(),
    complete: true,
    authQuiesced: true,
    quiescenceReference: "synthetic-auth-fence",
    users: [
      { userId: op.user.id, from: plan.generatedAt, through: new Date().toISOString(), signIns: 0 },
    ],
  });
  const rollback = (proof: PaidAuthAudit | null) =>
    rollbackNewPaid({
      flag: true,
      approval: "1",
      db,
      writerEnabled: false,
      receipt: receipt(),
      audit: proof,
      journal: async () => {},
    });
  return { db, f, plan, op, apply, events, receipt, audit, rollback, hooks };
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
  await t.test(
    "rollback ends its grants and keeps users when JWT sign-in absence is unproved",
    async () => {
      const p = await physical();
      try {
        await p.apply();
        const result = await p.rollback(null);
        assert.equal(result.grantsEnded, 1);
        assert.equal(result.usersDeleted, 0);
        assert.equal(result.kept[0]?.reason, "user_kept_no_signin_audit");
        assert.ok(await readPaidUser(p.db, p.op.user.id, false));
        const grant = (await readBridgeSnapshot(p.db, false)).entitlements[0];
        assert.ok(grant?.expiresAt && Date.parse(grant.expiresAt) <= Date.now());
      } finally {
        await p.db.end();
      }
    },
  );
  await t.test(
    "complete quiesced audit plus no activity permits deletion of only its untouched user",
    async () => {
      const p = await physical();
      try {
        await p.apply();
        await p.db.execute(
          "INSERT INTO egghead_User (id, email, fields) VALUES ('unrelated', 'unrelated@example.test', JSON_OBJECT())",
        );
        const result = await p.rollback(p.audit());
        assert.equal(result.grantsEnded, 1);
        assert.equal(result.usersDeleted, 1);
        assert.equal(await readPaidUser(p.db, p.op.user.id, false), null);
        assert.equal(
          (await bridgeRows(p.db, "SELECT id FROM egghead_User WHERE id = 'unrelated'")).length,
          1,
        );
      } finally {
        await p.db.end();
      }
    },
  );
  await t.test(
    "session, progress, account, sign-in, user drift and grant drift all prevent user deletion",
    async (st) => {
      await sequenceBridge(
        ["Session", "Account", "ResourceProgress", "signin", "user-drift", "grant-drift"],
        (kind) =>
          st.test(kind, async () => {
            const p = await physical();
            try {
              await p.apply();
              const proof = p.audit();
              if (["Session", "Account", "ResourceProgress"].includes(kind))
                await p.db.execute(
                  `INSERT INTO egghead_${kind} (id, userId) VALUES ('synthetic', ?)`,
                  [p.op.user.id],
                );
              if (kind === "signin") {
                const auditUser = proof.users[0];
                assert.ok(auditUser);
                auditUser.signIns = 1;
              }
              if (kind === "user-drift")
                await p.db.execute("UPDATE egghead_User SET name = 'Changed' WHERE id = ?", [
                  p.op.user.id,
                ]);
              if (kind === "grant-drift")
                await p.db.execute(
                  "UPDATE egghead_Entitlement SET metadata = JSON_OBJECT('changed', true) WHERE id = ?",
                  [p.op.grant.id],
                );
              const result = await p.rollback(proof);
              assert.equal(result.usersDeleted, 0);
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
    Object.assign(f, await threePaidFixture());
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
    const rolled = await p.rollback(null);
    assert.equal(rolled.grantsEnded, 3);
    assert.equal(rolled.usersDeleted, 0);
    assert.equal(rolled.kept.filter((row) => row.reason === "user_kept_no_signin_audit").length, 2);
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
await test("rollback fails closed on an unreviewed FK or other owned rows after committing grant expiry", async (t) => {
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
        const result = await p.rollback(p.audit());
        assert.equal(result.grantsEnded, 1);
        assert.equal(result.usersDeleted, 0);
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
  const p = await physical();
  const directory = await mkdtemp(
    resolve(process.env["TMPDIR"] ?? resolve(homedir(), ".cache"), "access-bridge-paid-cli."),
  );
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
  const path = (name: string) => resolve(directory, name);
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
        return Object.assign({ code: 0 }, result);
      } catch (error) {
        return z.object({ code: z.number(), stdout: z.string(), stderr: z.string() }).parse(error);
      }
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
    const execBase = base.map((arg) => (arg === path("plan.json") ? path("exec-plan.json") : arg));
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
    assert.equal(execApproved.hash, bridgeHash(await readFile(path("exec-plan.json"), "utf8")));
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
    const planned = await runAccessBridge([...base, "--held-for-support", path("plan-held.json")]);
    if (!("hash" in planned) || typeof planned.hash !== "string")
      throw new Error("new paid CLI plan missing hash");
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
    assert.ok(text.includes(p.op.user.email));
    assert.equal(JSON.stringify(applied).includes(p.op.user.id), false);
    assert.equal(JSON.stringify(applied).includes(p.op.user.email), false);
    const receiptArgs = [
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
        user_kept_no_signin_audit: z.literal(1),
      })
      .parse(JSON.parse(rollbackProcess.stdout));
    assert.ok("grantsEnded" in rolled);
    assert.equal(rolled.grantsEnded, 1);
    assert.ok("kept" in rolled);
    assert.equal(rolled.kept, 1);
    assert.ok(await readPaidUser(p.db, p.op.user.id, false));
    assert.ok(
      (await readFile(path("rollback-kept.json"), "utf8")).includes("user_kept_no_signin_audit"),
    );
  } finally {
    Object.entries(original).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    await p.db.end();
  }
});
