// Native MySQL evidence for the subscription store: row locks, concurrent
// claims, real rollback, and the query plans of the statements the store sends.
//
// Opt-in, never part of `pnpm check`: it needs a disposable local MySQL 8.
//   SUBSCRIPTION_MYSQL_URL=mysql://root@127.0.0.1:3307/coursebuilder_subscription_test \
//     pnpm subscription:mysql-test
// The URL must pass the local Docker guard and name an existing database ending
// in `_test`. The suite adds the Drizzle schema with a non-forced `drizzle-kit push`
// (it refuses anything that would lose data), inserts rows under a run-unique
// prefix, and briefly enables the server's general log to capture query plans.
// It deletes nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test, mock } from "node:test";
import { drizzle } from "drizzle-orm/mysql2";
import { sql as checkoutSql } from "drizzle-orm";
import * as checkoutSchema from "../apps/web/src/db/schema";
import { readFileSync } from "node:fs";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { CourseBuilder } from "@coursebuilder/server/http";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { StepRun } from "../apps/web/src/inngest/subscription-billing";
import { completedSubscriptionCheckout as completedCheckout } from "./subscription-checkout-fixture";

const rawUrl = process.env["SUBSCRIPTION_MYSQL_URL"];
if (!rawUrl)
  throw new Error("Set SUBSCRIPTION_MYSQL_URL to a disposable local MySQL *_test database");
const runtime = process.env["EGGHEAD_RUNTIME"];
if (runtime && runtime !== "local")
  throw new Error("The native subscription suite only runs with EGGHEAD_RUNTIME=local");
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = rawUrl;
process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";

const localDocker = await import("../apps/web/src/db/local-docker");
const safety = localDocker.assertLocalDockerDatabaseUrl(rawUrl);
if (!safety.database.endsWith("_test") || !/^[a-z0-9_]+$/.test(safety.database))
  throw new Error("The native subscription suite needs a database named *_test");

const { getMembershipDatabase } = await import("../apps/web/src/subscriptions/database");
const { createSubscriptionStore } = await import("../apps/web/src/subscriptions/store");
const { subscriptionGrantId } = await import("../apps/web/src/subscriptions/access");
const { normalizeStripeBillingSnapshot } =
  await import("../apps/web/src/subscriptions/stripe-billing");
const lifecycle = await import("../apps/web/src/subscriptions/lifecycle");
type SubscriptionState = z.infer<typeof lifecycle.subscriptionStateSchema>;
type SubscriptionSnapshot = z.infer<typeof lifecycle.subscriptionSnapshotSchema>;

const NOW = Date.parse("2026-11-18T12:00:00.000Z");
const PERIOD_END = NOW / 1000 + 30 * 24 * 3600;
const rowsSchema = z.array(z.record(z.string(), z.unknown()));
// Each synthetic buyer and subscription carries RUN. Reuse the fixture catalog.
const RUN = `it${Date.now().toString(36)}`;

function prepareDatabase() {
  const webDir = fileURLToPath(new URL("../apps/web", import.meta.url));
  const push = spawnSync(
    "pnpm",
    ["exec", "drizzle-kit", "push", "--config=test/subscription-drizzle.config.ts"],
    {
      cwd: webDir,
      env: { ...process.env, DATABASE_URL: rawUrl },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    },
  );
  if (push.status !== 0) throw new Error(`drizzle-kit push failed:\n${push.stdout}${push.stderr}`);
}

prepareDatabase();
const pool = localDocker.getEggheadMysqlPool();
// Match the two older, differently collated production tables. This only
// runs on the disposable loopback *_test database checked above. All other
// tables in a fresh MySQL 8 fixture use utf8mb4_0900_ai_ci.
await Promise.all([
  pool.query(
    "ALTER TABLE egghead_Subscription CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
  ),
  pool.query(
    "ALTER TABLE egghead_MerchantSubscription CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
  ),
]);
const database = getMembershipDatabase();
await pool.query(
  "INSERT IGNORE INTO egghead_MerchantAccount (id, label, identifier, status) VALUES ('it-account', 'stripe', 'it-stripe', 1)",
);
process.env["STRIPE_WEBHOOK_SECRET"] = "synthetic-webhook-secret";
// The marker seam reads Stripe; these tests own every seeded subscription and
// prove the seam's call shape separately below.
const store = createSubscriptionStore(
  database,
  () => NOW,
  async () => true,
);
const customerFor = (stripeSubscriptionId: string) => stripeSubscriptionId.replace(/^sub_/, "cus_");
/** Reconcile an event the marker routed to CourseBuilder for the seeded customer. */
const reconcileAs = (snapshot: SubscriptionSnapshot) =>
  store.reconcile(snapshot, {
    owner: "cb",
    stripeCustomerId: customerFor(snapshot.stripeSubscriptionId),
  });

/**
 * The store above runs at NOW, and its rows carry dates near NOW (PERIOD_END is
 * 2026-12-18). The app's team and subscription reads judge those dates against
 * the process clock (`new Date()`, `Date.now()`), so on the real clock these
 * fixtures expire. Run each read with Date pinned to NOW; timers keep running.
 * Reads can overlap (Promise.all), so the pin is counted.
 */
let readsAtNow = 0;
function readAtNow<A extends unknown[], R>(read: (...args: A) => Promise<R>) {
  return async (...args: A): Promise<R> => {
    if (readsAtNow++ === 0) mock.timers.enable({ apis: ["Date"], now: NOW });
    try {
      return await read(...args);
    } finally {
      if (--readsAtNow === 0) mock.timers.reset();
    }
  };
}
const subscriptionStatus = await import("../apps/web/src/subscriptions/status");
const subscriptionTeam = await import("../apps/web/src/subscriptions/team");
const getCurrentSubscriptionForUser = readAtNow(subscriptionStatus.getCurrentSubscriptionForUser);
const getBillingSubscriptionForUser = readAtNow(subscriptionStatus.getBillingSubscriptionForUser);
const getOwnedTeamSubscription = readAtNow(subscriptionTeam.getOwnedTeamSubscription);
const getTeamInviteDetails = readAtNow(subscriptionTeam.getTeamInviteDetails);
const getTeamMembershipForUser = readAtNow(subscriptionTeam.getTeamMembershipForUser);

const DAY_MS = 24 * 60 * 60 * 1000;

async function rows(sql: string, values: unknown[] = []) {
  const [result] = await pool.query(sql, values);
  return rowsSchema.parse(result);
}

let sequence = 0;
type Seeded = { subscriptionId: string; stripeSubscriptionId: string; organizationId: string };

async function seed(input: {
  seats: number;
  assigned: string[];
  insertSubscription?: boolean;
  kind?: "individual" | "team";
  status?: SubscriptionState["status"];
  organizationId?: string;
}): Promise<Seeded> {
  const n = `${RUN}-${++sequence}`;
  const ids = {
    subscriptionId: `subscription-${n}`,
    stripeSubscriptionId: `sub_${n}`,
    organizationId: input.organizationId ?? `organization-${n}`,
  };
  const ownerId = input.assigned[0] ?? "owner";
  await pool.query(`INSERT IGNORE INTO egghead_Organization (id, name) VALUES (?, ?)`, [
    ids.organizationId,
    `Integration team ${n}`,
  ]);
  await pool.query(
    `INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier) VALUES (?, ?, 'it-account', ?)`,
    [`customer-${n}`, ownerId, `cus_${n}`],
  );
  await pool.query(
    `INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId) VALUES (?, 'it-account', ?, ?, 'it-product')`,
    [`merchant-subscription-${n}`, ids.stripeSubscriptionId, `customer-${n}`],
  );
  const state: SubscriptionState = {
    ownerId,
    kind: input.kind ?? "team",
    seats: input.seats,
    status: input.status ?? "active",
    currentPeriodEnd: PERIOD_END,
    assignments: input.assigned.map((userId) => ({ userId, assignedAt: NOW - 1000 })),
    revision: null,
    reduction: null,
  };
  if (input.insertSubscription !== false)
    await pool.query(
      `INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES (?, ?, 'it-product', ?, ?, ?)`,
      [
        ids.subscriptionId,
        ids.organizationId,
        `merchant-subscription-${n}`,
        state.status,
        JSON.stringify({
          ownerId,
          seats: state.seats,
          membershipKind: state.kind,
          membershipState: state,
        }),
      ],
    );
  return ids;
}

function billing(
  seeded: Seeded,
  overrides: Partial<Omit<SubscriptionSnapshot, "event">> & {
    event: Partial<SubscriptionSnapshot["event"]> & { id: string; createdAt: number };
  },
): SubscriptionSnapshot {
  const { event, ...rest } = overrides;
  return {
    stripeSubscriptionId: seeded.stripeSubscriptionId,
    status: "active",
    seats: 1,
    currentPeriodEnd: PERIOD_END,
    ...rest,
    event: { observedAt: NOW, kind: "subscription_update", ...event },
  };
}

async function activeGrantUsers(seeded: Seeded) {
  const result = await rows(
    `SELECT userId FROM egghead_Entitlement WHERE sourceType = 'stripe_subscription' AND sourceId = ? AND deletedAt IS NULL ORDER BY userId`,
    [seeded.subscriptionId],
  );
  return result.map((row) => z.string().parse(row["userId"]));
}

async function storedState(seeded: Seeded) {
  const [row] = await rows(`SELECT status, fields FROM egghead_Subscription WHERE id = ?`, [
    seeded.subscriptionId,
  ]);
  const fields = z.object({ membershipState: z.unknown() }).parse(row?.["fields"]);
  return lifecycle.subscriptionStateSchema.parse(fields.membershipState);
}

async function membershipUsers(seeded: Seeded) {
  const result = await rows(
    `SELECT userId FROM egghead_OrganizationMembership WHERE organizationId = ? ORDER BY userId`,
    [seeded.organizationId],
  );
  return result.map((row) => z.string().parse(row["userId"]));
}

async function seedFiller() {
  // Realistic plans need more than a handful of rows; fill the hot tables with
  // unrelated subscriptions so the optimizer has a reason to prefer indexes.
  const filler = 2000;
  const values = (build: (index: number) => unknown[]) =>
    Array.from({ length: filler }, (_, index) => build(index));
  await pool.query(
    `INSERT IGNORE INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId) VALUES ?`,
    [
      values((i) => [
        `filler-ms-${i}`,
        "it-account",
        `sub_filler_${i}`,
        `filler-mc-${i}`,
        "it-product",
      ]),
    ],
  );
  await pool.query(
    `INSERT IGNORE INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId) VALUES ?`,
    [values((i) => [`filler-s-${i}`, `filler-org-${i}`, "it-product", `filler-ms-${i}`])],
  );
  await pool.query(
    `INSERT IGNORE INTO egghead_Entitlement (id, entitlementType, userId, organizationId, sourceType, sourceId) VALUES ?`,
    [
      values((i) => [
        `filler-e-${i}`,
        "egghead_all_access_subscription",
        `filler-u-${i}`,
        `filler-org-${i}`,
        "stripe_subscription",
        `filler-s-${i}`,
      ]),
    ],
  );
  await pool.query(
    `INSERT IGNORE INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId) VALUES ?`,
    [values((i) => [`filler-om-${i}`, `filler-org-${i}`, `filler-u-${i}`, `filler-u-${i}`])],
  );
  await pool.query(
    `ANALYZE TABLE egghead_MerchantSubscription, egghead_Subscription, egghead_Entitlement, egghead_OrganizationMembership, egghead_MerchantCustomer`,
  );
}

await seedFiller();

await test("concurrent seat claims on one team never exceed purchased capacity", async () => {
  const seeded = await seed({ seats: 5, assigned: ["owner"] });
  const claimants = Array.from({ length: 12 }, (_, index) => `claimant-${index}`);
  const results = await Promise.all(
    claimants.map((userId) =>
      store.assignSeat({ subscriptionId: seeded.subscriptionId, ownerId: "owner", userId }),
    ),
  );
  const statuses = results.map((result) => result.status);
  assert.equal(statuses.filter((status) => status === "assigned").length, 4);
  assert.equal(statuses.filter((status) => status === "full").length, 8);
  const state = await storedState(seeded);
  assert.equal(state.assignments.length, 5);
  const grants = await activeGrantUsers(seeded);
  assert.deepEqual(grants, state.assignments.map((assignment) => assignment.userId).toSorted());
  assert.deepEqual(await membershipUsers(seeded), grants);
});

await test("a held row lock serializes a removal and a renewal, and the renewal keeps the removal", async () => {
  const seeded = await seed({ seats: 3, assigned: ["owner", "member-a", "member-b"] });
  assert.equal(
    (await reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_seed", createdAt: 100 } })))
      .status,
    "applied",
  );
  assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "member-b", "owner"]);

  const holder = await localDocker.createEggheadMysqlConnection();
  try {
    await holder.query("START TRANSACTION");
    await holder.query("SELECT id FROM egghead_Subscription WHERE id = ? FOR UPDATE", [
      seeded.subscriptionId,
    ]);
    let settled = 0;
    const removal = store
      .removeSeat({ subscriptionId: seeded.subscriptionId, ownerId: "owner", userId: "member-a" })
      .finally(() => settled++);
    const renewal = reconcileAs(
      billing(seeded, {
        seats: 3,
        currentPeriodEnd: PERIOD_END + 3600,
        event: { id: "evt_renewal", createdAt: 200 },
      }),
    ).finally(() => settled++);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(settled, 0, "both writers wait on the subscription row lock");
    await holder.query("COMMIT");
    assert.equal((await removal).status, "removed");
    assert.equal((await renewal).status, "applied");
  } finally {
    await holder.end();
  }
  const state = await storedState(seeded);
  assert.equal(state.currentPeriodEnd, PERIOD_END + 3600);
  assert.deepEqual(await activeGrantUsers(seeded), ["member-b", "owner"]);
});

await test("stale and duplicate Stripe observations leave the committed row untouched", async () => {
  const seeded = await seed({ seats: 5, assigned: ["owner", "member-a"] });
  const newer = billing(seeded, { seats: 5, event: { id: "evt_newer", createdAt: 200 } });
  assert.equal((await reconcileAs(newer)).status, "applied");
  const [committed] = await rows(`SELECT fields FROM egghead_Subscription WHERE id = ?`, [
    seeded.subscriptionId,
  ]);
  const older = billing(seeded, {
    seats: 1,
    status: "unpaid",
    event: { id: "evt_older", createdAt: 100 },
  });
  assert.equal((await reconcileAs(older)).status, "unchanged");
  assert.equal((await reconcileAs(newer)).status, "unchanged");
  const [afterwards] = await rows(`SELECT fields FROM egghead_Subscription WHERE id = ?`, [
    seeded.subscriptionId,
  ]);
  assert.deepEqual(afterwards, committed);
  assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "owner"]);
});

await test("a failure inside the projection rolls back every statement in MySQL and can retry", async () => {
  const seeded = await seed({ seats: 3, assigned: ["owner", "member-a"] });
  assert.equal(
    (await reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_seed", createdAt: 100 } })))
      .status,
    "applied",
  );
  const stateBefore = await storedState(seeded);
  // A real server-side failure on the last projection statement: the membership
  // insert and the grant revocation have already run inside the transaction.
  const trigger = `${RUN}_poison_grant`;
  await pool.query(
    `CREATE TRIGGER ${trigger} BEFORE INSERT ON egghead_Entitlement FOR EACH ROW BEGIN IF NEW.userId = 'poison' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic grant failure'; END IF; END`,
  );
  try {
    await assert.rejects(
      store.assignSeat({
        subscriptionId: seeded.subscriptionId,
        ownerId: "owner",
        userId: "poison",
      }),
      /synthetic grant failure/,
    );
  } finally {
    // Removes only the trigger this run created above.
    await pool.query(`DROP TRIGGER ${trigger}`);
  }
  assert.deepEqual(await storedState(seeded), stateBefore);
  assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "owner"]);
  assert.deepEqual(await membershipUsers(seeded), ["member-a", "owner"]);
  assert.equal(
    (
      await store.assignSeat({
        subscriptionId: seeded.subscriptionId,
        ownerId: "owner",
        userId: "poison",
      })
    ).status,
    "assigned",
  );
  assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "owner", "poison"]);
});

await test("final cancellation is terminal in MySQL even when a later update arrives", async () => {
  const seeded = await seed({ seats: 2, assigned: ["owner", "member-a"] });
  await reconcileAs(billing(seeded, { seats: 2, event: { id: "evt_seed", createdAt: 100 } }));
  const deletion = billing(seeded, {
    seats: 2,
    status: "canceled",
    currentPeriodEnd: null,
    event: { id: "evt_deleted", createdAt: 300, kind: "subscription_deleted" },
  });
  assert.equal((await reconcileAs(deletion)).status, "applied");
  assert.deepEqual(await activeGrantUsers(seeded), []);
  const late = billing(seeded, { seats: 2, event: { id: "evt_late_update", createdAt: 400 } });
  assert.equal((await reconcileAs(late)).status, "unchanged");
  assert.deepEqual(await activeGrantUsers(seeded), []);
  assert.equal((await storedState(seeded)).status, "canceled");
  const [row] = await rows(`SELECT status FROM egghead_Subscription WHERE id = ?`, [
    seeded.subscriptionId,
  ]);
  assert.equal(row?.["status"], "canceled");
});

await test("a verified grace expiry removes only the least recent learners and permits a guarded restore", async () => {
  const { DAY, graceDeadline } = await import("../apps/web/src/subscriptions/team-grace");
  const { formerMembers } = await import("../apps/web/src/subscriptions/team-history");
  const [active, older, never] = [`${RUN}-active`, `${RUN}-older`, `${RUN}-never`] as const;
  const seeded = await seed({ seats: 4, assigned: ["owner", older, active, never] });
  const { subscriptionId } = seeded;
  await pool.query(
    readFileSync(
      new URL(
        "../apps/web/src/subscriptions/migrations/0001-team-seat-history.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  await pool.query(
    "UPDATE egghead_Subscription SET fields=JSON_SET(fields,'$.teamActivated',CAST('true' AS JSON),'$.teamCheckout',JSON_OBJECT('origin','signed','version',1,'quote',JSON_OBJECT('mode','test'))) WHERE id=?",
    [subscriptionId],
  );
  await pool.query("INSERT INTO egghead_User(id,email) VALUES ?", [
    [active, older, never].map((id) => [id, id + "@example.invalid"]),
  ]);
  await pool.query(
    "INSERT INTO egghead_ContentResource(id,type,createdById) VALUES (?,'lesson','owner'),(?,'course','owner')",
    [RUN, RUN + "-course"],
  );
  await pool.query(
    "INSERT INTO egghead_ResourceProgress(userId,resourceId,completedAt) VALUES (?,?,FROM_UNIXTIME(?)),(?,?,FROM_UNIXTIME(?)),(?,?,FROM_UNIXTIME(?))",
    [
      active,
      RUN,
      (NOW + DAY) / 1000,
      older,
      RUN,
      NOW / 1000,
      never,
      RUN + "-course",
      (NOW + 2 * DAY) / 1000,
    ],
  );
  let now = NOW;
  const clockStore = createSubscriptionStore(
    database,
    () => now,
    async () => true,
  );
  const observe = (seats: number, id: string) =>
    clockStore.reconcile(
      billing(seeded, {
        seats,
        seatsReported: true,
        event: { id, createdAt: 100, observedAt: now },
      }),
      { owner: "cb", stripeCustomerId: customerFor(seeded.stripeSubscriptionId) },
    );
  process.env["EGGHEAD_TEAM_GRACE_ENABLED"] = "1";
  try {
    await observe(3, "cut");
    assert.equal((await storedState(seeded)).grace?.startedAt, NOW);
    assert.equal((await clockStore.markReminder(subscriptionId, "cut", 0)).status, "recorded");
    assert.equal((await clockStore.markReminder(subscriptionId, "cut", 0)).status, "stale");
    now += 6 * DAY;
    await observe(2, "deeper");
    assert.equal((await storedState(seeded)).grace?.startedAt, NOW);
    assert.equal((await clockStore.enforceGrace(subscriptionId, "deeper")).status, "stale");
    now = graceDeadline(NOW) - 1;
    assert.equal((await clockStore.enforceGrace(subscriptionId, "deeper")).status, "stale");
    now++;
    await observe(2, "verified");
    assert.equal((await clockStore.enforceGrace(subscriptionId, "deeper")).status, "stale");
    assert.equal((await clockStore.enforceGrace(subscriptionId, "verified")).status, "prepared");
    assert.equal((await clockStore.enforceGrace(subscriptionId, "verified")).status, "stale");
    assert.deepEqual(await activeGrantUsers(seeded), [active, "owner"].toSorted());
    const former = await formerMembers(subscriptionId, await storedState(seeded));
    assert.equal(former.length, 2);
    const member = former.find((m) => m.userId === older);
    assert.ok(member);
    assert.equal(member.reason, "expired");
    const input = {
      subscriptionId,
      ownerId: "owner",
      userId: older,
      historyId: member.id,
      revision: "verified",
    };
    assert.equal((await clockStore.restoreSeat(input)).status, "full");
    now++;
    await observe(3, "increase");
    assert.equal((await clockStore.restoreSeat(input)).status, "not-found");
    input.revision = "increase";
    assert.equal((await clockStore.restoreSeat({ ...input, userId: never })).status, "not-found");
    assert.equal((await clockStore.restoreSeat(input)).status, "assigned");
    assert.equal((await formerMembers(subscriptionId, await storedState(seeded))).length, 1);
    assert.equal((await clockStore.removeSeat(input)).status, "removed");
    assert.equal((await clockStore.restoreSeat(input)).status, "not-found");
    const history = await rows(
      "select reason from egghead_TeamSeatHistory where subscriptionId=? order by id",
      [subscriptionId],
    );
    assert.deepEqual(
      history.map((r) => r["reason"]),
      ["expired", "expired", "owner"],
    );
    now++;
    await observe(1, "cut-again");
    now++;
    await observe(2, "recovered");
    assert.equal((await storedState(seeded)).grace, undefined);
    assert.equal((await clockStore.enforceGrace(subscriptionId, "cut-again")).status, "stale");
  } finally {
    delete process.env["EGGHEAD_TEAM_GRACE_ENABLED"];
  }
});

await test("a verified Stripe return wins over a delayed observation and a later increase cancels review", async () => {
  const { rosterVersion } = await import("../apps/web/src/subscriptions/roster-version");
  const assigned = ["owner", "a", "b", "c", "d", "e", "f", "g"];
  const seeded = await seed({ seats: 8, assigned });
  const stripeCustomerId = customerFor(seeded.stripeSubscriptionId);
  const ownerId = "owner";
  const target = { id: seeded.subscriptionId, ownerId };
  const route = { owner: "cb", stripeCustomerId } as const;
  const cut = billing(seeded, {
    seats: 5,
    seatsReported: true,
    stripeCustomerId,
    event: { id: "return", createdAt: 0, observedAt: NOW + 10 },
  });
  assert.equal((await store.reconcile(cut, route, target)).status, "not-owner");
  await pool.query(
    "UPDATE egghead_Subscription SET fields=JSON_SET(fields,'$.teamActivated',CAST('true' AS JSON),'$.teamCheckout',JSON_OBJECT('origin','signed','version',1,'quote',JSON_OBJECT('mode','test'))) WHERE id=?",
    [seeded.subscriptionId],
  );
  assert.equal(
    (await store.reconcile(cut, route, { ...target, ownerId: "other" })).status,
    "not-owner",
  );
  assert.equal((await store.reconcile(cut, route, target)).status, "applied");
  assert.equal(
    (
      await reconcileAs(
        billing(seeded, { seats: 8, event: { id: "earlier-read", createdAt: 300 } }),
      )
    ).status,
    "unchanged",
  );
  const over = await storedState(seeded);
  assert.equal(over.seats, 5);
  assert.equal(lifecycle.subscriptionInviteState(over, NOW), "paused");
  assert.deepEqual(await activeGrantUsers(seeded), assigned.toSorted());
  assert.equal(
    (await store.removeSeat({ ownerId, subscriptionId: seeded.subscriptionId, userId: "a" }))
      .status,
    "not-found",
  );
  await reconcileAs(
    billing(seeded, { seats: 9, event: { id: "increase", createdAt: 301, observedAt: NOW + 20 } }),
  );
  assert.equal(
    (
      await store.prepareReduction({
        subscriptionId: seeded.subscriptionId,
        ownerId,
        seats: 5,
        version: rosterVersion(over),
        retainedUserIds: assigned.slice(0, 5),
      })
    ).status,
    "invalid-selection",
  );
  assert.deepEqual(await activeGrantUsers(seeded), assigned.toSorted());
  assert.equal(lifecycle.subscriptionAvailableSeats(await storedState(seeded), NOW), 1);
});

await test("advance selections are refused and an increase clears review without removals", async () => {
  const seeded = await seed({ seats: 3, assigned: ["owner", "member-a", "member-b"] });
  await reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_seed", createdAt: 100 } }));
  assert.equal(
    (
      await store.prepareReduction({
        subscriptionId: seeded.subscriptionId,
        ownerId: "owner",
        seats: 2,
        retainedUserIds: ["owner", "member-b"],
      })
    ).status,
    "invalid-selection",
  );
  assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "member-b", "owner"]);
  await reconcileAs(billing(seeded, { seats: 2, event: { id: "evt_reduced", createdAt: 200 } }));
  assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "member-b", "owner"]);
  await reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_regrown", createdAt: 300 } }));
  assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "member-b", "owner"]);
});

/** The logged lines carrying one alert or receipt code. */
function lines(spy: { mock: { calls: { arguments: unknown[] }[] } }, code: string) {
  return spy.mock.calls
    .map((call) => String(call.arguments[0]))
    .filter((line) => line.includes(code + " "));
}

await test("an unplanned seat cut keeps everyone's access, tells the desk once, and clears when the owner picks", async () => {
  const seeded = await seed({ seats: 3, assigned: ["owner", "member-a", "member-b"] });
  const alerts = mock.method(console, "error", () => {});
  const receipts = mock.method(console, "info", () => {});
  try {
    await reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_seed", createdAt: 100 } }));
    await reconcileAs(billing(seeded, { seats: 2, event: { id: "evt_cut", createdAt: 200 } }));
    assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "member-b", "owner"]);
    assert.equal(lines(alerts, "alert=team-over-capacity").length, 1);
    // Value-free: the local subscription id only, never a Stripe id.
    assert.equal(
      lines(alerts, "alert=team-over-capacity")[0],
      `[egghead-subscriptions] alert=team-over-capacity ${JSON.stringify({ subscriptionId: seeded.subscriptionId })}`,
    );
    // Still over capacity on the next event: no second alert, nobody cut off.
    await reconcileAs(
      billing(seeded, { seats: 2, event: { id: "evt_cut_again", createdAt: 300 } }),
    );
    assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "member-b", "owner"]);
    assert.equal(lines(alerts, "alert=team-over-capacity").length, 1);
    assert.equal(
      (
        await store.prepareReduction({
          subscriptionId: seeded.subscriptionId,
          ownerId: "owner",
          seats: 2,
          retainedUserIds: ["owner", "member-a"],
        })
      ).status,
      "prepared",
    );
    assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "owner"]);
    assert.equal(lines(receipts, "receipt=team-over-capacity-cleared").length, 1);
    // A later cut enters again, and the desk hears again.
    await reconcileAs(billing(seeded, { seats: 1, event: { id: "evt_recut", createdAt: 400 } }));
    assert.deepEqual(await activeGrantUsers(seeded), ["member-a", "owner"]);
    assert.equal(lines(alerts, "alert=team-over-capacity").length, 2);
    // Over capacity and then unpaid: nobody keeps a grant.
    await reconcileAs(
      billing(seeded, { seats: 1, status: "unpaid", event: { id: "evt_lapse", createdAt: 500 } }),
    );
    assert.deepEqual(await activeGrantUsers(seeded), []);
    assert.equal(lines(alerts, "alert=team-over-capacity").length, 2);
  } finally {
    alerts.mock.restore();
    receipts.mock.restore();
  }
});

await test("an over-capacity team's owner gets the over-capacity pricing panel, and it clears once they choose", async () => {
  const { pricingPanel } = await import("../apps/web/src/subscriptions/pricing-state");
  const owner = `paused-owner-${RUN}`;
  await pool.query(`INSERT INTO egghead_User (id, email) VALUES (?, ?)`, [
    owner,
    `${owner}@example.test`,
  ]);
  const seeded = await seed({ seats: 3, assigned: [owner, "paused-a", "paused-b"] });
  await reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_p_seed", createdAt: 100 } }));
  await reconcileAs(billing(seeded, { seats: 2, event: { id: "evt_p_cut", createdAt: 200 } }));
  // The same inputs the /pricing page computes.
  const panelFor = async () => {
    const [current, team] = await Promise.all([
      getCurrentSubscriptionForUser(owner),
      getOwnedTeamSubscription(owner),
    ]);
    return pricingPanel({
      hasCurrentSubscription: Boolean(current),
      optionCount: 1,
      checkoutOpen: true,
      ownedTeamOverCapacity:
        team !== null && team.id === current?.id && team.capacityReviewRequired,
    });
  };
  assert.equal(await panelFor(), "over-capacity");
  await store.prepareReduction({
    subscriptionId: seeded.subscriptionId,
    ownerId: owner,
    seats: 2,
    retainedUserIds: [owner, "paused-a"],
  });
  assert.equal(await panelFor(), "current");
});

await test("invites to a paused or suspended team say paused, and to an ended one closed", async () => {
  const owner = `invite-owner-${RUN}`;
  await pool.query(`INSERT INTO egghead_User (id, email) VALUES (?, ?)`, [
    owner,
    `${owner}@example.test`,
  ]);
  const seeded = await seed({ seats: 3, assigned: [owner, "invite-a", "invite-b"] });
  const inviteState = async () =>
    (await getTeamInviteDetails(seeded.subscriptionId))?.inviteState ?? null;
  await reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_i_seed", createdAt: 100 } }));
  assert.equal(await inviteState(), "full");
  await reconcileAs(billing(seeded, { seats: 2, event: { id: "evt_i_cut", createdAt: 200 } }));
  assert.equal(await inviteState(), "paused", "capacity review");
  await reconcileAs(
    billing(seeded, { seats: 4, status: "unpaid", event: { id: "evt_i_unpaid", createdAt: 300 } }),
  );
  assert.equal(await inviteState(), "paused", "suspended");
  await reconcileAs(billing(seeded, { seats: 4, event: { id: "evt_i_back", createdAt: 400 } }));
  assert.equal(await inviteState(), "open");
  await reconcileAs(
    billing(seeded, {
      seats: 4,
      status: "canceled",
      event: { id: "evt_i_end", createdAt: 500, kind: "subscription_deleted" },
    }),
  );
  assert.equal(await inviteState(), "closed");
});

await test("a legacy team over capacity can confirm the roster before its first lifecycle write", async () => {
  const owner = "review-owner-" + RUN;
  const keep = "review-keep-" + RUN;
  const leave = "review-leave-" + RUN;
  const assigned = [owner, keep, leave];
  await pool.query("INSERT INTO egghead_User (id,email) VALUES ?", [
    assigned.map((id) => [id, id + "@example.test"]),
  ]);
  const seeded = await seed({ seats: 3, assigned });
  await reconcileAs(billing(seeded, { seats: 3, event: { id: "legacy-seed", createdAt: 100 } }));
  await pool.query(
    "UPDATE egghead_Subscription SET fields=JSON_OBJECT('ownerId', ?, 'seats', 2) WHERE id=?",
    [owner, seeded.subscriptionId],
  );
  const team = await getOwnedTeamSubscription(owner);
  assert.ok(team?.capacityReviewRequired && team.capacityAccessKept && team.version);
  assert.equal(team.signedTestTeam, false);
  assert.equal(team.availableSeats, 0);
  assert.deepEqual(team.members.map((m) => m.userId).toSorted(), assigned.toSorted());
  const selection = {
    subscriptionId: team.id,
    ownerId: owner,
    seats: 2,
    retainedUserIds: [owner, keep],
    version: team.version,
  };
  assert.equal((await store.prepareReduction(selection)).status, "prepared");
  assert.deepEqual(await activeGrantUsers(seeded), [owner, keep].toSorted());
  assert.equal((await getOwnedTeamSubscription(owner))?.capacityReviewRequired, false);
  assert.equal((await store.prepareReduction(selection)).status, "invalid-selection");
});

await test("a team owner with a seat on somebody else's team reads that team, whichever came first", async () => {
  const people = { boss: `seat-boss-${RUN}`, first: `seat-a-${RUN}`, second: `seat-b-${RUN}` };
  await pool.query(`INSERT INTO egghead_User (id, email) VALUES ?`, [
    Object.values(people).map((id) => [id, `${id}@example.test`]),
  ]);
  const team = async (assigned: string[], event: string) => {
    const seeded = await seed({ seats: 3, assigned });
    const paid = billing(seeded, { seats: 3, event: { id: event, createdAt: 100 } });
    assert.equal((await reconcileAs(paid)).status, "applied");
    return seeded.subscriptionId;
  };
  await team([people.first], "evt_own_first");
  const others = await team([people.boss, people.first, people.second], "evt_others");
  const own = await team([people.second], "evt_own_second");
  assert.equal((await getTeamMembershipForUser(people.first))?.ownerId, people.boss);
  assert.equal((await getTeamMembershipForUser(people.second))?.subscriptionId, others);
  // Without a seat elsewhere it's their own.
  await store.removeSeat({ subscriptionId: others, ownerId: people.boss, userId: people.second });
  assert.equal((await getTeamMembershipForUser(people.second))?.subscriptionId, own);
});

await test("somebody who left a team and came back joined on the day they came back", async () => {
  const [owner, member] = [`back-owner-${RUN}`, `back-member-${RUN}`];
  await pool.query(`INSERT INTO egghead_User (id, email) VALUES ?`, [
    [owner, member].map((id) => [id, `${id}@example.test`]),
  ]);
  const seeded = await seed({ seats: 3, assigned: [owner, member] });
  const seat = { subscriptionId: seeded.subscriptionId, ownerId: owner, userId: member };
  await pool.query(
    `INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId, createdAt) VALUES ?`,
    [
      [owner, member].map((id) => [
        `first-${id}`,
        seeded.organizationId,
        owner,
        id,
        new Date(NOW - 9 * DAY_MS),
      ]),
    ],
  );
  const joined = async () =>
    (await getOwnedTeamSubscription(owner))?.members
      .find(({ userId }) => userId === member)
      ?.joinedAt.getTime();
  assert.equal(await joined(), NOW - 1000);
  assert.equal((await store.removeSeat(seat)).status, "removed");
  assert.equal(await joined(), undefined);
  assert.equal((await store.assignSeat(seat)).status, "assigned");
  assert.equal(await joined(), NOW);
});

await test("a legacy row's owner page reads every grant, so it agrees with the seat writer", async () => {
  const owner = `legacy-owner-${RUN}`;
  await pool.query(`INSERT INTO egghead_User (id, email) VALUES (?, ?)`, [
    owner,
    `${owner}@example.test`,
  ]);
  const seeded = await seed({ seats: 2, assigned: [owner] });
  // A row written before lifecycle state existed: fields only, grants as history.
  await pool.query(
    `UPDATE egghead_Subscription SET fields = JSON_OBJECT('ownerId', ?, 'seats', 2) WHERE id = ?`,
    [owner, seeded.subscriptionId],
  );
  await pool.query(
    `INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId) VALUES (?, ?, ?, ?)`,
    [`legacy-membership-${RUN}`, seeded.organizationId, owner, owner],
  );
  const expires = "2027-01-01 00:00:00.000";
  const grant = (id: string, userId: string, deletedAt: string | null, status: string) => [
    `${id}-${RUN}`,
    "egghead_all_access_subscription",
    userId,
    seeded.organizationId,
    "stripe_subscription",
    seeded.subscriptionId,
    JSON.stringify({ status }),
    expires,
    deletedAt,
  ];
  // The owner holds a live grant; a member's grant was soft-deleted while billing
  // was suspended, which adoption still counts as assigned. Two seats: full.
  await pool.query(
    `INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, sourceType, sourceId, metadata, expiresAt, deletedAt) VALUES ?`,
    [
      [
        grant("legacy-owner-grant", owner, null, "active"),
        grant(
          "legacy-suspended-grant",
          `legacy-member-${RUN}`,
          "2026-10-01 00:00:00.000",
          "unpaid",
        ),
      ],
    ],
  );
  const page = await getOwnedTeamSubscription(owner);
  assert.equal(page?.id, seeded.subscriptionId);
  assert.equal(page?.availableSeats, 0);
  // Only live grants are listed as members.
  assert.deepEqual(
    page?.members.map((member) => member.userId),
    [owner],
  );
  const attempt = await store.assignSeat({
    subscriptionId: seeded.subscriptionId,
    ownerId: owner,
    userId: `legacy-newcomer-${RUN}`,
  });
  assert.equal(attempt.status, "full");
});

await test("a deleted customer's marker is written in order: every subscription, or none", async () => {
  const { recordDeletedCustomer, DELETED_CUSTOMER_MARKER_FIELD } =
    await import("../apps/web/src/subscriptions/deleted-customers");
  const first = await seed({ seats: 2, assigned: [`marker-owner-${RUN}`] });
  const customer = customerFor(first.stripeSubscriptionId);
  const all = [
    first,
    await seed({ seats: 2, assigned: [`marker-owner-${RUN}`] }),
    await seed({ seats: 2, assigned: [`marker-owner-${RUN}`] }),
  ].map(({ subscriptionId }) => subscriptionId);
  await pool.query(
    "UPDATE egghead_MerchantSubscription ms JOIN egghead_Subscription s ON s.merchantSubscriptionId = ms.id SET ms.merchantCustomerId = (SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?) WHERE s.id IN (?)",
    [customer, all],
  );
  const marked = async () =>
    (
      await rows(
        `SELECT id FROM egghead_Subscription WHERE id IN (?) AND JSON_EXTRACT(fields, '$.${DELETED_CUSTOMER_MARKER_FIELD}') IS NOT NULL`,
        [all],
      )
    ).length;
  const input = { stripeCustomerId: customer, metadata: { egghead_owner: "cb" } };
  const connection = await localDocker.createLocalMysqlConnection();
  try {
    // The server ends the transaction with the first update, as it does for a deadlock.
    const send = connection.query.bind(connection);
    let updates = 0;
    mock.method(connection, "query", async (query: { sql: string }, values?: unknown[]) => {
      if (/^update /i.test(query.sql) && ++updates === 1) {
        await send("ROLLBACK");
        throw new Error("synthetic lost update");
      }
      return send(query, values);
    });
    const lost = drizzle(connection, { mode: "default", schema: checkoutSchema });
    await assert.rejects(recordDeletedCustomer(input, lost));
    assert.equal(updates, 1);
  } finally {
    await connection.end();
  }
  assert.equal(await marked(), 0);
  assert.equal(await recordDeletedCustomer(input), 3);
  assert.equal(await marked(), 3);
});

await test("a deleted CB customer's cancellation routes by its recorded marker and revokes grants", async () => {
  const { recordDeletedCustomer, readDeletedCustomerRecord } =
    await import("../apps/web/src/subscriptions/deleted-customers");
  const { decideEventOwnership } = await import("../apps/web/src/subscriptions/ownership-seam");
  const seeded = await seed({
    seats: 2,
    assigned: [`deleted-owner-${RUN}`, `deleted-member-${RUN}`],
  });
  const customer = customerFor(seeded.stripeSubscriptionId);
  await reconcileAs(billing(seeded, { seats: 2, event: { id: "evt_d_seed", createdAt: 100 } }));
  assert.deepEqual(await readDeletedCustomerRecord(customer), { status: "pending" });
  assert.deepEqual(await readDeletedCustomerRecord(`cus_unknown_${RUN}`), {
    status: "no-local-rows",
  });
  const route = (eventCreated: number) =>
    decideEventOwnership(
      {
        eventId: "evt_d_cancel",
        eventCreated,
        stripeCustomerId: customer,
        receivedAt: eventCreated + 5,
      },
      async () => ({ deleted: true }) as const,
    );
  // Before customer.deleted is recorded, routing refuses to guess.
  await assert.rejects(route(300), /not recorded yet/);
  assert.equal(
    await recordDeletedCustomer({
      stripeCustomerId: customer,
      metadata: {
        egghead_owner: "cb",
        egghead_owner_timeline: "cb@0",
        email: "someone@example.test",
      },
    }),
    1,
  );
  // Only the marker keys are kept.
  assert.deepEqual(await readDeletedCustomerRecord(customer), {
    status: "recorded",
    metadata: { egghead_owner: "cb", egghead_owner_timeline: "cb@0" },
  });
  const routed = await route(300);
  assert.equal(routed.stamp.owner, "cb");
  // The final cancellation reconciles and revokes every grant; a later lifecycle
  // write keeps the recorded marker.
  assert.equal(
    (
      await store.reconcile(
        billing(seeded, {
          seats: 2,
          status: "canceled",
          event: { id: "evt_d_cancel", createdAt: 300, kind: "subscription_deleted" },
        }),
        { owner: routed.stamp.owner, stripeCustomerId: routed.stripeCustomerId },
      )
    ).status,
    "applied",
  );
  assert.deepEqual(await activeGrantUsers(seeded), []);
  assert.equal((await readDeletedCustomerRecord(customer)).status, "recorded");
});

await test("a Stripe-shaped subscription decodes and reconciles into MySQL grants", async () => {
  const seeded = await seed({ seats: 1, assigned: ["solo"], kind: "individual" });
  const stripeSubscription = {
    id: seeded.stripeSubscriptionId,
    object: "subscription",
    status: "past_due",
    metadata: { bulk: "false" },
    items: {
      object: "list",
      data: [{ id: "si_it", quantity: 1, current_period_end: PERIOD_END + 60 }],
    },
  };
  const snapshot = normalizeStripeBillingSnapshot(stripeSubscription, {
    id: "evt_stripe_shape",
    createdAt: 500,
    observedAt: NOW,
    kind: "subscription_update",
  });
  assert.equal((await reconcileAs(snapshot)).status, "applied");
  const [grant] = await rows(
    `SELECT id, CAST(expiresAt AS CHAR) AS expiresAt, JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.status')) AS status FROM egghead_Entitlement WHERE sourceId = ? AND deletedAt IS NULL`,
    [seeded.subscriptionId],
  );
  assert.equal(grant?.["id"], subscriptionGrantId(seeded.stripeSubscriptionId, "solo"));
  assert.equal(grant?.["status"], "past_due");
  // Drizzle writes UTC wall-clock text; compare that text so the result does not
  // depend on the server or session time zone.
  assert.equal(
    grant?.["expiresAt"],
    new Date((PERIOD_END + 60) * 1000).toISOString().replace("T", " ").replace("Z", ""),
  );
});

const planSchema = z.object({
  table: z.string().nullable(),
  type: z.string().nullable(),
  key: z.string().nullable(),
  rows: z.union([z.number(), z.string()]).nullable(),
});

await test("commands ask the seam with the row's Stripe identity before taking the row lock", async () => {
  const seeded = await seed({ seats: 3, assigned: ["owner", "member-a"] });
  const asked: unknown[] = [];
  const markerStore = createSubscriptionStore(
    database,
    () => NOW,
    async (query) => {
      asked.push(query);
      // The seam reads Stripe over the network; no row lock may be held meanwhile.
      // NOWAIT fails at once if the store already locked the row.
      const probe = await localDocker.createEggheadMysqlConnection();
      try {
        await probe.query("START TRANSACTION");
        await probe.query("SELECT id FROM egghead_Subscription WHERE id = ? FOR UPDATE NOWAIT", [
          seeded.subscriptionId,
        ]);
        await probe.query("ROLLBACK");
      } finally {
        await probe.end();
      }
      return true;
    },
  );
  const command = { subscriptionId: seeded.subscriptionId, ownerId: "owner", userId: "member-a" };
  assert.equal((await markerStore.removeSeat(command)).status, "removed");
  assert.deepEqual(asked, [
    {
      stripeSubscriptionId: seeded.stripeSubscriptionId,
      stripeCustomerId: customerFor(seeded.stripeSubscriptionId),
      now: NOW,
    },
  ]);
  const refusing = createSubscriptionStore(
    database,
    () => NOW,
    async () => false,
  );
  assert.equal((await refusing.assignSeat({ ...command, userId: "member-b" })).status, "not-found");
  assert.deepEqual(await activeGrantUsers(seeded), ["owner"]);
});

await test("read paths: NULL-expiry seats count, live billing wins, membership alone grants nothing", async () => {
  // A seat grant without an expiry, for a user who is neither the Stripe customer
  // nor an organization member.
  const seat = await seed({ seats: 3, assigned: ["seat-owner"] });
  await pool.query(
    `INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, sourceType, sourceId, expiresAt) VALUES (?, 'egghead_all_access_subscription', ?, ?, 'stripe_subscription', ?, NULL)`,
    [`grant-${RUN}`, `seat-holder-${RUN}`, seat.organizationId, seat.subscriptionId],
  );
  assert.equal(
    (await getCurrentSubscriptionForUser(`seat-holder-${RUN}`))?.id,
    seat.subscriptionId,
  );

  // An older active subscription and a newer canceled one for the same customer user.
  const billingOwner = `billing-owner-${RUN}`;
  const live = await seed({ seats: 1, assigned: [billingOwner], kind: "individual" });
  const lapsed = await seed({
    seats: 1,
    assigned: [billingOwner],
    kind: "individual",
    status: "canceled",
  });
  await pool.query(`UPDATE egghead_Subscription SET createdAt = ? WHERE id = ?`, [
    "2026-01-01 00:00:00.000",
    live.subscriptionId,
  ]);
  await pool.query(`UPDATE egghead_Subscription SET createdAt = ? WHERE id = ?`, [
    "2026-06-01 00:00:00.000",
    lapsed.subscriptionId,
  ]);
  assert.equal((await getBillingSubscriptionForUser(billingOwner))?.id, live.subscriptionId);

  // Organization membership alone is not a subscription: a member of an org whose
  // individual subscription they hold no grant on reads as having none.
  const orgOnly = await seed({ seats: 1, assigned: [`org-payer-${RUN}`], kind: "individual" });
  await pool.query(`INSERT INTO egghead_User (id, email) VALUES (?, ?)`, [
    `org-member-${RUN}`,
    `org-member-${RUN}@example.test`,
  ]);
  await pool.query(
    `INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId) VALUES (?, ?, ?, ?)`,
    [`membership-${RUN}`, orgOnly.organizationId, `org-payer-${RUN}`, `org-member-${RUN}`],
  );
  assert.equal(await getCurrentSubscriptionForUser(`org-member-${RUN}`), null);
});

await test("a teammate in the buyer's personal org benefits from the team only, and not while it is suspended", async () => {
  const organizationId = `personal-leak-${RUN}`;
  const payer = `leak-payer-${RUN}`;
  const teammate = `leak-teammate-${RUN}`;
  await pool.query(`INSERT INTO egghead_User (id, email) VALUES (?, ?), (?, ?)`, [
    payer,
    `${payer}@example.test`,
    teammate,
    `${teammate}@example.test`,
  ]);
  const individual = await seed({
    seats: 1,
    assigned: [payer],
    kind: "individual",
    organizationId,
  });
  const team = await seed({ seats: 2, assigned: [payer, teammate], organizationId });
  await reconcileAs(billing(individual, { seats: 1, event: { id: "evt_leak_i", createdAt: 100 } }));
  await reconcileAs(billing(team, { seats: 2, event: { id: "evt_leak_t", createdAt: 100 } }));
  assert.equal((await getCurrentSubscriptionForUser(teammate))?.id, team.subscriptionId);
  // An unplanned cut to one seat keeps the team's access; the teammate stays on the team.
  await reconcileAs(billing(team, { seats: 1, event: { id: "evt_leak_cut", createdAt: 200 } }));
  assert.deepEqual(await activeGrantUsers(team), [payer, teammate]);
  assert.equal((await getCurrentSubscriptionForUser(teammate))?.id, team.subscriptionId);
  // While the team is suspended the teammate has no grant and must not fall back
  // to the payer's individual subscription.
  await reconcileAs(billing(team, { seats: 2, event: { id: "evt_leak_back", createdAt: 300 } }));
  assert.equal((await getCurrentSubscriptionForUser(teammate))?.id, team.subscriptionId);
  await reconcileAs(
    billing(team, { seats: 2, status: "unpaid", event: { id: "evt_leak_unpaid", createdAt: 400 } }),
  );
  assert.equal(await getCurrentSubscriptionForUser(teammate), null);
  // The payer still has a current subscription through their Stripe customer.
  assert.notEqual(await getCurrentSubscriptionForUser(payer), null);
});

await test("a customer re-keyed while the store waits for the row lock is never written", async () => {
  const seeded = await seed({ seats: 3, assigned: ["owner", "member-a"] });
  const customerRow = `customer-${seeded.subscriptionId.replace("subscription-", "")}`;
  const rekeyDuringLockWait = async (work: () => Promise<unknown>) => {
    const holder = await localDocker.createEggheadMysqlConnection();
    try {
      await holder.query("START TRANSACTION");
      await holder.query("SELECT id FROM egghead_Subscription WHERE id = ? FOR UPDATE", [
        seeded.subscriptionId,
      ]);
      const pending = work();
      // Keep the rejection observed while the holder commits.
      pending.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await holder.query("UPDATE egghead_MerchantCustomer SET identifier = ? WHERE id = ?", [
        `cus_rekeyed_${RUN}_${sequence}`,
        customerRow,
      ]);
      await holder.query("COMMIT");
      return pending;
    } finally {
      await holder.end();
    }
  };
  // The event was routed for the old customer; under the lock the row names another.
  const { SubscriptionDataError } = await import("../apps/web/src/subscriptions/alerts");
  await assert.rejects(
    rekeyDuringLockWait(() =>
      reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_concurrent", createdAt: 100 } })),
    ),
    (error: unknown) =>
      error instanceof SubscriptionDataError && error.code === "customer-mismatch",
  );
  await pool.query("UPDATE egghead_MerchantCustomer SET identifier = ? WHERE id = ?", [
    customerFor(seeded.stripeSubscriptionId),
    customerRow,
  ]);
  // A command whose ownership was asked for the old customer reads as not-found.
  const result = await rekeyDuringLockWait(() =>
    store.removeSeat({
      subscriptionId: seeded.subscriptionId,
      ownerId: "owner",
      userId: "member-a",
    }),
  );
  assert.deepEqual(result, { status: "not-found" });
  // Seeding writes no grants; neither refused write added any.
  assert.deepEqual(await activeGrantUsers(seeded), []);
  const state = await storedState(seeded);
  assert.equal(state.revision, null);
  assert.deepEqual(
    state.assignments.map((assignment) => assignment.userId),
    ["owner", "member-a"],
  );
});

await test("two team subscriptions in one organization share one membership per user", async () => {
  const organizationId = `shared-org-${RUN}`;
  const first = await seed({ seats: 3, assigned: ["owner", "both", "only-first"], organizationId });
  const second = await seed({ seats: 3, assigned: ["owner", "both"], organizationId });
  // The owner already has a membership (as ensurePersonalOrganization writes): reused.
  await pool.query(
    `INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId) VALUES (?, ?, 'owner', 'owner')`,
    [`existing-owner-${RUN}`, organizationId],
  );
  const initial = (seeded: Seeded) =>
    reconcileAs(
      billing(seeded, { seats: 3, event: { id: `evt_${seeded.subscriptionId}`, createdAt: 100 } }),
    );
  assert.equal((await initial(first)).status, "applied");
  assert.equal((await initial(second)).status, "applied");
  assert.deepEqual(await membershipUsers(first), ["both", "only-first", "owner"]);
  // Both subscriptions' grants point at the same rows; the owner's is the existing one.
  const pointers = await rows(
    `SELECT userId, organizationMembershipId AS membershipId FROM egghead_Entitlement WHERE organizationId = ? AND deletedAt IS NULL ORDER BY userId, sourceId`,
    [organizationId],
  );
  const pointerOf = (userId: string) =>
    new Set(pointers.filter((row) => row["userId"] === userId).map((row) => row["membershipId"]));
  assert.deepEqual(pointerOf("owner"), new Set([`existing-owner-${RUN}`]));
  assert.equal(pointerOf("both").size, 1);
  const remove = (seeded: Seeded, userId: string) =>
    store.removeSeat({ subscriptionId: seeded.subscriptionId, ownerId: "owner", userId });
  // "both" leaves the first team: the second team's live grant still uses the row.
  assert.equal((await remove(first, "both")).status, "removed");
  assert.deepEqual(await membershipUsers(first), ["both", "only-first", "owner"]);
  assert.deepEqual(await activeGrantUsers(second), ["both", "owner"]);
  // "only-first" leaves: no other grant uses that row, so it goes.
  assert.equal((await remove(first, "only-first")).status, "removed");
  assert.deepEqual(await membershipUsers(first), ["both", "owner"]);
  // A renewal of the first team deletes nothing the second uses.
  assert.equal(
    (
      await reconcileAs(
        billing(first, { seats: 3, event: { id: "evt_shared_renewal", createdAt: 200 } }),
      )
    ).status,
    "applied",
  );
  assert.deepEqual(await membershipUsers(second), ["both", "owner"]);
  // "both" leaves the second team too: now unused, the row goes. The owner's never does.
  assert.equal((await remove(second, "both")).status, "removed");
  assert.deepEqual(await membershipUsers(second), ["owner"]);
});

await test("an individual and a team subscription in one personal organization stay independent", async () => {
  const organizationId = `personal-org-${RUN}`;
  const individual = await seed({
    seats: 1,
    assigned: ["payer"],
    kind: "individual",
    organizationId,
  });
  const team = await seed({ seats: 3, assigned: ["payer", "teammate"], organizationId });
  const initial = (seeded: Seeded, seats: number) =>
    reconcileAs(
      billing(seeded, { seats, event: { id: `evt_${seeded.subscriptionId}`, createdAt: 100 } }),
    );
  assert.equal((await initial(individual, 1)).status, "applied");
  assert.equal((await initial(team, 3)).status, "applied");
  assert.equal(
    (
      await store.removeSeat({
        subscriptionId: team.subscriptionId,
        ownerId: "payer",
        userId: "teammate",
      })
    ).status,
    "removed",
  );
  // The individual renewal and the team removal leave each other's rows alone.
  assert.equal(
    (
      await reconcileAs(
        billing(individual, { seats: 1, event: { id: "evt_personal_renewal", createdAt: 200 } }),
      )
    ).status,
    "applied",
  );
  assert.deepEqual(await activeGrantUsers(individual), ["payer"]);
  assert.deepEqual(await activeGrantUsers(team), ["payer"]);
  assert.equal((await membershipUsers(team)).includes("teammate"), false);
  assert.ok((await membershipUsers(team)).includes("payer"));
});

await test("a one-seat team stays a team and a removed member keeps no current subscription", async () => {
  const member = `team-member-${RUN}`;
  const bystander = `bystander-${RUN}`;
  const seeded = await seed({ seats: 2, assigned: [`team-owner-${RUN}`, member] });
  const owner = `team-owner-${RUN}`;
  await pool.query(`INSERT INTO egghead_User (id, email) VALUES (?, ?), (?, ?)`, [
    member,
    `${member}@example.test`,
    bystander,
    `${bystander}@example.test`,
  ]);
  await reconcileAs(billing(seeded, { seats: 2, event: { id: "evt_seed", createdAt: 100 } }));
  assert.deepEqual(await membershipUsers(seeded), [member, owner].toSorted());
  assert.equal((await getCurrentSubscriptionForUser(member))?.id, seeded.subscriptionId);

  await reconcileAs(billing(seeded, { seats: 1, event: { id: "evt_one", createdAt: 200 } }));
  assert.deepEqual(await membershipUsers(seeded), [member, owner].toSorted());
  const stale = await store.prepareReduction({
    subscriptionId: seeded.subscriptionId,
    ownerId: owner,
    seats: 1,
    version: "stale",
    retainedUserIds: [owner],
  });
  assert.equal(stale.status, "invalid-selection");
  assert.deepEqual(await membershipUsers(seeded), [member, owner].toSorted());
  assert.equal(
    (
      await store.prepareReduction({
        subscriptionId: seeded.subscriptionId,
        ownerId: owner,
        seats: 1,
        retainedUserIds: [owner],
      })
    ).status,
    "prepared",
  );

  assert.deepEqual(await membershipUsers(seeded), [owner]);
  assert.equal(await getCurrentSubscriptionForUser(member), null);

  // Any other org member of a one-seat team is not treated as its owner.
  await pool.query(
    `INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId) VALUES (?, ?, ?, ?)`,
    [`bystander-membership-${RUN}`, seeded.organizationId, owner, bystander],
  );
  assert.equal(await getCurrentSubscriptionForUser(bystander), null);
  assert.equal((await storedState(seeded)).kind, "team");
});

await test("a plain team, never handed over, runs owns, seat commands and reconcile unchanged (S5 r3 readIdentity)", async () => {
  const seeded = await seed({ seats: 3, assigned: ["owner"] });
  const [fields] = await rows(
    "SELECT JSON_EXTRACT(fields, '$.handover') AS handover FROM egghead_Subscription WHERE id = ?",
    [seeded.subscriptionId],
  );
  assert.equal(fields?.["handover"] ?? null, null);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    assert.equal(await store.owns({ subscriptionId: seeded.subscriptionId }), true);
    const seat = {
      subscriptionId: seeded.subscriptionId,
      ownerId: "owner",
      userId: `plain-${RUN}`,
    };
    assert.equal((await store.assignSeat(seat)).status, "assigned");
    assert.deepEqual(await activeGrantUsers(seeded), ["owner", seat.userId].toSorted());
    assert.equal((await store.removeSeat(seat)).status, "removed");
    assert.equal(
      (
        await reconcileAs(
          billing(seeded, { seats: 3, event: { id: `evt_plain_${RUN}`, createdAt: 100 } }),
        )
      ).status,
      "applied",
    );
    assert.deepEqual(await activeGrantUsers(seeded), ["owner"]);
  } finally {
    console.error = original;
  }
  assert.deepEqual(
    logged.filter((line) => line.includes("handover")),
    [],
  );
});

await test("query plans for the statements a reconciliation sends", async () => {
  const seeded = await seed({ seats: 3, assigned: ["owner", "member-a", "member-b"] });
  const [settings] = await rows(
    `SELECT @@GLOBAL.general_log AS enabled, @@GLOBAL.log_output AS output`,
  );
  const [started] = await rows(`SELECT NOW(6) AS at`);
  await pool.query(`SET GLOBAL log_output = 'TABLE'`);
  await pool.query(`SET GLOBAL general_log = 1`);
  try {
    assert.equal(
      (await reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_plan", createdAt: 100 } })))
        .status,
      "applied",
    );
  } finally {
    await pool.query(`SET GLOBAL general_log = ?`, [settings?.["enabled"] ?? 0]);
    await pool.query(`SET GLOBAL log_output = ?`, [settings?.["output"] ?? "FILE"]);
  }
  const logged = await rows(
    `SELECT CONVERT(argument USING utf8mb4) AS statement FROM mysql.general_log WHERE command_type = 'Query' AND event_time >= ? AND (CONVERT(argument USING utf8mb4) LIKE ? OR CONVERT(argument USING utf8mb4) LIKE '%subscription-member:%') ORDER BY event_time`,
    [started?.["at"], `%${seeded.subscriptionId.replace("subscription-", "")}%`],
  );
  const statements = logged
    .map((row) => z.string().parse(row["statement"]))
    .filter((sql) => sql.includes("egghead_") && /^(select|update|insert)/i.test(sql));
  const plans: Array<{
    statement: string;
    summary: string;
    plan: Array<z.infer<typeof planSchema>>;
  }> = [];
  const explainedPlans = await Promise.all(
    statements.map((statement) => rows(`EXPLAIN ${statement}`)),
  );
  statements.forEach((statement, index) => {
    plans.push({
      statement,
      summary: statement.replace(/\s+/g, " ").slice(0, 110),
      plan: (explainedPlans[index] ?? []).map((row) =>
        planSchema.parse({
          table: row["table"] ?? null,
          type: row["type"] ?? null,
          key: row["key"] ?? null,
          rows: row["rows"] ?? null,
        }),
      ),
    });
  });
  for (const { summary, plan } of plans) {
    console.log(`# ${summary}`);
    for (const step of plan)
      console.log(`#   ${step.table} type=${step.type} key=${step.key} rows=${step.rows}`);
  }
  const find = (pattern: RegExp) => {
    const match = plans.find((entry) => pattern.test(entry.statement));
    assert.ok(match, `expected a statement matching ${pattern}`);
    return match.plan;
  };
  // The serialized path: every statement after the lookup is index-anchored.
  assert.deepEqual(
    find(/from `egghead_Subscription` where [\s\S]* for update$/).map((step) => step.key),
    ["PRIMARY"],
  );
  assert.ok(
    find(/^update `egghead_Entitlement`/).every((step) => step.key === "source_idx"),
    "grant revocation uses source_idx",
  );
  assert.ok(
    find(/from `egghead_OrganizationMembership`/).every(
      (step) => step.key === "organizationId_idx",
    ),
    "the locked membership read uses organizationId_idx",
  );
  assert.ok(
    find(/^update `egghead_Subscription`/).every((step) => step.key === "PRIMARY"),
    "state update uses the primary key",
  );
  // Recorded, not asserted: the pre-lock lookup by Stripe subscription ID has no
  // supporting index in the published schema (see tests/behaviors/subscriptions.md).
  const lookup = find(/inner join `egghead_Subscription`/);
  console.log(
    `# pre-lock lookup access types: ${lookup.map((step) => `${step.table}:${step.type}`).join(", ")}`,
  );
});

await test("concurrent writers in one organization all apply: lock conflicts retry", async () => {
  // InnoDB next-key locks on the grant source index deadlock concurrent writers of
  // different subscriptions (MySQL 1213). The store reruns the whole transaction,
  // so neither Inngest nor the owner sees the conflict.
  const organizationId = `deadlock-org-${RUN}`;
  const teams = await Promise.all(
    Array.from({ length: 4 }, (_, index) =>
      seed({ seats: 5, assigned: [`dl-owner-${index}`, `dl-member-${index}`], organizationId }),
    ),
  );
  const reconciled = await Promise.all(
    teams.map((seeded) =>
      reconcileAs(
        billing(seeded, {
          seats: 5,
          event: { id: `evt_dl_${seeded.subscriptionId}`, createdAt: 100 },
        }),
      ),
    ),
  );
  assert.deepEqual(
    reconciled.map((result) => result.status),
    ["applied", "applied", "applied", "applied"],
  );
  // Seat commands race each other and a renewal on every team.
  const commands = await Promise.all(
    teams.flatMap((seeded, index) => [
      store.assignSeat({
        subscriptionId: seeded.subscriptionId,
        ownerId: `dl-owner-${index}`,
        userId: `dl-new-${index}`,
      }),
      store.removeSeat({
        subscriptionId: seeded.subscriptionId,
        ownerId: `dl-owner-${index}`,
        userId: `dl-member-${index}`,
      }),
      reconcileAs(
        billing(seeded, {
          seats: 5,
          event: { id: `evt_dl_renew_${seeded.subscriptionId}`, createdAt: 200 },
        }),
      ),
    ]),
  );
  assert.deepEqual(
    commands.map((result) => result.status),
    teams.flatMap(() => ["assigned", "removed", "applied"]),
  );
  const grants = await Promise.all(teams.map((seeded) => activeGrantUsers(seeded)));
  assert.deepEqual(
    grants,
    teams.map((_, index) => [`dl-new-${index}`, `dl-owner-${index}`]),
  );
});

type ExplainedPlans = Array<{ summary: string; plan: Array<z.infer<typeof planSchema>> }>;

function printPlans(label: string, plans: ExplainedPlans) {
  for (const { summary, plan } of plans) {
    console.log(`# read-plan ${label}: ${summary}`);
    for (const step of plan)
      console.log(`#   ${step.table} type=${step.type} key=${step.key} rows=${step.rows}`);
  }
}

/** Full scans of Subscription or MerchantSubscription in a set of plans. */
function subscriptionScans(plans: ExplainedPlans) {
  return plans.flatMap(({ plan }) =>
    plan.filter(
      (step) =>
        (step.table === "egghead_Subscription" || step.table === "egghead_MerchantSubscription") &&
        step.type === "ALL",
    ),
  ).length;
}

await test("query plans for the four read paths: the shipped join indexes remove every scan", async () => {
  const owner = `plan-owner-${RUN}`;
  const member = `plan-member-${RUN}`;
  await pool.query(`INSERT INTO egghead_User (id, email) VALUES (?, ?), (?, ?)`, [
    owner,
    `${owner}@example.test`,
    member,
    `${member}@example.test`,
  ]);
  const seeded = await seed({ seats: 3, assigned: [owner, member] });
  await reconcileAs(billing(seeded, { seats: 3, event: { id: "evt_read_plan", createdAt: 100 } }));
  const [settings] = await rows(
    `SELECT @@GLOBAL.general_log AS enabled, @@GLOBAL.log_output AS output`,
  );
  const [started] = await rows(`SELECT NOW(6) AS at`);
  await pool.query(`SET GLOBAL log_output = 'TABLE'`);
  await pool.query(`SET GLOBAL general_log = 1`);
  try {
    // The page reads, as /pricing, /profile, /team and an invite page run them.
    assert.equal((await getCurrentSubscriptionForUser(member))?.id, seeded.subscriptionId);
    assert.equal((await getBillingSubscriptionForUser(owner))?.id, seeded.subscriptionId);
    assert.equal((await getOwnedTeamSubscription(owner))?.id, seeded.subscriptionId);
    assert.equal((await getTeamInviteDetails(seeded.subscriptionId))?.inviteState, "open");
  } finally {
    await pool.query(`SET GLOBAL general_log = ?`, [settings?.["enabled"] ?? 0]);
    await pool.query(`SET GLOBAL log_output = ?`, [settings?.["output"] ?? "FILE"]);
  }
  const logged = await rows(
    `SELECT CONVERT(argument USING utf8mb4) AS statement FROM mysql.general_log WHERE command_type = 'Query' AND event_time >= ? ORDER BY event_time`,
    [started?.["at"]],
  );
  const statements = logged
    .map((row) => z.string().parse(row["statement"]))
    .filter((sql) => /^select/i.test(sql) && sql.includes("egghead_Subscription"));
  assert.ok(statements.length >= 4, "captured the read paths' subscription queries");
  const explain = async () =>
    Promise.all(
      statements.map(async (statement) => ({
        summary: statement.replace(/\s+/g, " ").slice(0, 90),
        plan: (await rows(`EXPLAIN ${statement}`)).map((row) =>
          planSchema.parse({
            table: row["table"] ?? null,
            type: row["type"] ?? null,
            key: row["key"] ?? null,
            rows: row["rows"] ?? null,
          }),
        ),
      })),
    );
  // `drizzle-kit push` created the lifecycle indexes (`db/lifecycle-indexes.ts`).
  const shipped = await rows(
    `SELECT TABLE_NAME AS tableName, INDEX_NAME AS indexName, COLUMN_NAME AS columnName FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME IN ('merchantSubscriptionId_idx', 'merchantCustomerId_idx', 'identifier_idx') AND TABLE_NAME IN ('egghead_Subscription', 'egghead_MerchantSubscription', 'egghead_MerchantSession') ORDER BY TABLE_NAME, INDEX_NAME`,
  );
  assert.deepEqual(
    shipped.map((row) => `${String(row["tableName"])}.${String(row["columnName"])}`),
    [
      "egghead_MerchantSession.identifier",
      "egghead_MerchantSubscription.identifier",
      "egghead_MerchantSubscription.merchantCustomerId",
      "egghead_Subscription.merchantSubscriptionId",
    ],
  );
  await pool.query(`ANALYZE TABLE egghead_Subscription, egghead_MerchantSubscription`);
  const after = await explain();
  printPlans("with the lifecycle indexes", after);
  assert.equal(subscriptionScans(after), 0, "no read path scans either table");
  // Without the two read-path indexes (the published schema), the customer branch scans.
  await pool.query(`DROP INDEX merchantSubscriptionId_idx ON egghead_Subscription`);
  await pool.query(`DROP INDEX merchantCustomerId_idx ON egghead_MerchantSubscription`);
  try {
    const before = await explain();
    printPlans("published schema", before);
    console.log(
      `# read-plan Subscription/MerchantSubscription full scans: ${subscriptionScans(before)} without, ${subscriptionScans(after)} with the lifecycle indexes`,
    );
    assert.ok(subscriptionScans(before) > 0, "the published schema scans on the customer branch");
  } finally {
    await pool.query(
      `CREATE INDEX merchantSubscriptionId_idx ON egghead_Subscription (merchantSubscriptionId)`,
    );
    await pool.query(
      `CREATE INDEX merchantCustomerId_idx ON egghead_MerchantSubscription (merchantCustomerId)`,
    );
  }
});

await test("native checkout event matrix keeps buyer seat and imported grant separate on real MySQL", async () => {
  const { initialCheckoutState } = await import("../apps/web/src/subscriptions/checkout-state");
  await Promise.all(
    [
      "checkout.session.completed",
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "invoice.paid",
      "invoice.payment_succeeded",
    ].map(async (type) => {
      const userId = `buyer-${RUN}-${type}`;
      const seeded = await seed({ seats: 5, assigned: [userId] });
      const observation = billing(seeded, {
        seats: 5,
        status: type === "customer.subscription.deleted" ? "canceled" : "active",
        event: {
          id: `evt-${RUN}-${type}`,
          createdAt: 100,
          observedAt: NOW,
          kind:
            type === "checkout.session.completed"
              ? "checkout"
              : type === "customer.subscription.deleted"
                ? "subscription_deleted"
                : "subscription_update",
        },
      });
      const initial = initialCheckoutState(userId, observation, NOW - 1000);
      await pool.query("UPDATE egghead_Subscription SET fields = ? WHERE id = ?", [
        JSON.stringify({ membershipState: initial }),
        seeded.subscriptionId,
      ]);
      const importedId = `imported-${seeded.subscriptionId}`;
      await pool.query(
        "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, expiresAt) VALUES (?, 'egghead_all_access_subscription', ?, 'rails_account_subscription', '7', FROM_UNIXTIME(?))",
        [importedId, userId, PERIOD_END - 100],
      );
      assert.equal((await reconcileAs(observation)).status, "applied");
      assert.deepEqual(
        await activeGrantUsers(seeded),
        type === "customer.subscription.deleted" ? [] : [userId],
      );
      const state = await storedState(seeded);
      assert.equal(state.assignments.length, 1);
      assert.equal(
        lifecycle.subscriptionAvailableSeats(state, NOW),
        type === "customer.subscription.deleted" ? 0 : 4,
      );
      assert.equal((await reconcileAs(observation)).status, "unchanged");
      assert.equal(
        (
          await reconcileAs({
            ...observation,
            event: { ...observation.event, id: `older-${RUN}-${type}`, observedAt: NOW - 1 },
          })
        ).status,
        "unchanged",
      );
      const [imported] = await rows(
        "SELECT UNIX_TIMESTAMP(expiresAt) AS expiry, deletedAt FROM egghead_Entitlement WHERE id = ?",
        [importedId],
      );
      assert.equal(Number(imported?.["expiry"]), PERIOD_END - 100);
      assert.equal(imported?.["deletedAt"], null);
    }),
  );
});

const { persistCheckoutSubscription } = await import("../apps/web/src/subscriptions/checkout-row");
const merchantIdFor = (seeded: Seeded) =>
  seeded.stripeSubscriptionId.replace(/^sub_/, "merchant-subscription-");
const persist = (seeded: Seeded, snapshot: SubscriptionSnapshot, buyerId: string) =>
  persistCheckoutSubscription(
    {
      merchantSubscriptionId: merchantIdFor(seeded),
      organizationId: seeded.organizationId,
      productId: "it-product",
      buyerId,
      snapshot,
    },
    database,
  );

await test("real checkout INSERT: all statuses, 71-character id, retry, concurrent commit and legacy merchant collision", async () => {
  const [column] = await rows(
    "SELECT CHARACTER_MAXIMUM_LENGTH AS width FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'egghead_Subscription' AND COLUMN_NAME = 'id'",
  );
  assert.equal(Number(column?.["width"]), 191);
  await Promise.all(
    lifecycle.subscriptionSnapshotSchema.shape.status.options.map(async (status) => {
      const buyerId = `buyer-${RUN}-${status}`;
      const seeded = await seed({ seats: 5, assigned: [], insertSubscription: false });
      const observation = billing(seeded, {
        status,
        seats: 5,
        event: { id: `evt-${RUN}-${status}`, createdAt: 100, kind: "checkout" },
      });
      const [first, concurrent] = await Promise.all([
        persist(seeded, observation, buyerId),
        persist(seeded, observation, buyerId),
      ]);
      seeded.subscriptionId = first.id;
      assert.equal(first.id.length, 71);
      assert.equal(concurrent.id, first.id);
      assert.equal(first.status, status);
      const initial = await storedState(seeded);
      assert.deepEqual(
        initial.assignments.map((assignment) => assignment.userId),
        [buyerId],
      );
      // A committed INSERT whose memoized reply was lost must load the original
      // row, not reset its roster or replace its state with a later retry's input.
      const retried = await persist(seeded, { ...observation, seats: 9 }, "different-retry-buyer");
      assert.equal(retried.id, first.id);
      assert.deepEqual(await storedState(seeded), initial);
      const [count] = await rows(
        "SELECT COUNT(*) AS total FROM egghead_Subscription WHERE merchantSubscriptionId = ?",
        [merchantIdFor(seeded)],
      );
      assert.equal(Number(count?.["total"]), 1);
    }),
  );
  const legacy = await seed({ seats: 5, assigned: [`legacy-${RUN}`] });
  const before = await storedState(legacy);
  const found = await persist(
    legacy,
    billing(legacy, { seats: 5, event: { id: `evt-legacy-${RUN}`, createdAt: 100 } }),
    "new-buyer",
  );
  assert.equal(
    found.id,
    legacy.subscriptionId,
    "merchant collision returns the persisted legacy id, never a fabricated deterministic id",
  );
  assert.deepEqual(
    await storedState(legacy),
    before,
    "in-flight old rows are never silently reseated",
  );
});

await test("ambiguous existing subscriptions cannot be adopted as a new buyer's checkout", async () => {
  const buyer = `original-owner-${RUN}`;
  const seeded = await seed({ seats: 1, assigned: [buyer] });
  const before = await storedState(seeded);
  await pool.query(
    `INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields)
     SELECT ?, organizationId, productId, merchantSubscriptionId, status, fields
     FROM egghead_Subscription WHERE id = ?`,
    [`duplicate-${seeded.subscriptionId}`, seeded.subscriptionId],
  );
  const snapshot = billing(seeded, {
    event: { id: `evt-ambiguous-${RUN}`, kind: "checkout", createdAt: 100 },
  });
  await assert.rejects(persist(seeded, snapshot, buyer), {
    code: "subscription-identity-collision",
  });
  assert.deepEqual(await storedState(seeded), before);
});

await test("real checkout INSERT: one-seat individual owns exactly one native grant", async () => {
  const buyerId = `individual-${RUN}`;
  const seeded = await seed({ seats: 1, assigned: [], insertSubscription: false });
  const snapshot = billing(seeded, {
    event: { id: `evt-individual-${RUN}`, createdAt: 100, kind: "checkout" },
  });
  seeded.subscriptionId = (await persist(seeded, snapshot, buyerId)).id;
  assert.equal((await reconcileAs(snapshot)).status, "applied");
  assert.deepEqual(await activeGrantUsers(seeded), [buyerId]);
  const state = await storedState(seeded);
  assert.equal(state.kind, "individual");
  assert.equal(state.assignments.length, 1);
  assert.deepEqual(await membershipUsers(seeded), [buyerId]);
  assert.equal(lifecycle.subscriptionAvailableSeats(state, NOW), 0);
});

const run: StepRun = async (_name, work) => JSON.parse(JSON.stringify(await work()));

await test("each required event enters its real handler and real MySQL native projection", async () => {
  const { handleCheckoutSessionCompleted } =
    await import("../apps/web/src/inngest/stripe-subscription");
  const { handleSubscriptionBillingEvent } =
    await import("../apps/web/src/inngest/subscription-billing");
  const { BILLING_SIGNAL_EVENT, SUBSCRIPTION_DELETED_EVENT } =
    await import("../apps/web/src/subscriptions/webhook-contract");
  await Promise.all(
    [
      "checkout.session.completed",
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "invoice.paid",
      "invoice.payment_succeeded",
      "invoice.payment_failed",
    ].map(async (type) => {
      const buyerId = `handler-${RUN}-${type}`;
      const seeded = await seed({ seats: 5, assigned: [], insertSubscription: false });
      const snapshot = billing(seeded, {
        seats: 5,
        status: type.endsWith(".deleted")
          ? "canceled"
          : type === "invoice.payment_failed"
            ? "past_due"
            : "active",
        event: {
          id: `evt-handler-${RUN}-${type}`,
          createdAt: 100,
          kind:
            type === "checkout.session.completed"
              ? "checkout"
              : type.endsWith(".deleted")
                ? "subscription_deleted"
                : "subscription_update",
        },
      });
      // Non-checkout signals race an already committed checkout row.
      if (type !== "checkout.session.completed")
        seeded.subscriptionId = (await persist(seeded, snapshot, buyerId)).id;
      const routed = {
        stamp: {
          eventId: snapshot.event.id,
          owner: "cb",
          basis: "customer_timeline",
          markerGeneration: 1,
          decidedAt: 1,
        },
        eventCreated: 100,
        stripeCustomerId: customerFor(seeded.stripeSubscriptionId),
      } as const;
      const importedId = `handler-imported-${RUN}-${type}`;
      await pool.query(
        "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, expiresAt) VALUES (?, 'egghead_all_access_subscription', ?, 'rails_account_subscription', '7', FROM_UNIXTIME(?))",
        [importedId, buyerId, PERIOD_END - 100],
      );
      if (type === "checkout.session.completed") {
        let announced = 0;
        const outcome = await handleCheckoutSessionCompleted(
          {
            ...completedCheckout,
            id: snapshot.event.id,
            data: {
              object: {
                ...completedCheckout.data.object,
                customer: customerFor(seeded.stripeSubscriptionId),
                subscription: seeded.stripeSubscriptionId,
              },
            },
          },
          run,
          {
            writesAllowed: () => true,
            routeEvent: async () => routed,
            loadSnapshot: async () => snapshot,
            createRows: async (_session, observation) => {
              seeded.subscriptionId = (await persist(seeded, observation, buyerId)).id;
              return { subscriptionId: seeded.subscriptionId, userId: buyerId };
            },
            announce: async () => {
              announced++;
              return "announced";
            },
            reconcile: reconcileAs,
          },
        );
        assert.equal(outcome?.status, "active");
        assert.equal(announced, 1);
      } else {
        const signal =
          type !== "customer.subscription.updated" && type !== "customer.subscription.deleted";
        const outcome = await handleSubscriptionBillingEvent(
          {
            name: signal
              ? BILLING_SIGNAL_EVENT
              : type.endsWith(".deleted")
                ? SUBSCRIPTION_DELETED_EVENT
                : "stripe/customer-subscription-updated",
            data: {
              stripeEvent: {
                id: snapshot.event.id,
                created: 100,
                data: {
                  object: {
                    id: seeded.stripeSubscriptionId,
                    customer: customerFor(seeded.stripeSubscriptionId),
                  },
                },
              },
              routing: routed,
              ...(signal ? { signal: { type } } : {}),
            },
          },
          run,
          {
            writesAllowed: () => true,
            routeEvent: async () => routed,
            loadSnapshot: async () => snapshot,
            reconcile: reconcileAs,
            ownsCustomerNow: async () => false,
            cancelDisputedSubscription: async () => {
              throw new Error("No dispute cancel expected");
            },
            planDisputeCancel: async () => {
              throw new Error("No dispute cancel expected");
            },
          },
        );
        assert.equal(outcome.status, "applied", type);
      }
      assert.deepEqual(
        await activeGrantUsers(seeded),
        type.endsWith(".deleted") ? [] : [buyerId],
        type,
      );
      const [imported] = await rows(
        "SELECT UNIX_TIMESTAMP(expiresAt) AS expiry, deletedAt FROM egghead_Entitlement WHERE id = ?",
        [importedId],
      );
      assert.equal(Number(imported?.["expiry"]), PERIOD_END - 100);
      assert.equal(imported?.["deletedAt"], null);
      assert.equal((await reconcileAs(snapshot)).status, "unchanged");
    }),
  );
});

await test("funds_withdrawn: the dispute cancel's terminal reconcile closes access in real MySQL", async () => {
  const { handleSubscriptionBillingEvent } =
    await import("../apps/web/src/inngest/subscription-billing");
  const { BILLING_SIGNAL_EVENT } = await import("../apps/web/src/subscriptions/webhook-contract");
  const buyerId = `dispute-${RUN}`;
  const seeded = await seed({ seats: 1, assigned: [], insertSubscription: false });
  const granted = billing(seeded, {
    event: { id: `evt-dispute-grant-${RUN}`, createdAt: 100, kind: "checkout" },
  });
  seeded.subscriptionId = (await persist(seeded, granted, buyerId)).id;
  assert.equal((await reconcileAs(granted)).status, "applied");
  assert.deepEqual(await activeGrantUsers(seeded), [buyerId], "an existing grant");

  // A fake Stripe: the cancel flips the status the snapshot load then reads.
  let stripeStatus: SubscriptionSnapshot["status"] = "active";
  const cancels: string[] = [];
  const eventId = `evt-dispute-${RUN}`;
  const outcome = await handleSubscriptionBillingEvent(
    {
      name: BILLING_SIGNAL_EVENT,
      data: {
        stripeEvent: {
          id: eventId,
          created: 200,
          data: {
            object: {
              id: seeded.stripeSubscriptionId,
              customer: customerFor(seeded.stripeSubscriptionId),
            },
          },
        },
        routing: {
          stamp: {
            eventId,
            owner: "cb",
            basis: "customer_timeline",
            markerGeneration: 1,
            decidedAt: 1,
          },
          eventCreated: 200,
          stripeCustomerId: customerFor(seeded.stripeSubscriptionId),
        },
        signal: { type: "charge.dispute.funds_withdrawn", objectId: `dp_${RUN}` },
      },
    },
    run,
    {
      writesAllowed: () => true,
      routeEvent: async () => {
        throw new Error("routed at receipt");
      },
      loadSnapshot: async (_id, event) =>
        billing(seeded, {
          status: stripeStatus,
          event: { id: event.id, createdAt: 200, kind: "subscription_update" },
        }),
      reconcile: reconcileAs,
      ownsCustomerNow: async () => true,
      planDisputeCancel: async (input) => ({
        disputeId: input.objectId ?? "unresolved",
        disputed: "egghead",
        subscriptionIds: [input.disputedSubscriptionId],
        eggheadSiblings: [],
        foreign: [],
        unresolved: [],
        unresolvedUnnamed: 0,
        customerConsidered: true,
        siblingsUnlisted: null,
      }),
      cancelDisputedSubscription: async ({ stripeSubscriptionId }) => {
        cancels.push(stripeSubscriptionId);
        stripeStatus = "canceled";
        return "cancelled";
      },
    },
  );
  assert.equal(outcome.status, "applied");
  assert.deepEqual(cancels, [seeded.stripeSubscriptionId]);
  assert.deepEqual(await activeGrantUsers(seeded), [], "access closed in the real store");
});

function deferredCheckoutStep() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return {
    promise,
    resolve: () => {
      if (!resolve) throw new Error("Test gate is not initialized");
      resolve();
    },
  };
}

async function observeLockWait(threadId: number, deadline = Date.now() + 3000): Promise<void> {
  const [row] = await rows(
    "SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID = ?",
    [threadId],
  );
  if (Number(row?.["n"]) > 0) return;
  if (Date.now() >= deadline) throw new Error("Expected a real pooled-connection lock wait");
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  return observeLockWait(threadId, deadline);
}

await test("checkout FOR UPDATE is contended by two distinct pooled connections without identity collision", async () => {
  const seeded = await seed({ seats: 5, assigned: [], insertSubscription: false });
  const snapshot = billing(seeded, { seats: 5, event: { id: `evt-lock-${RUN}`, createdAt: 100 } });
  const input = {
    merchantSubscriptionId: merchantIdFor(seeded),
    organizationId: seeded.organizationId,
    productId: "it-product",
    buyerId: `pooled-${RUN}`,
    snapshot,
  };
  const [a, b] = await Promise.all([pool.getConnection(), pool.getConnection()]);
  assert.notEqual(a.threadId, b.threadId);
  const firstDb = drizzle(a, { schema: checkoutSchema, mode: "default" });
  const secondDb = drizzle(b, { schema: checkoutSchema, mode: "default" });
  const held = deferredCheckoutStep();
  const release = deferredCheckoutStep();
  const first = firstDb.transaction(async (tx) => {
    await tx.execute(
      checkoutSql`SELECT id FROM egghead_MerchantSubscription WHERE id = ${input.merchantSubscriptionId} FOR UPDATE`,
    );
    held.resolve();
    await release.promise;
    return persistCheckoutSubscription(input, { transaction: (work) => work(tx) });
  });
  const second = held.promise.then(() => persistCheckoutSubscription(input, secondDb));
  try {
    await held.promise;
    await observeLockWait(b.threadId);
    release.resolve();
    const results = await Promise.all([first, second]);
    assert.equal(results[0].id, results[1].id);
    const [count] = await rows(
      "SELECT COUNT(*) AS n FROM egghead_Subscription WHERE merchantSubscriptionId = ?",
      [input.merchantSubscriptionId],
    );
    assert.equal(Number(count?.["n"]), 1);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    a.release();
    b.release();
  }
});

await test("durable trial/paid alarm claims survive duplicate sessions and later collision signals acknowledge", async () => {
  const { claimCheckoutReceipt, reportCheckoutFailure, hasCheckoutReceipt } =
    await import("../apps/web/src/subscriptions/checkout-receipts");
  const { defaultSubscriptionBillingDeps, handleSubscriptionBillingEvent } =
    await import("../apps/web/src/inngest/subscription-billing");
  const { handleCheckoutSessionCompleted } =
    await import("../apps/web/src/inngest/stripe-subscription");
  const first = await seed({ seats: 5, assigned: [], insertSubscription: false });
  const snapshot = billing(first, {
    seats: 5,
    event: { id: `evt-collision-${RUN}`, createdAt: 100, kind: "checkout" },
  });
  await persist(first, snapshot, `first-${RUN}`);
  const second = await seed({ seats: 5, assigned: [], insertSubscription: false });
  const event = {
    ...completedCheckout,
    id: snapshot.event.id,
    data: {
      object: {
        ...completedCheckout.data.object,
        id: `cs-collision-${RUN}`,
        customer: customerFor(first.stripeSubscriptionId),
        subscription: snapshot.stripeSubscriptionId,
        payment_status: "no_payment_required",
      },
    },
  };
  const routing = {
    stamp: {
      eventId: snapshot.event.id,
      owner: "cb",
      basis: "customer_timeline",
      markerGeneration: 1,
      decidedAt: 1,
    },
    eventCreated: 100,
    stripeCustomerId: customerFor(first.stripeSubscriptionId),
  } as const;
  const alarms = mock.method(console, "error", () => {});
  try {
    const outcome = await handleCheckoutSessionCompleted(event, run, {
      writesAllowed: () => true,
      announce: async () => assert.fail("A collision cannot announce"),
      routeEvent: async () => routing,
      loadSnapshot: async () => snapshot,
      createRows: async () => {
        await persist(second, snapshot, `second-${RUN}`);
        throw new Error("Collision was not detected");
      },
      reconcile: reconcileAs,
    });
    assert.equal(outcome?.status, "skipped");
    assert.equal(
      await hasCheckoutReceipt("identity-collision", snapshot.stripeSubscriptionId),
      true,
    );
    await reportCheckoutFailure(event, "duplicate");
    assert.equal(
      alarms.mock.calls.filter((call) =>
        String(call.arguments[0]).includes("alert=paid-checkout-without-access"),
      ).length,
      1,
    );
    assert.equal(await claimCheckoutReceipt("access-alarm", event.data.object.id, "repeat"), false);
    const later = await handleSubscriptionBillingEvent(
      {
        name: "egghead/stripe-billing-signal",
        data: {
          stripeEvent: {
            id: `evt-later-${RUN}`,
            created: 100,
            data: { object: { id: snapshot.stripeSubscriptionId } },
          },
          routing,
          signal: { type: "invoice.paid" },
        },
      },
      run,
      {
        ...defaultSubscriptionBillingDeps,
        writesAllowed: () => true,
        loadSnapshot: async () => ({
          ...snapshot,
          checkoutCreatedAt: Math.floor(Date.now() / 1000),
        }),
      },
    );
    assert.deepEqual(later, { status: "skipped", reason: "subscription-identity-collision" });
  } finally {
    alarms.mock.restore();
  }
});

await test("a held checkout's receipt follows its alarm, and only its own billing events go quiet, for 7 days", async () => {
  const { checkoutReceiptId, hasCheckoutReceipt, heldCheckoutSince, reportCheckoutFailure } =
    await import("../apps/web/src/subscriptions/checkout-receipts");
  const { defaultSubscriptionBillingDeps, handleSubscriptionBillingEvent } =
    await import("../apps/web/src/inngest/subscription-billing");
  const { BILLING_SIGNAL_EVENT } = await import("../apps/web/src/subscriptions/webhook-contract");
  // Neither has a row: one parked, one whose delivery was missed (or paid on an
  // expired session), which nothing parked.
  const held = await seed({
    seats: 1,
    assigned: [],
    insertSubscription: false,
    kind: "individual",
  });
  const missed = await seed({
    seats: 1,
    assigned: [],
    insertSubscription: false,
    kind: "individual",
  });
  const parked = {
    ...completedCheckout,
    id: `evt-held-${RUN}`,
    data: {
      object: {
        ...completedCheckout.data.object,
        id: `cs-held-${RUN}`,
        customer: customerFor(held.stripeSubscriptionId),
        subscription: held.stripeSubscriptionId,
      },
    },
  };
  const alarms = mock.method(console, "error", () => {});
  const info = mock.method(console, "info", () => {});
  try {
    await reportCheckoutFailure(
      parked,
      "signup-park-overlap",
      undefined,
      held.stripeSubscriptionId,
    );
    const heldAt = await heldCheckoutSince(held.stripeSubscriptionId);
    assert.equal(typeof heldAt, "number");
    // A redelivered park three days later claims nothing new, alarms once, and
    // keeps the hold's first time: the 7 days never restart.
    const later = mock.method(Date, "now", () => (heldAt ?? 0) + 3 * DAY_MS);
    try {
      await reportCheckoutFailure(
        parked,
        "signup-park-overlap",
        undefined,
        held.stripeSubscriptionId,
      );
    } finally {
      later.mock.restore();
    }
    assert.equal(await heldCheckoutSince(held.stripeSubscriptionId), heldAt);
    assert.deepEqual(
      [
        await hasCheckoutReceipt("access-alarm", parked.data.object.id),
        await hasCheckoutReceipt("held", held.stripeSubscriptionId),
        await hasCheckoutReceipt("held", missed.stripeSubscriptionId),
      ],
      [true, true, false],
    );
    const [count] = await rows(
      "SELECT COUNT(*) AS n FROM egghead_MerchantEvents WHERE identifier IN (?, ?)",
      [
        checkoutReceiptId("held", held.stripeSubscriptionId),
        checkoutReceiptId("access-alarm", parked.data.object.id),
      ],
    );
    assert.equal(Number(count?.["n"]), 2);
    assert.equal(
      alarms.mock.calls.filter((call) =>
        String(call.arguments[0]).includes("alert=paid-checkout-without-access"),
      ).length,
      1,
      "the park alert stays loud, once",
    );
    const paid = (seeded: Seeded) =>
      handleSubscriptionBillingEvent(
        {
          name: BILLING_SIGNAL_EVENT,
          data: {
            stripeEvent: {
              id: `evt-paid-${seeded.stripeSubscriptionId}`,
              created: 100,
              data: { object: { id: seeded.stripeSubscriptionId } },
            },
            routing: {
              stamp: {
                eventId: `evt-paid-${seeded.stripeSubscriptionId}`,
                owner: "cb",
                basis: "customer_timeline",
                markerGeneration: 1,
                decidedAt: 1,
              },
              eventCreated: 100,
              stripeCustomerId: customerFor(seeded.stripeSubscriptionId),
            },
            signal: { type: "invoice.paid" },
          },
        },
        run,
        {
          ...defaultSubscriptionBillingDeps,
          writesAllowed: () => true,
          loadSnapshot: async () => ({
            ...billing(seeded, {
              event: { id: `evt-paid-${seeded.stripeSubscriptionId}`, createdAt: 100 },
            }),
            checkoutCreatedAt: Math.floor(Date.now() / 1000),
          }),
        },
      );
    assert.deepEqual(await paid(held), { status: "skipped", reason: "held-checkout" });
    await assert.rejects(paid(missed), { name: "SubscriptionNotReadyError" });
    // Eight days on, a renewal on the same hold is loud again.
    const renewal = mock.method(Date, "now", () => (heldAt ?? 0) + 8 * DAY_MS);
    try {
      await assert.rejects(paid(held), { name: "SubscriptionNotReadyError" });
    } finally {
      renewal.mock.restore();
    }
    // A held receipt that lost its time stays loud.
    await pool.query(
      "UPDATE egghead_MerchantEvents SET payload = JSON_REMOVE(payload, '$.claimedAt') WHERE identifier = ?",
      [checkoutReceiptId("held", held.stripeSubscriptionId)],
    );
    assert.equal(await hasCheckoutReceipt("held", held.stripeSubscriptionId), true);
    assert.equal(await heldCheckoutSince(held.stripeSubscriptionId), null);
    await assert.rejects(paid(held), { name: "SubscriptionNotReadyError" });
  } finally {
    alarms.mock.restore();
    info.mock.restore();
  }
});

async function exerciseHeldRevocation(status: "canceled" | "unpaid") {
  await test(`an identity hold still revokes an existing ${status} subscription`, async () => {
    const { claimCheckoutReceipt } =
      await import("../apps/web/src/subscriptions/checkout-receipts");
    const { defaultSubscriptionBillingDeps } =
      await import("../apps/web/src/inngest/subscription-billing");
    const buyer = `held-${status}-${RUN}`;
    const seeded = await seed({ seats: 1, assigned: [buyer], kind: "individual" });
    const ownership = {
      owner: "cb",
      stripeCustomerId: customerFor(seeded.stripeSubscriptionId),
    } as const;
    const active = billing(seeded, {
      currentPeriodEnd: Math.floor(Date.now() / 1000) + 86_400,
      event: { id: "active", createdAt: 1 },
    });
    await defaultSubscriptionBillingDeps.reconcile(active, ownership);
    assert.deepEqual(await activeGrantUsers(seeded), [buyer]);
    await claimCheckoutReceipt("identity-collision", seeded.stripeSubscriptionId, "fixture");
    const ended = billing(seeded, {
      status,
      event: { id: "end", createdAt: 2, observedAt: NOW + 1 },
    });
    assert.equal(
      (await defaultSubscriptionBillingDeps.reconcile(ended, ownership)).status,
      "applied",
    );
    assert.deepEqual(await activeGrantUsers(seeded), []);
    await assert.rejects(defaultSubscriptionBillingDeps.reconcile(active, ownership), {
      code: "subscription-identity-collision",
    });
  });
}

await exerciseHeldRevocation("canceled");
await exerciseHeldRevocation("unpaid");

await test("a replay can recover an abandoned activation but never repeat a confirmed send", async () => {
  const { claimCheckoutReceipt } = await import("../apps/web/src/subscriptions/checkout-receipts");
  const session = `cs_abandoned_${RUN}`;
  const timestamp = Date.now();
  const clock = mock.method(Date, "now", () => timestamp);
  try {
    assert.equal(await claimCheckoutReceipt("activation", session, "first"), true);
    assert.deepEqual(await claimCheckoutReceipt("activation", session, "other"), {
      retryAt: timestamp + 15 * 60 * 1000,
    });
    assert.equal(await claimCheckoutReceipt("activation", session, "first"), true);
    clock.mock.mockImplementation(() => timestamp + 16 * 60 * 1000);
    assert.equal(await claimCheckoutReceipt("activation", session, "other"), true);
    assert.equal(await claimCheckoutReceipt("announcement", session, "sent"), true);
    assert.equal(await claimCheckoutReceipt("activation", session, "other"), false);
    clock.mock.mockImplementation(() => timestamp + 32 * 60 * 1000);
    assert.equal(await claimCheckoutReceipt("activation", session, "third"), false);
  } finally {
    clock.mock.restore();
  }
});

// The deployed schema export intentionally excludes this manual table. Use
// the existing test fixture DDL only inside the guarded, disposable *_test DB.
const suppressionDDL = readFileSync(
  new URL("sql/erasure-suppression.sql", import.meta.url),
  "utf8",
);
await pool.query(suppressionDDL.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "));
process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = "synthetic-membership-fixture-key";
process.env["EGGHEAD_LOCAL_MEMBERSHIP"] = "true";
process.env["NEXT_PUBLIC_APP_URL"] = "http://localhost:3008";
const { LOCAL_MEMBERSHIP_ID } = await import("../apps/web/src/local-membership/catalog");
const { isMembershipProduct } = await import("../apps/web/src/subscriptions/catalog");
const { createMembershipCheckout } = await import("../apps/web/src/subscriptions/checkout");
const { evaluateContentAccessForUser } = await import("../apps/web/src/access/evaluate");
const { runCheckoutCreation } = await import("../apps/web/src/inngest/stripe-subscription");
const { handleSubscriptionDeletion } = await import("../apps/web/src/subscriptions/webhook");
const { courseBuilderConfig } = await import("../apps/web/src/coursebuilder/config");
const { hasCheckoutReceipt } = await import("../apps/web/src/subscriptions/checkout-receipts");
const { suppressionHmac } = await import("@egghead/core/erasure-suppression");

await test("imported direct and team members cannot buy again, while expired and unassigned accounts stay eligible", async () => {
  const { hasImportedSubscriptionAccess } = await import("../apps/web/src/subscriptions/status");
  const organizationId = `imported-team-${RUN}`;
  const teamUser = `imported-seat-${RUN}`;
  const directUser = `imported-direct-${RUN}`;
  const observer = `imported-unassigned-${RUN}`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES ?", [
    [directUser, teamUser, observer].map((id) => [id, `${id}@example.test`]),
  ]);
  await pool.query("INSERT INTO egghead_Organization (id, name) VALUES (?, 'Imported fixture')", [
    organizationId,
  ]);
  await pool.query(
    "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,fields,invitedById) VALUES (?,?,?,?,'fixture-owner'), (?,?,?,?,'fixture-owner')",
    [
      teamUser,
      organizationId,
      teamUser,
      JSON.stringify({ hasAccountMemberRole: true }),
      observer,
      organizationId,
      observer,
      JSON.stringify({ hasAccountMemberRole: false }),
    ],
  );
  await pool.query(
    `INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, sourceType, sourceId, expiresAt)
     VALUES (?, 'egghead_all_access_subscription', ?, NULL, 'rails_account_subscription', ?, DATE_ADD(NOW(), INTERVAL 1 DAY)),
            (?, 'egghead_all_access_subscription', NULL, ?, 'rails_account_subscription', ?, DATE_ADD(NOW(), INTERVAL 1 DAY))`,
    [directUser, directUser, directUser, organizationId, organizationId, organizationId],
  );
  process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"] = "1";
  try {
    await Promise.all(
      [directUser, teamUser].map(async (userId) => {
        assert.equal((await evaluateContentAccessForUser({ userId })).granted, true);
        assert.deepEqual(
          await createMembershipCheckout({
            user: { id: userId, email: `${userId}@example.test` },
            productId: LOCAL_MEMBERSHIP_ID,
            priceId: "it-price-month",
            quantity: 1,
            country: "US",
            requestOrigin: "http://localhost:3008",
          }),
          { status: "refused", reason: "already-covered" },
        );
      }),
    );
    assert.equal(await hasImportedSubscriptionAccess(observer), false);
    await pool.query(
      "UPDATE egghead_Entitlement SET expiresAt = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE id = ?",
      [directUser],
    );
    await pool.query("UPDATE egghead_Entitlement SET deletedAt = NOW() WHERE id = ?", [
      organizationId,
    ]);
    assert.equal(await hasImportedSubscriptionAccess(directUser), false);
    assert.equal(await hasImportedSubscriptionAccess(teamUser), false);
  } finally {
    delete process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"];
  }
});

const providerSecret = "synthetic-webhook-secret";
const paymentFixture = new StripePaymentAdapter({
  stripeToken: "sk_test_synthetic",
  stripeWebhookSecret: providerSecret,
});
const product = { id: "prod_synthetic_local_membership", metadata: { site: "egghead.io" } };
const fixturePrice = (interval: "month" | "year") => ({
  id: `price_synthetic_${interval}`,
  product: product.id,
  livemode: false,
  currency: "usd",
  active: true,
  type: "recurring",
  billing_scheme: "per_unit",
  recurring: { interval, interval_count: 1, usage_type: "licensed" },
  unit_amount: interval === "month" ? 2000 : 20000,
});
await pool.query(
  "INSERT IGNORE INTO egghead_MerchantAccount (id,label,identifier,status) VALUES ('it-preview','stripe-local-membership','it-preview-stripe',1)",
);
await pool.query(
  "INSERT IGNORE INTO egghead_Product (id,name,type,status,fields) VALUES (?, 'Synthetic membership','membership',1,?)",
  [LOCAL_MEMBERSHIP_ID, JSON.stringify({ slug: LOCAL_MEMBERSHIP_ID })],
);
await pool.query(
  "INSERT IGNORE INTO egghead_MerchantProduct (id,merchantAccountId,productId,identifier,status) VALUES ('it-preview-mp','it-preview',?,?,1)",
  [LOCAL_MEMBERSHIP_ID, product.id],
);
await Promise.all(
  (["month", "year"] as const).map(async (interval) => {
    const price = fixturePrice(interval);
    const fields = {
      offer: { offered: true, position: interval === "month" ? 1 : 2 },
      stripe: {
        identifier: price.id,
        productIdentifier: product.id,
        active: true,
        supported: true,
        currency: "usd",
        livemode: false,
        type: "recurring",
        lookupKey: null,
        unitAmountMinor: price.unit_amount,
        recurring: { interval, intervalCount: 1 },
      },
    };
    await pool.query(
      "INSERT IGNORE INTO egghead_Price (id,productId,status,unitAmount,fields) VALUES (?,?,1,?,?)",
      [
        `it-price-${interval}`,
        LOCAL_MEMBERSHIP_ID,
        price.unit_amount / 100,
        JSON.stringify(fields),
      ],
    );
    await pool.query(
      "INSERT IGNORE INTO egghead_MerchantPrice (id,merchantAccountId,merchantProductId,priceId,identifier,status) VALUES (?,'it-preview','it-preview-mp',?,?,1)",
      [`it-preview-price-${interval}`, `it-price-${interval}`, price.id],
    );
  }),
);

// The app constructs fresh adapters for checkout, tenant and lifecycle reads.
// Intercept the Stripe resource methods on all those adapters, never the app.
function replaceStripeMethod(
  resource: object,
  method: "retrieve" | "create",
  reply: (input: unknown) => unknown,
) {
  const prototype: unknown = Object.getPrototypeOf(resource);
  assert.ok(typeof prototype === "object" && prototype !== null);
  const original = Object.getOwnPropertyDescriptor(prototype, method);
  assert.ok(original);
  Object.defineProperty(prototype, method, {
    configurable: true,
    writable: true,
    value: async (input: unknown) => reply(input),
  });
  return () => Object.defineProperty(prototype, method, original);
}

const sessionRequest = z.object({
  mode: z.literal("subscription"),
  customer: z.string(),
  client_reference_id: z.string(),
  metadata: z.record(z.string(), z.string()),
  subscription_data: z.object({ metadata: z.record(z.string(), z.string()) }),
  line_items: z.tuple([z.object({ price: z.string(), quantity: z.number() })]),
});

const { installProFixture, proFixturePrice, proFixtureProduct } =
  await import("./subscription-pro-fixture");
const { proSeatCents, PRO_PRODUCT } = await import("../apps/web/src/subscriptions/public-offer");
const { handleMembershipWebhook } =
  await import("../apps/web/src/subscriptions/membership-webhook");
await installProFixture(pool);

const { handleSubscriptionBillingEvent: reconcileDeliveredBilling } =
  await import("../apps/web/src/inngest/subscription-billing");
async function signedDelivery(event: {
  id: string;
  type: string;
  created: number;
  data: { object: unknown };
}) {
  const dedicated = process.env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"] === PRO_PRODUCT;
  const body = JSON.stringify({ ...event, object: "event", livemode: false });
  const signature = paymentFixture.stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret: providerSecret,
  });
  const request = new Request(
    dedicated
      ? "http://localhost:3008/api/stripe/subscriptions"
      : "http://localhost:3008/api/coursebuilder/webhook/stripe",
    {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signature },
      body,
    },
  );
  const dispatched: unknown[] = [];
  const send = mock.method(courseBuilderConfig.inngest, "send", async (payload: unknown) => {
    dispatched.push(payload);
    return { ids: ["fixture"] };
  });
  try {
    const forward = () => CourseBuilder(request, courseBuilderConfig);
    const response = dedicated
      ? await handleMembershipWebhook(request)
      : ((await handleSubscriptionDeletion(request, forward)) ?? (await forward()));
    assert.equal(response.status, 200);
    const [record] = await rows(
      "SELECT COUNT(*) AS n FROM egghead_MerchantEvents WHERE identifier = ?",
      [event.id],
    );
    assert.equal(
      Number(record?.["n"]),
      dedicated || event.type === "customer.subscription.deleted" ? 0 : 1,
      "CourseBuilder logs every forwarded event",
    );
    assert.equal(dispatched.length, 1);
    if (dedicated) {
      const published = z.object({ id: z.string(), name: z.string() }).parse(dispatched[0]);
      assert.equal(published.id, `egghead-web/${event.id}`);
      assert.ok(published.name.startsWith("egghead-web/"));
    }
    const dispatchedEvent = z
      .object({
        name: z.string(),
        data: z.object({
          stripeEvent: z
            .object({
              id: z.string(),
              created: z.number().optional(),
              data: z.object({ object: z.object({ id: z.string() }).passthrough() }),
            })
            .passthrough(),
          routing: z.unknown().optional(),
          signal: z.object({ type: z.string() }).optional(),
        }),
      })
      .parse(dispatched[0]);
    // The published update schema omits created. Preserve that omission through
    // the same JSON boundary as Inngest, so the handler reads the event time.
    const { created, ...stripeEvent } = dispatchedEvent.data.stripeEvent;
    const { routing, signal } = dispatchedEvent.data;
    return {
      name: dispatchedEvent.name,
      data: {
        stripeEvent: created === undefined ? stripeEvent : { ...stripeEvent, created },
        ...(routing ? { routing } : {}),
        ...(signal ? { signal } : {}),
      },
    };
  } finally {
    send.mock.restore();
  }
}

const { hasCheckoutSeat } = await import("../apps/web/src/subscriptions/status");

await test("generic checkout recognizes a membership while sales are paused", async () => {
  assert.equal(process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"], undefined);
  assert.equal(await isMembershipProduct(LOCAL_MEMBERSHIP_ID), true);
  assert.equal(await isMembershipProduct(`unknown-${RUN}`), false);
});

async function exerciseCheckout(
  scenario:
    | "monthly"
    | "pro-monthly"
    | "pro-quarterly"
    | "pro-annual"
    | "pro-team"
    | "pro-wrong-amount"
    | "pro-wrong-stamp"
    | "annual-team"
    | "erased-after-payment"
    | "offer-mismatch"
    | "wrong-customer"
    | "missing-buyer"
    | "interrupted"
    | "abandoned"
    | "late-cancellation"
    | "no-seat",
) {
  await test(`${scenario}: select a plan, verify Stripe delivery, check actual lesson access and replay`, async () => {
    const key = `${RUN}-${scenario}`;
    const user = { id: `buyer-${key}`, email: `buyer-${key}@example.test` };
    const tier = scenario === "annual-team" ? "year" : "month";
    const pro = scenario.startsWith("pro-");
    const cadence =
      scenario === "pro-annual" || scenario === "pro-team"
        ? "annual"
        : scenario === "pro-quarterly"
          ? "quarterly"
          : "monthly";
    if (pro) process.env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"] = PRO_PRODUCT;
    const price = pro ? proFixturePrice(cadence) : fixturePrice(tier);
    const quantity = scenario === "pro-team" || tier === "year" ? 5 : 1;
    const total = pro ? proSeatCents(cadence, quantity) * quantity : 1000;
    const id = { session: `cs_${key}`, customer: `cus_${key}`, subscription: `sub_${key}` };
    await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [user.id, user.email]);
    const input = {
      user,
      productId: pro ? PRO_PRODUCT : LOCAL_MEMBERSHIP_ID,
      priceId: pro ? `${PRO_PRODUCT}-${cadence}` : `it-price-${tier}`,
      quotedCents: String(total),
      quantity,
      requestOrigin: "http://localhost:3008",
      country: "US",
    };
    const now = Math.floor(Date.now() / 1000);
    const customer = { id: id.customer, email: user.email, livemode: false, metadata: {} };
    const item = { id: `si_${key}`, price, quantity, current_period_end: now + 2592000 };
    const stripeSub = {
      id: id.subscription,
      livemode: false,
      created: now,
      customer: id.customer,
      status: scenario === "no-seat" ? "trialing" : "active",
      metadata: {},
      object: "subscription",
      items: { data: [item] },
    };
    const session = {
      ...completedCheckout.data.object,
      amount_subtotal: total,
      amount_total: scenario === "pro-wrong-amount" ? total - 1 : total,
      payment_status: scenario === "no-seat" ? "no_payment_required" : "paid",
      id: id.session,
      customer: id.customer,
      subscription: id.subscription,
      created: now,
      metadata: {} as Record<string, string>,
      client_reference_id: "",
    };
    let sessionsCreated = 0;
    const stripe = paymentFixture.stripe;
    const restore = [
      replaceStripeMethod(stripe.prices, "retrieve", (ref) => {
        assert.equal(ref, price.id);
        return price;
      }),
      replaceStripeMethod(stripe.customers, "create", (params) => {
        const request = z
          .object({ email: z.string(), metadata: z.record(z.string(), z.string()) })
          .parse(params);
        assert.equal(request.email, user.email);
        assert.equal(request.metadata["egghead_owner_timeline"], "cb@0");
        customer.metadata = request.metadata;
        return customer;
      }),
      replaceStripeMethod(stripe.customers, "retrieve", () => customer),
      replaceStripeMethod(stripe.products, "retrieve", () => (pro ? proFixtureProduct : product)),
      replaceStripeMethod(stripe.events, "retrieve", (eventId) => ({
        id: eventId,
        created: now + 2,
      })),
      replaceStripeMethod(stripe.subscriptions, "retrieve", () => stripeSub),
      replaceStripeMethod(stripe.checkout.sessions, "create", (params) => {
        sessionsCreated++;
        const request = sessionRequest.parse(params);
        assert.equal(request.customer, id.customer);
        assert.equal(request.client_reference_id, user.id);
        assert.equal(request.metadata["egghead_owner"], "cb");
        assert.equal(request.metadata["site"], "egghead.io");
        assert.deepEqual(request.line_items, [{ price: price.id, quantity }]);
        session.metadata = request.metadata;
        session.client_reference_id = request.client_reference_id;
        stripeSub.metadata =
          scenario === "pro-wrong-stamp"
            ? { ...request.subscription_data.metadata, egghead_checkout_id: "other" }
            : request.subscription_data.metadata;
        return {
          id: id.session,
          livemode: false,
          url: "https://checkout.example.test",
          expires_at: now + 3600,
        };
      }),
      replaceStripeMethod(stripe.checkout.sessions, "retrieve", () => ({
        ...session,
        customer,
        subscription: stripeSub,
      })),
    ];
    const sent: unknown[] = [];
    let interrupt: "before" | "after" | null = null;
    // The late cancellation's Inngest run: a step that returned is replayed on
    // the retry, one that threw runs again.
    let lateCancellation: Parameters<typeof reconcileDeliveredBilling>[0] | null = null;
    const cancellationSteps = new Map<string, unknown>();
    let cancellationReads = 0;
    const cancellationRun: StepRun = async (name, work) => {
      if (!cancellationSteps.has(name)) {
        if (name === "load current subscription billing") cancellationReads++;
        cancellationSteps.set(name, JSON.parse(JSON.stringify(await work())));
      }
      return cancellationSteps.get(name);
    };
    const steps: Parameters<typeof runCheckoutCreation>[1] = {
      run: async (name, work, ...args) => {
        if (name === "claim checkout announcement" && interrupt === "before")
          throw new Error("stopped before announcement claim");
        const result = await work(...args);
        if (name === "claim checkout announcement" && interrupt === "after")
          throw new Error("lost announcement claim response");
        if (scenario === "late-cancellation" && name === "load current subscription billing") {
          // The buyer cancels before the checkout row exists. An hour-old
          // subscription retries all the same (PR 236 dropped the window).
          stripeSub.status = "canceled";
          stripeSub.created = now - 3_600;
          lateCancellation = await signedDelivery({
            id: `evt_late_end_${key}`,
            type: "customer.subscription.deleted",
            created: now + 1,
            data: { object: stripeSub },
          });
          const firstAlerts = mock.method(console, "error", () => {});
          try {
            await assert.rejects(reconcileDeliveredBilling(lateCancellation, cancellationRun), {
              name: "SubscriptionNotReadyError",
            });
            assert.deepEqual(
              firstAlerts.mock.calls.map((call) => String(call.arguments[0])),
              [],
              "the first attempt only throws to retry",
            );
          } finally {
            firstAlerts.mock.restore();
          }
        }
        return JSON.parse(JSON.stringify(result));
      },
      sendEvent: async (_name, payload) => {
        sent.push(payload);
        return { ids: ["synthetic"] };
      },
      waitForEvent: async () => assert.fail("Unexpected deleted-customer wait"),
    };
    const receipts = mock.method(console, "info");
    const access = () => evaluateContentAccessForUser({ userId: user.id });
    try {
      process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"] = "1";
      assert.equal((await access()).granted, false);
      if (pro) {
        await assert.rejects(
          createMembershipCheckout({ ...input, quotedCents: String(total - 1) }),
          /Pro pricing/,
        );
        assert.equal(sessionsCreated, 0);
      }
      assert.deepEqual(await createMembershipCheckout(input), {
        status: "ready",
        url: "https://checkout.example.test",
      });
      assert.equal(sessionsCreated, 1);
      assert.equal((await access()).granted, false, "a redirect alone never grants access");
      if (scenario === "erased-after-payment") {
        const digest = await suppressionHmac(user.email, "synthetic-membership-fixture-key");
        await pool.query(
          "INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')",
          [digest],
        );
        assert.deepEqual(await createMembershipCheckout(input), {
          status: "refused",
          reason: "contact-support",
        });
      }
      if (scenario === "wrong-customer") {
        await pool.query("UPDATE egghead_MerchantCustomer SET userId = ? WHERE identifier = ?", [
          `other-${key}`,
          id.customer,
        ]);
      }
      if (scenario === "offer-mismatch") {
        // Same Egghead product, but the actual recurring price differs from the offer.
        price.id = "price_unmapped";
      }
      if (scenario === "missing-buyer") {
        // A different account now has the original email. Never grant by email.
        await pool.query("UPDATE egghead_User SET id = ? WHERE id = ?", [`other-${key}`, user.id]);
      }
      // A pause can happen after Stripe takes payment but before delivery.
      delete process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"];
      const delivery = await signedDelivery({
        ...completedCheckout,
        id: `evt_${key}`,
        created: now,
        data: { object: session },
      });
      const event = delivery.data.stripeEvent;
      if (scenario === "late-cancellation") {
        // The checkout is delivered: its refresh reads the cancellation.
        await runCheckoutCreation(event, steps, "late");
        assert.equal((await access()).granted, false);
        assert.equal(sent.length, 0);
        assert.equal(await hasCheckoutReceipt("access-alarm", id.session), false);
        // Then the cancellation's retry finds the row, already canceled, and
        // ends there: no access, and no alert for a buyer who simply canceled.
        assert.ok(lateCancellation);
        const alerts = mock.method(console, "error", () => {});
        try {
          const retried = await reconcileDeliveredBilling(lateCancellation, cancellationRun);
          assert.equal(retried.status, "unchanged");
          assert.equal(cancellationReads, 1, "the retry reuses the first attempt's Stripe read");
          assert.deepEqual(
            alerts.mock.calls.map((call) => String(call.arguments[0])),
            [],
          );
        } finally {
          alerts.mock.restore();
        }
        assert.equal((await access()).granted, false);
        const [row] = await rows(
          "SELECT s.status FROM egghead_Subscription s JOIN egghead_MerchantSubscription m ON m.id = s.merchantSubscriptionId WHERE m.identifier = ?",
          [id.subscription],
        );
        assert.equal(row?.["status"], "canceled");
        return;
      }
      if (scenario === "interrupted" || scenario === "abandoned") {
        const { alertOnCheckoutRetriesExhausted } =
          await import("../apps/web/src/inngest/stripe-subscription");
        interrupt = "before";
        await assert.rejects(runCheckoutCreation(event, steps, "first"), /stopped before/);
        assert.equal((await access()).granted, true);
        await alertOnCheckoutRetriesExhausted({
          event: { data: { event: { data: { stripeEvent: event } } } },
          error: new Error("worker interrupted"),
        });
        assert.equal(await hasCheckoutReceipt("access-alarm", id.session), false);
        interrupt = "after";
        await assert.rejects(runCheckoutCreation(event, steps, "first"), /lost announcement/);
        assert.equal(await hasCheckoutReceipt("announcement", id.session), false);
        assert.equal(sent.length, 0);
        interrupt = null;
        let deadline = 0;
        await assert.rejects(runCheckoutCreation(event, steps, "second"), (error) => {
          const pending = z
            .object({ name: z.literal("RetryAfterError"), retryAfter: z.string() })
            .parse(error);
          deadline = Date.parse(pending.retryAfter);
          assert.ok(deadline > Date.now() && deadline <= Date.now() + 15 * 60 * 1000);
          return true;
        });
        assert.equal(sent.length, 0);
        const clock = mock.method(Date, "now", () =>
          scenario === "abandoned" ? deadline : deadline - 1,
        );
        try {
          await runCheckoutCreation(event, steps, scenario === "abandoned" ? "second" : "first");
        } finally {
          clock.mock.restore();
        }
        await runCheckoutCreation(event, steps, "second");
        await runCheckoutCreation(event, steps, "first");
        assert.equal(sent.length, 1);
        assert.equal(await hasCheckoutReceipt("announcement", id.session), true);
        return;
      }
      // A concurrent delivery can observe the pending claim just before
      // the winning run records its send. Replay it after that run finishes.
      const runs = ["first", "second"];
      const outcomes = await Promise.allSettled(
        runs.map((runId) => runCheckoutCreation(event, steps, runId)),
      );
      const attempts = await Promise.all(
        outcomes.map(async (outcome, index) => {
          if (outcome.status === "fulfilled") return outcome.value;
          if (outcome.reason?.name !== "RetryAfterError") throw outcome.reason;
          assert.equal(sent.length, 1);
          const runId = runs[index];
          assert.ok(runId);
          return runCheckoutCreation(event, steps, runId);
        }),
      );
      const held =
        scenario === "pro-wrong-amount" ||
        scenario === "pro-wrong-stamp" ||
        scenario === "offer-mismatch" ||
        scenario === "erased-after-payment" ||
        scenario === "wrong-customer" ||
        scenario === "missing-buyer";
      const seatReceipts = receipts.mock.calls.filter(({ arguments: args }) =>
        String(args[0]).includes("receipt=checkout-seat-verified"),
      );
      if (scenario === "no-seat") {
        assert.equal(seatReceipts.length, 0);
        assert.equal(sent.length, 0);
        assert.equal((await access()).granted, false);
        assert.equal(await hasCheckoutReceipt("access-alarm", id.session), true);
        assert.ok(
          attempts.some(
            (result) =>
              result?.status === "skipped" &&
              "reason" in result &&
              result.reason === "checkout-seat-missing",
          ),
        );
        return;
      }
      assert.equal(await hasCheckoutReceipt("access-alarm", id.session), held);
      const [sessions] = await rows(
        "SELECT COUNT(*) AS n FROM egghead_MerchantSession WHERE identifier = ?",
        [id.session],
      );
      const [subscriptions] = await rows(
        "SELECT COUNT(*) AS n FROM egghead_MerchantSubscription WHERE identifier = ?",
        [id.subscription],
      );
      assert.equal(Number(sessions?.["n"]), held ? 0 : 1);
      assert.equal(Number(subscriptions?.["n"]), held ? 0 : 1);
      assert.equal(sent.length, held ? 0 : 1);
      assert.equal(seatReceipts.length, held ? 0 : 1);
      if (held) {
        const reason =
          scenario === "offer-mismatch" ? "checkout-offer-mismatch" : "checkout-buyer-unverified";
        for (const attempt of attempts) assert.deepEqual(attempt, { status: "skipped", reason });
        assert.equal((await access()).granted, false);
        assert.equal(
          (await evaluateContentAccessForUser({ userId: `other-${key}` })).granted,
          false,
        );
        return;
      }
      // If one delivery applies the state and the other claims the announcement,
      // the first can retry and both final responses can be "unchanged".
      // Check the single committed active row as well as both outcomes.
      const [first] = z
        .tuple([z.object({ status: z.literal("active"), subscriptionId: z.string() })])
        .parse(
          await rows(
            "SELECT s.id AS subscriptionId, s.status FROM egghead_Subscription s JOIN egghead_MerchantSubscription ms ON ms.id = s.merchantSubscriptionId WHERE ms.identifier = ?",
            [id.subscription],
          ),
        );
      for (const attempt of attempts) {
        assert.ok(attempt?.status === "active" || attempt?.status === "unchanged");
        if (attempt.status === "active") assert.equal(attempt.subscriptionId, first.subscriptionId);
      }
      if (outcomes.every((result) => result.status === "fulfilled"))
        assert.ok(attempts.some((attempt) => attempt?.status === "active"));
      assert.equal(await hasCheckoutReceipt("announcement", id.session), true);
      const seeded = {
        subscriptionId: first.subscriptionId,
        stripeSubscriptionId: id.subscription,
        organizationId: z.string().parse(session.metadata["organizationId"]),
      };
      assert.deepEqual(await activeGrantUsers(seeded), [user.id]);
      assert.deepEqual(await membershipUsers(seeded), [user.id]);
      assert.equal(await hasCheckoutSeat(user.id, first.subscriptionId, id.subscription), true);
      assert.equal(await hasCheckoutSeat(user.id, first.subscriptionId, "sub_unrelated"), false);
      assert.deepEqual((await access()).sourceTypes, ["stripe_subscription"]);
      const state = await storedState(seeded);
      assert.equal(state.seats, quantity);
      assert.deepEqual(
        state.assignments.map((seat) => seat.userId),
        [user.id],
      );
      process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"] = "1";
      assert.deepEqual(await createMembershipCheckout(input), {
        status: "refused",
        reason: "existing",
      });
      assert.equal(sessionsCreated, 1);
      delete process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"];
      item.current_period_end += 2592000;
      const renewal = await signedDelivery({
        id: `evt_renew_${key}`,
        created: now + 1,
        type: "invoice.paid",
        data: { object: { id: `in_${key}`, subscription: id.subscription, customer: id.customer } },
      });
      assert.equal((await reconcileDeliveredBilling(renewal, run)).status, "applied");
      assert.equal((await reconcileDeliveredBilling(renewal, run)).status, "unchanged");
      assert.equal((await storedState(seeded)).currentPeriodEnd, item.current_period_end);
      assert.deepEqual((await access()).sourceTypes, ["stripe_subscription"]);
      stripeSub.status = "past_due";
      const dunning = await signedDelivery({
        id: `evt_update_${key}`,
        created: now + 2,
        type: "customer.subscription.updated",
        data: { object: stripeSub },
      });
      assert.equal((await reconcileDeliveredBilling(dunning, run)).status, "applied");
      assert.equal((await storedState(seeded)).status, "past_due");
      assert.equal((await access()).granted, true);
      stripeSub.status = "canceled";
      const cancellation = await signedDelivery({
        id: `evt_end_${key}`,
        created: now + 3,
        type: "customer.subscription.deleted",
        data: { object: stripeSub },
      });
      assert.equal((await reconcileDeliveredBilling(cancellation, run)).status, "applied");
      assert.equal((await access()).granted, false);
      // Out-of-order delivery cannot reopen a terminal subscription or announce again.
      await runCheckoutCreation(event, steps, "replay");
      await reconcileDeliveredBilling(renewal, run);
      assert.equal((await storedState(seeded)).status, "canceled");
      assert.equal((await access()).granted, false);
      assert.equal(sent.length, 1);
      assert.equal(await hasCheckoutReceipt("access-alarm", id.session), false);
    } finally {
      receipts.mock.restore();
      delete process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"];
      delete process.env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"];
      restore.toReversed().forEach((undo) => undo());
    }
  });
}
// These share Stripe resource prototypes, so keep the scenarios sequential.
await exerciseCheckout("monthly");
await exerciseCheckout("annual-team");
await exerciseCheckout("interrupted");
await exerciseCheckout("abandoned");
await exerciseCheckout("late-cancellation");
await exerciseCheckout("erased-after-payment");
await exerciseCheckout("wrong-customer");
await exerciseCheckout("offer-mismatch");
await exerciseCheckout("missing-buyer");
await exerciseCheckout("no-seat");
await exerciseCheckout("pro-monthly");
await exerciseCheckout("pro-quarterly");
await exerciseCheckout("pro-annual");
// Untagged full-price bulk orders can still settle with team sales disabled.
delete process.env["EGGHEAD_TEAM_CHECKOUT_ENABLED"];
await exerciseCheckout("pro-team");
await exerciseCheckout("pro-wrong-amount");
await exerciseCheckout("pro-wrong-stamp");
await test("retry exhaustion leaves one redacted hold, never for an already activated sale", async () => {
  const { alertOnCheckoutRetriesExhausted } =
    await import("../apps/web/src/inngest/stripe-subscription");
  const id = `cs_exhausted_${RUN}`;
  const fail = (sessionId: string) => {
    const stripeEvent = {
      ...completedCheckout,
      data: { object: { ...completedCheckout.data.object, id: sessionId } },
    };
    return alertOnCheckoutRetriesExhausted({
      event: { data: { event: { data: { stripeEvent } } } },
      error: new Error("synthetic"),
    });
  };
  const alerts = mock.method(console, "error", () => {});
  try {
    await fail(id);
    await fail(id);
    await fail(`cs_${RUN}-monthly`);
    assert.equal(await hasCheckoutReceipt("access-alarm", id), true);
    assert.equal(await hasCheckoutReceipt("access-alarm", `cs_${RUN}-monthly`), false);
    const logged = alerts.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((line) => line.includes("alert=paid-checkout-without-access"));
    assert.equal(logged.length, 1);
    assert.equal(logged[0]?.includes(id), false);
  } finally {
    alerts.mock.restore();
  }
});
await test("signed team deliveries preserve original invoice and actor evidence without forwarding contact data", async () => {
  const { paidTeam, testQuote } = await import("./team-checkout-fixture");
  const { verifyTeamPurchase } = await import("../apps/web/src/subscriptions/team-fulfillment");
  const { checkoutSessionCompletedEvent } =
    await import("@coursebuilder/core/schemas/stripe/checkout-session-completed");
  const order = paidTeam(testQuote("annual", 5));
  process.env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"] = PRO_PRODUCT;
  const stripe = paymentFixture.stripe;
  const restore = [
    replaceStripeMethod(stripe.customers, "retrieve", () => order.customer),
    replaceStripeMethod(stripe.products, "retrieve", () => proFixtureProduct),
    replaceStripeMethod(stripe.subscriptions, "retrieve", () => order.subscription),
    replaceStripeMethod(stripe.checkout.sessions, "retrieve", () => ({
      ...order.expanded,
      invoice: order.invoice.id,
    })),
    replaceStripeMethod(stripe.invoices, "retrieve", (invoiceId) => {
      assert.equal(invoiceId, order.invoice.id);
      return order.invoice;
    }),
  ];
  try {
    const delivered = await signedDelivery(order.event);
    const signed = checkoutSessionCompletedEvent.parse(delivered.data.stripeEvent).data.object;
    assert.equal(signed.mode, "subscription");
    assert.equal(JSON.stringify(delivered).includes(order.customer.email), false);
    assert.deepEqual(
      verifyTeamPurchase(signed, order.snapshot, order.expanded).receipt.quote,
      order.quote,
    );
    const forged = await signedDelivery({
      ...order.event,
      id: order.event.id + "changed",
      data: { object: { ...order.session, invoice: "in_other" } },
    });
    const other = checkoutSessionCompletedEvent.parse(forged.data.stripeEvent).data.object;
    assert.equal(other.mode, "subscription");
    assert.throws(() => verifyTeamPurchase(other, order.snapshot, order.expanded), {
      code: "checkout-buyer-unverified",
    });
    const steps: Parameters<typeof runCheckoutCreation>[1] = {
      run: async (_name, work, ...args) => JSON.parse(JSON.stringify(await work(...args))),
      sendEvent: async () => assert.fail("Mismatched invoice must never announce"),
      waitForEvent: async () => assert.fail("Unexpected wait"),
    };
    assert.deepEqual(await runCheckoutCreation(forged.data.stripeEvent, steps, "changed"), {
      status: "skipped",
      reason: "checkout-buyer-unverified",
    });
    assert.equal(await hasCheckoutReceipt("access-alarm", order.session.id), true);
  } finally {
    for (const undo of restore) undo();
    delete process.env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"];
  }
});
await pool.end();
