// Explicit fresh localhost *_test only. Run separately from Vitest.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import { z } from "zod";
import { createRenewalJournal, type RenewalKey, type RenewalTransactionSql } from "./journal";
import { mapInOrder } from "../grants/in-order";
import { renewalRecipient } from "./recipient";
import { attemptRenewal, type RenewalDeps } from "./handler";

const raw = process.env["RENEWAL_MYSQL_TEST_URL"];
if (!raw) throw new Error("Explicit disposable MySQL URL required");
const url = new URL(raw);
if (
  url.protocol !== "mysql:" ||
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !url.pathname.endsWith("_test")
)
  throw new Error("Fresh local *_test database required");
const first = await mysql.createConnection({ uri: raw, timezone: "Z" });
const second = await mysql.createConnection({ uri: raw, timezone: "Z" });
const journal = createRenewalJournal(first);
const peer = createRenewalJournal(second);
const countSchema = z.tuple([z.array(z.object({ n: z.number() })), z.unknown()]);
before(async () => {
  const ddl = await readFile(
    new URL("./migrations/0001-renewal-notice-claim.sql", import.meta.url),
    "utf8",
  );
  await mapInOrder(
    ddl.split(/;\s*\n/).filter((sql) => sql.trim()),
    (sql) => first.execute(sql),
  );
  // Fresh fixture tables, never touching a shared schema. No IF NOT EXISTS.
  // Table collations mirror production (builder live-schema.sql): the grant map's
  // keys are ascii_bin; entitlements, memberships, users and merchant customers
  // utf8mb4_0900_ai_ci; subscriptions and merchant subscriptions utf8mb4_unicode_ci.
  // A join across that boundary without an explicit COLLATE is an error.
  await first.execute(
    "CREATE TABLE GrantSubscriptionMap (stripeSubscriptionId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, sourceId VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  );
  await first.execute(
    "CREATE TABLE egghead_Entitlement (id VARCHAR(191) PRIMARY KEY, sourceId VARCHAR(191), sourceType VARCHAR(191), entitlementType VARCHAR(191), deletedAt DATETIME, organizationMembershipId VARCHAR(191), userId VARCHAR(191), organizationId VARCHAR(191)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  );
  await first.execute(
    "CREATE TABLE egghead_OrganizationMembership (id VARCHAR(191) PRIMARY KEY, organizationId VARCHAR(191), userId VARCHAR(191), fields JSON) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  );
  await first.execute(
    "CREATE TABLE egghead_Subscription (id VARCHAR(191) PRIMARY KEY, merchantSubscriptionId VARCHAR(191), fields JSON) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  );
  await first.execute(
    "CREATE TABLE egghead_MerchantSubscription (id VARCHAR(191) PRIMARY KEY, identifier VARCHAR(255), merchantCustomerId VARCHAR(191)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  );
  await first.execute(
    "CREATE TABLE egghead_MerchantCustomer (id VARCHAR(191) PRIMARY KEY, identifier VARCHAR(255), userId VARCHAR(191)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  );
  await first.execute(
    "CREATE TABLE egghead_User (id VARCHAR(191) PRIMARY KEY, email VARCHAR(255), name VARCHAR(255), fields JSON) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  );
});
after(async () => {
  await first.end();
  await second.end();
});
void test("real MySQL concurrent claims commit once, persist across connections, and distinguish periods", async () => {
  const key = { subscriptionId: "sub_synthetic_concurrent", periodEnd: 1_800_000_000 };
  const results = await Promise.all([journal.claim(key), peer.claim(key)]);
  assert.deepEqual(
    results.toSorted((a, b) => Number(a) - Number(b)),
    [false, true],
  );
  assert.equal(await peer.state(key), "claimed");
  await journal.complete(key, "sent");
  assert.equal(await peer.state(key), "sent");
  assert.equal(await peer.claim(key), false);
  assert.equal(await peer.claim({ ...key, periodEnd: key.periodEnd + 31_536_000 }), true);
  assert.equal(
    await journal.claim({ ...key, subscriptionId: key.subscriptionId.toUpperCase() }),
    true,
  );
  await assert.rejects(journal.complete(key, "erased"), /outcome not recorded/);
});
function barrier() {
  let release: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    promise,
    resolve() {
      if (!release) throw new Error("Barrier not initialized");
      release();
    },
  };
}
// Hold the first transaction AFTER its empty neighbor read. The second must
// either wait on the real mutex lock, or also read absence when the mutex is
// deliberately bypassed. No timing sleep or lucky socket scheduling is proof.
async function forcedOverlap(base: RenewalKey, shifted: RenewalKey, withMutex: boolean) {
  const observer = await mysql.createConnection({ uri: url.href, timezone: "Z" });
  const firstRead = barrier();
  const secondRead = barrier();
  const release = barrier();
  const deadline = barrier();
  const timer = setTimeout(() => deadline.resolve(), 5000);
  const adapter = (db: typeof first, leading: boolean): RenewalTransactionSql => ({
    beginTransaction: () => db.beginTransaction(),
    commit: () => db.commit(),
    rollback: () => db.rollback(),
    execute: async (sql, values) => {
      // Negative control: remove only the mutex effect, not the transaction or reads.
      if (!withMutex && sql.startsWith("INSERT INTO RenewalNoticeSubscription"))
        return [{ affectedRows: 1 }, []];
      const value = await db.execute(sql, values);
      if (sql.startsWith("SELECT periodEnd, state FROM RenewalNoticeClaim")) {
        if (leading) {
          firstRead.resolve();
          await release.promise;
        } else secondRead.resolve();
      }
      return value;
    },
  });
  const a = Promise.allSettled([createRenewalJournal(adapter(first, true)).claim(base)]);
  let b: typeof a | undefined;
  let observing = true;
  let lockWait: Promise<string> | undefined;
  try {
    assert.equal(
      await Promise.race([
        firstRead.promise.then(() => "read"),
        deadline.promise.then(() => "timeout"),
      ]),
      "read",
    );
    b = Promise.allSettled([createRenewalJournal(adapter(second, false)).claim(shifted)]);
    async function observeLock(): Promise<string> {
      if (!observing) return "stopped";
      const n =
        countSchema.parse(
          await observer.execute("SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits"),
        )[0][0]?.n ?? 0;
      if (n > 0) return "locked";
      await new Promise<void>((resolve) => setImmediate(resolve));
      return observeLock();
    }
    lockWait = observeLock();
    const overlap = await Promise.race([
      lockWait,
      secondRead.promise.then(() => "read"),
      deadline.promise.then(() => "timeout"),
    ]);
    assert.equal(overlap, withMutex ? "locked" : "read");
    release.resolve();
    const outcomes = [...(await a), ...(await b)];
    return outcomes.map((row) => {
      assert.ok(row.status === "fulfilled");
      return row.value;
    });
  } finally {
    release.resolve();
    observing = false;
    clearTimeout(timer);
    await a;
    await b;
    await lockWait;
    await observer.end();
  }
}
void test("forced-overlap control without the mutex admits both different periods", async () => {
  const base = {
    subscriptionId: "sub_synthetic_no_mutex_control",
    periodEnd: Date.parse("2026-11-01T05:30:00Z") / 1000,
  };
  assert.deepEqual(
    await forcedOverlap(
      base,
      { ...base, periodEnd: Date.parse("2026-11-03T06:30:00Z") / 1000 },
      false,
    ),
    [true, true],
  );
});
void test("real concurrent shifted-period claims serialize across the Chicago DST horizon", async () => {
  const base = {
    subscriptionId: "sub_synthetic_shift",
    periodEnd: Date.parse("2026-11-01T05:30:00Z") / 1000,
  };
  const shifted = { ...base, periodEnd: Date.parse("2026-11-03T06:30:00Z") / 1000 };
  const claims = await forcedOverlap(base, shifted, true);
  assert.equal(claims.filter(Boolean).length, 1);
  const winner = claims[0] ? base : shifted;
  const loser = claims[0] ? shifted : base;
  await journal.complete(winner, "sent");
  assert.equal(await peer.claim(loser), false);
  assert.equal(await peer.nearby(loser), "sent");
  assert.equal(await peer.claim({ ...base, periodEnd: base.periodEnd + 365 * 86400 }), true);
  const boundary = { ...base, subscriptionId: "sub_synthetic_calendar_boundary" };
  await journal.claim(boundary);
  await journal.complete(boundary, "ambiguous");
  assert.equal(await peer.claim({ ...boundary, periodEnd: shifted.periodEnd }), false);
  // Three calendar dates away is outside the horizon, even below 72 elapsed hours.
  assert.equal(
    await peer.claim({ ...boundary, periodEnd: Date.parse("2026-11-04T06:00:00Z") / 1000 }),
    true,
  );
});
void test("the second operator DDL statement can be repeated without changing claim rows", async () => {
  const ddl = await readFile(
    new URL("./migrations/0001-renewal-notice-claim.sql", import.meta.url),
    "utf8",
  );
  const statement = ddl
    .split(/;\s*\n/)
    .find((sql) => sql.includes("CREATE TABLE IF NOT EXISTS RenewalNoticeClaim"));
  assert.ok(statement);
  const key = { subscriptionId: "sub_synthetic_concurrent", periodEnd: 1_800_000_000 };
  assert.equal(await journal.state(key), "sent");
  await first.execute(statement);
  assert.equal(await peer.state(key), "sent");
});
void test("real journal backlog masks identifiers, retains old claims and never reclaims clear rejections", async () => {
  const old = { subscriptionId: "sub_synthetic_oldclaim", periodEnd: 100 };
  const rejected = { subscriptionId: "sub_synthetic_rejected", periodEnd: 101 };
  await journal.claim(old);
  await journal.claim(rejected);
  await journal.complete(rejected, "rejected");
  assert.equal(await peer.claim(rejected), false);
  assert.equal(await peer.state(rejected), "rejected");
  const backlog = await peer.unresolved();
  assert.ok(
    backlog.some((row) => row.suffix === old.subscriptionId.slice(-8) && row.state === "claimed"),
  );
  assert.ok(!backlog.some((row) => row.suffix === rejected.subscriptionId.slice(-8)));
  assert.ok(backlog.every((row) => row.suffix.length <= 8));
});
void test("real MySQL receipt failure and unknown provider result never reclaim a committed claim", async () => {
  const created = 100,
    periodEnd = Date.parse("2026-03-08T06:00:00Z") / 1000;
  const planned = {
    subscriptionId: "sub_synthetic_ambiguous",
    customerId: "cus_synthetic",
    periodEnd,
    created,
  };
  let sends = 0;
  const deps: RenewalDeps = {
    enabled: () => true,
    subscriptions: async () => [],
    retrieveSubscription: async (id) => ({
      id,
      customer: planned.customerId,
      created,
      status: "active",
      cancel_at_period_end: false,
      current_period_end: periodEnd,
      metadata: {},
      items: {
        data: [
          {
            price: {
              id: "price_synthetic",
              product: "prod_synthetic",
              recurring: { interval: "year", interval_count: 1 },
            },
          },
        ],
      },
    }),
    retrieveCustomer: async () => ({ id: planned.customerId }),
    recipient: async () => ({
      userId: "synthetic",
      legacyUserId: "7",
      email: "owner@example.invalid",
      firstName: null,
    }),
    journal,
    confirmBlockListReadable: async () => {},
    catalogue: { products: ["prod_synthetic"], prices: [] },
    send: async () => {
      sends++;
      throw new Error("synthetic provider timeout");
    },
    log: () => {},
  };
  assert.equal(await attemptRenewal(deps, planned, "2026-02-21", false), "ambiguous");
  assert.equal(
    await attemptRenewal({ ...deps, journal: peer }, planned, "2026-02-21", false),
    "ambiguous",
  );
  assert.equal(sends, 1);
  assert.equal(await peer.state(planned), "ambiguous");
  const crash = { ...planned, subscriptionId: "sub_synthetic_crash" };
  assert.equal(await journal.claim(crash), true);
  assert.equal(await peer.state(crash), "claimed");
  assert.equal(await attemptRenewal(deps, crash, "2026-02-21", false), "stuck-claimed");
  assert.equal(sends, 1);
  const count = countSchema.parse(
    await first.execute(
      "SELECT COUNT(*) AS n FROM RenewalNoticeClaim WHERE subscriptionId IN (?, ?)",
      [planned.subscriptionId, crash.subscriptionId],
    ),
  )[0][0]?.n;
  assert.equal(count, 2);
  const receiptFailure = { ...planned, subscriptionId: "sub_synthetic_receipt" };
  const badJournal = {
    ...journal,
    complete: async () => {
      await first.execute("UPDATE RenewalMissingFixture SET state = 'sent'");
    },
  };
  assert.equal(
    await attemptRenewal(
      {
        ...deps,
        journal: badJournal,
        send: async () => {
          sends++;
          return { status: "sent" };
        },
      },
      receiptFailure,
      "2026-02-21",
      false,
    ),
    "ambiguous",
  );
  assert.equal(await peer.state(receiptFailure), "claimed");
  assert.equal(await attemptRenewal(deps, receiptFailure, "2026-02-21", false), "stuck-claimed");
  assert.equal(sends, 2);
});
void test("real imported scoped owner query excludes seat users and refuses conflicting owner evidence", async () => {
  await first.execute("INSERT INTO GrantSubscriptionMap VALUES ('sub_synthetic_owner','17')");
  await first.execute(
    "INSERT INTO egghead_Entitlement VALUES ('grant_synthetic','17','rails_account_subscription','egghead_all_access_subscription',NULL,NULL,NULL,'org_synthetic')",
  );
  await first.execute(
    "INSERT INTO egghead_User VALUES ('owner','owner@example.invalid','Owner Person',?), ('seat','seat@example.invalid','Seat Person',?)",
    [JSON.stringify({ legacyRailsUserId: "7" }), JSON.stringify({ legacyRailsUserId: "8" })],
  );
  await first.execute(
    "INSERT INTO egghead_OrganizationMembership VALUES ('owner_membership','org_synthetic','owner',?), ('seat_membership','org_synthetic','seat',?)",
    [
      JSON.stringify({ legacyRailsUserId: "7", hasAccountOwnerRole: true }),
      JSON.stringify({ legacyRailsUserId: "8", hasAccountOwnerRole: false }),
    ],
  );
  // The import also created a legacy Subscription projection with NO native owner.
  // Its merchant customer user may be a seat, never owner evidence.
  await first.execute(
    "INSERT INTO egghead_MerchantCustomer VALUES ('merchant_customer','cus_synthetic','seat')",
  );
  await first.execute(
    "INSERT INTO egghead_MerchantSubscription VALUES ('merchant_sub','sub_synthetic_owner','merchant_customer')",
  );
  await first.execute(
    "INSERT INTO egghead_Subscription VALUES ('legacy_projection','merchant_sub',?)",
    [JSON.stringify({ source: "rails_account_subscription" })],
  );
  assert.equal(
    (await renewalRecipient(first, "sub_synthetic_owner", "cus_synthetic"))?.userId,
    "owner",
  );
  await first.execute(
    "UPDATE egghead_OrganizationMembership SET fields = ? WHERE id = 'seat_membership'",
    [JSON.stringify({ legacyRailsUserId: "8", hasAccountOwnerRole: true })],
  );
  assert.equal(await renewalRecipient(first, "sub_synthetic_owner", "cus_synthetic"), null);
});
