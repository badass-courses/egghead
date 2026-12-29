// Actual MySQL fixture only, never DATABASE_URL or production credentials.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { before, after, test } from "node:test";
import mysql from "mysql2/promise";
import { sequence } from "./erasure-cb-sequence";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import { fixture, subscriptionStatusCases } from "./erasure-cb-preaxiom.fixtures";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { preAxiomHold, preAxiomCoverageBlockers } from "./erasure-cb-preaxiom";
import { buildPlan, publicReceipt, resolveHolds } from "./erasure-cb-model";
import { targeted, discover } from "./erasure-cb-reads";
import { inventory, identifier, type Db } from "./erasure-cb-store";

const socketPath = process.env["ERASURE_MYSQL_FIXTURE_SOCKET"];
const fixtureUrl = new URL(process.env["ERASURE_MYSQL_FIXTURE_URL"] ?? "mysql://root@localhost/");
if (
  (!socketPath && !process.env["ERASURE_MYSQL_FIXTURE_URL"]) ||
  (socketPath && (!socketPath.startsWith("/") || socketPath.includes(":"))) ||
  !["localhost", "127.0.0.1"].includes(fixtureUrl.hostname)
)
  throw new Error("explicit local fixture required");
const database = `preaxiom_${randomUUID().replaceAll("-", "")}`;
let db: Db;
let columns: Awaited<ReturnType<typeof inventory>>;
before(async () => {
  db = await mysql.createConnection({
    ...(socketPath
      ? { socketPath }
      : { host: fixtureUrl.hostname, port: Number(fixtureUrl.port || 3306) }),
    user: decodeURIComponent(fixtureUrl.username),
    password: decodeURIComponent(fixtureUrl.password),
    dateStrings: true,
    jsonStrings: true,
    timezone: "Z",
  });
  await db.query(
    `CREATE DATABASE ${identifier(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
  );
  await db.query(`USE ${identifier(database)}`);
  await db.query("SET time_zone='+00:00'");
  await sequence(
    fixtureStatements(
      await readFile(
        new URL("../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
        "utf8",
      ),
    ),
    async (sql) => {
      await db.query(sql);
    },
  );
  columns = await inventory(db);
});
after(async () => {
  if (db) {
    await db.query(`DROP DATABASE ${identifier(database)}`);
    await db.end();
  }
});
const insert = async (table: string, row: Record<string, string | null>) =>
  db.execute(
    `INSERT INTO ${identifier(`egghead_${table}`)} (${Object.keys(row).map(identifier).join(",")}) VALUES (${Object.keys(
      row,
    )
      .map(() => "?")
      .join(",")})`,
    Object.values(row),
  );
void test("native bounded closure classifies binding, every activity table, import progress, seats and trialing money", async () => {
  const input = await fixture();
  await insert("User", {
    id: "synthetic",
    email: "preaxiom@example.invalid",
    fields: '{"legacyRailsUserId":"17"}',
    createdAt: "2020-01-01 00:00:00",
  });
  await insert("ErasureSuppression", {
    hmac: input.hmac,
    source: "synthetic",
    createdAt: "2020-01-01 00:00:00",
  });
  let latestSnapshot: Awaited<ReturnType<typeof targeted>> | undefined;
  const evaluate = async () => {
    const discovery = await discover(db, columns, "synthetic-pre-axiom-key");
    const match = discovery.matches.get("synthetic");
    assert.ok(match);
    const snapshot = await targeted({
      marketingKey: undefined,
      db,
      columns,
      id: "synthetic",
      match,
      discovery,
      lock: false,
    });
    latestSnapshot = snapshot;
    return buildPlan({
      snapshot,
      columns,
      key: "synthetic-pre-axiom-key",
      asOf: Date.parse("2026-12-10T18:00:00Z"),
      stripe: input.stripe,
      rails: new Map([[input.hmac, input.facts]]),
      matches: new Map([["synthetic", match]]),
    });
  };
  assert.equal((await evaluate()).candidates[0]?.group, "delete");
  const ownBinding = input.facts.preAxiomBindings?.[0];
  assert.ok(ownBinding);
  input.facts.preAxiomBindings?.push({ ...ownBinding, railsUserId: "18" });
  input.facts.resolvedRailsUserId = null;
  const collision = await evaluate();
  assert.notEqual(collision.candidates[0]?.group, "delete");
  assert.equal(collision.candidates[0]?.holdReason, "AUTHORITY_SOURCE_CONFLICT");
  assert.deepEqual(
    publicReceipt({
      plan: collision,
      key: "synthetic-pre-axiom-key",
      source: "fixture",
      schema: "fixture",
      asOf: 0,
    }).holdReasons,
    { AUTHORITY_SOURCE_CONFLICT: 1 },
  );
  input.facts.preAxiomBindings?.pop();
  input.facts.resolvedRailsUserId = "17";
  const budgetDiscovery = await discover(db, columns, "synthetic-pre-axiom-key"),
    budgetMatch = budgetDiscovery.matches.get("synthetic");
  assert.ok(budgetMatch);
  let escaped: Awaited<ReturnType<typeof targeted>> | undefined;
  await assert.rejects(async () => {
    escaped = await targeted({
      marketingKey: undefined,
      db,
      columns,
      id: "synthetic",
      match: budgetMatch,
      discovery: budgetDiscovery,
      lock: false,
      deadlineAt: performance.now() - 1,
    });
  }, /TRANSACTION_READ_BUDGET_EXCEEDED/);
  assert.equal(escaped, undefined, "failed bounded read returns no candidate evidence");
  const freshPlan = await evaluate();
  const budgetBlockers = preAxiomCoverageBlockers({
    rails: new Map([[input.hmac, input.facts]]),
    stripe: input.stripe,
    matches: budgetDiscovery.matches,
    incompleteReads: 1,
  });
  const held = resolveHolds({ candidates: freshPlan.candidates, blockers: budgetBlockers });
  assert.equal(
    held.candidates.some((candidate) => candidate.group === "delete"),
    false,
    "a fresh later read cannot wash away a batch read failure",
  );
  assert.deepEqual(held.blockers, ["PRE_AXIOM_PARTIAL_READ"]);
  await insert("ResourceProgress", {
    userId: "synthetic",
    resourceId: "imported",
    fields: '{"source":"rails_progress_import"}',
  });
  assert.equal((await evaluate()).candidates[0]?.group, "delete");
  await db.execute("UPDATE egghead_ResourceProgress SET fields = ?", [
    '{"source":"lesson_player_ended"}',
  ]);
  assert.equal((await evaluate()).candidates[0]?.holdReason, "cb_activity:ResourceProgress");
  await db.execute("DELETE FROM egghead_ResourceProgress");
  // Access we wrote ourselves for a course that was merged: they did nothing for it.
  await insert("Entitlement", {
    id: "merged",
    userId: "synthetic",
    entitlementType: "synthetic",
    sourceType: "course_copy_merge",
    sourceId: "4242",
    metadata: '{"railsUserId":"17","railsSellablePurchaseId":"4242"}',
  });
  assert.equal((await evaluate()).candidates[0]?.group, "delete");
  await db.execute("DELETE FROM egghead_Entitlement");
  const cases: { table: string; row: Record<string, string | null>; reason: string }[] = [
    {
      table: "UserRole",
      row: { userId: "synthetic", roleId: "synthetic-role" },
      reason: "cb_activity:UserRole",
    },
    {
      table: "UserPermission",
      row: { userId: "synthetic", permissionId: "synthetic-permission" },
      reason: "cb_activity:UserPermission",
    },
    {
      table: "Comment",
      row: { id: "comment", userId: "synthetic", text: "synthetic authored comment" },
      reason: "authored",
    },
    {
      table: "Session",
      row: { sessionToken: "synthetic-token", userId: "synthetic", expires: "2030-01-01 00:00:00" },
      reason: "cb_activity:Session",
    },
    {
      table: "Account",
      row: {
        userId: "synthetic",
        type: "oauth",
        provider: "synthetic",
        providerAccountId: "synthetic-account",
      },
      reason: "cb_activity:Account",
    },
    {
      table: "VerificationToken",
      row: {
        identifier: "preaxiom@example.invalid",
        token: "synthetic-verification",
        expires: "2030-01-01 00:00:00",
      },
      reason: "cb_activity:VerificationToken",
    },
    {
      table: "LessonProgress",
      row: { id: "lesson", userId: "synthetic" },
      reason: "cb_activity:LessonProgress",
    },
    {
      table: "Entitlement",
      row: {
        id: "grant",
        userId: "synthetic",
        entitlementType: "synthetic",
        sourceType: "native",
        sourceId: "native",
      },
      reason: "cb_activity:Entitlement",
    },
    {
      table: "Purchase",
      row: {
        id: "purchase",
        userId: "synthetic",
        productId: "synthetic-product",
        totalAmount: "0",
      },
      reason: "cb_activity:Purchase",
    },
    {
      table: "MerchantCharge",
      row: {
        id: "charge",
        userId: "synthetic",
        identifier: "ch_synthetic",
        merchantAccountId: "synthetic-account",
        merchantProductId: "synthetic-product",
        merchantCustomerId: "synthetic-customer",
      },
      reason: "cb_activity:MerchantCharge",
    },
    {
      table: "ContentResource",
      row: { id: "content", type: "lesson", createdById: "synthetic", fields: "{}" },
      reason: "authored",
    },
    {
      table: "Organization",
      row: { id: "owned", name: "synthetic", personalOrganizationUserId: "synthetic" },
      reason: "authored",
    },
  ];
  await sequence(cases, async (entry) => {
    await insert(entry.table, entry.row);
    assert.equal((await evaluate()).candidates[0]?.holdReason, entry.reason, entry.table);
    await db.execute(`DELETE FROM ${identifier(`egghead_${entry.table}`)}`);
  });
  await insert("Organization", { id: "org", name: "synthetic org" });
  await insert("OrganizationMembership", {
    id: "member",
    userId: "synthetic",
    organizationId: "org",
    invitedById: "another",
  });
  assert.equal((await evaluate()).candidates[0]?.holdReason, "cb_activity:OrganizationMembership");
  await db.execute("DELETE FROM egghead_OrganizationMembership");
  await db.execute("DELETE FROM egghead_Organization");
  const binding = input.facts.preAxiomBindings?.[0];
  assert.ok(binding);
  binding.optOutSource = "contact";
  assert.equal((await evaluate()).candidates[0]?.holdReason, "binding_unclear");
  binding.optOutSource = "login";
  binding.otherLiveUsers = 1;
  assert.equal((await evaluate()).candidates[0]?.holdReason, "returned");
  binding.otherLiveUsers = 0;
  await insert("MerchantCustomer", {
    id: "customer",
    userId: "synthetic",
    identifier: "cus_synthetic",
    merchantAccountId: "account",
  });
  await insert("MerchantSubscription", {
    id: "subscription",
    merchantAccountId: "account",
    merchantCustomerId: "customer",
    merchantProductId: "product",
  });
  assert.equal(
    (await evaluate()).candidates[0]?.holdReason,
    "stripe_unknown",
    "native integer MerchantSubscription status is not a proven terminal state",
  );
  await insert("Subscription", {
    id: "trial",
    productId: "product",
    merchantSubscriptionId: "subscription",
    status: "trialing",
  });
  assert.equal((await evaluate()).candidates[0]?.holdReason, "paid");
  await sequence(
    [
      "",
      "unexpected",
      "active",
      "past_due",
      "trialing",
      "unpaid",
      "incomplete",
      "paused",
      "canceled",
      "incomplete_expired",
    ],
    async (status) => {
      await db.execute("UPDATE egghead_Subscription SET status = ? WHERE id = 'trial'", [status]);
      const actualPlan = await evaluate();
      assert.ok(latestSnapshot);
      const user = latestSnapshot["egghead_User"]?.find((row) => row["id"] === "synthetic");
      assert.ok(user);
      // Both tables are read by the real bounded closure. Isolate the status
      // predicate so the integer merchant status cannot mask a Subscription bug.
      const reason = preAxiomHold({
        user,
        rails: input.facts,
        selected: new Map([["egghead_Subscription", latestSnapshot["egghead_Subscription"] ?? []]]),
        stripe: input.stripe.get("synthetic"),
      });
      assert.equal(
        reason,
        ["canceled", "incomplete_expired"].includes(status)
          ? null
          : status === "" || status === "unexpected"
            ? "stripe_unknown"
            : "paid",
        status,
      );
      assert.equal(
        actualPlan.candidates[0]?.group === "delete",
        false,
        "unknown native merchant status still holds even with a terminal Subscription",
      );
    },
  );
  await db.execute("DELETE FROM egghead_Subscription");
  await db.execute("DELETE FROM egghead_MerchantSubscription");
  await db.execute("DELETE FROM egghead_MerchantCustomer");
  input.stripe.set("synthetic", { live: 1, latest: 0, complete: true, openDisputes: 0 });
  assert.equal((await evaluate()).candidates[0]?.holdReason, "paid");
  input.stripe.clear();
  assert.equal((await evaluate()).candidates[0]?.holdReason, "stripe_unknown");
});

void test("native independent subscription status sources cannot mask a hold", async (t) => {
  const input = await fixture(),
    id = "paired-status-user",
    key = "synthetic-pre-axiom-key",
    email = "paired-status@example.invalid";
  const hmac = await suppressionHmac(email, key);
  input.facts.resolvedRailsUserId = "18";
  for (const binding of input.facts.preAxiomBindings ?? []) binding.railsUserId = "18";
  await insert("User", {
    id,
    email,
    fields: '{"legacyRailsUserId":"18"}',
    createdAt: "2020-01-01 00:00:00",
  });
  await insert("ErasureSuppression", {
    hmac,
    source: "synthetic",
    createdAt: "2020-01-01 00:00:00",
  });
  await insert("MerchantCustomer", {
    id: "paired-customer",
    userId: id,
    identifier: "cus_paired",
    merchantAccountId: "paired-account",
  });
  await insert("MerchantSubscription", {
    id: "paired-merchant",
    merchantAccountId: "paired-account",
    merchantCustomerId: "paired-customer",
    merchantProductId: "paired-product",
  });
  // Production's column is NOT NULL. This private test database alone permits
  // NULL to exercise defensive validation of a missing top-level status. The
  // fixture file and production schema are unchanged; the column is restored.
  await db.query(
    "ALTER TABLE egghead_Subscription MODIFY COLUMN status varchar(191) COLLATE utf8mb4_unicode_ci NULL DEFAULT 'active'",
  );
  try {
    await sequence(subscriptionStatusCases, async (entry) => {
      await t.test(entry.name, async () => {
        await insert("Subscription", {
          id: "paired-subscription",
          productId: "paired-product",
          merchantSubscriptionId: "paired-merchant",
          status: entry.top,
          fields: entry.fields,
        });
        try {
          const discovery = await discover(db, columns, key),
            match = discovery.matches.get(id);
          assert.ok(match);
          const snapshot = await targeted({
            marketingKey: undefined,
            db,
            columns,
            id,
            match,
            discovery,
            lock: false,
          });
          const user = snapshot["egghead_User"]?.find((row) => row["id"] === id),
            row = snapshot["egghead_Subscription"]?.find(
              (value) => value["id"] === "paired-subscription",
            );
          assert.ok(user && row);
          assert.equal(row["status"], entry.top, "actual MySQL value reaches the bounded snapshot");
          // Isolate the row's predicate after the real bounded read: the real
          // MerchantSubscription integer status is independently unknown and
          // must not mask unsafe Subscription classification in either direction.
          assert.equal(
            preAxiomHold({
              user,
              rails: input.facts,
              selected: new Map([["egghead_Subscription", [row]]]),
              stripe: input.stripe.get("synthetic"),
            }),
            entry.reason,
          );
        } finally {
          await db.execute("DELETE FROM egghead_Subscription WHERE id = ?", [
            "paired-subscription",
          ]);
        }
      });
    });
  } finally {
    await db.query(
      "ALTER TABLE egghead_Subscription MODIFY COLUMN status varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active'",
    );
  }
});
