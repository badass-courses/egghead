import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import mysql from "mysql2/promise";
import { z } from "zod";
import { createMysqlGrantStore, grantDatabaseOptions, type GrantConnection } from "./mysql-store";
import type { GrantReceipt } from "./store";
import { dispatchGrantEvent, handleGrantRequest } from "./handler";
import { catchUpGrantEvents } from "./catch-up";
import { createTeamPeriodReader, type TeamPeriodEvidence } from "./team-period";
import { ACCESS_ENTITLEMENT_ROWS_SQL } from "../../access/evaluate";
import { mapInOrder } from "./in-order";
import { reconcileParkedGrant, StripeEventExpired } from "./reconcile-parked";
import type { ShadowStripeReader } from "../shadow/stripe-reader";
import {
  verifyGrantSchema,
  GrantSchemaMissing,
  GRANT_SCHEMA_QUERY,
  GRANT_SCHEMA_TABLES_QUERY,
} from "./schema";

// Explicit-only Node suite, not a skipped Vitest test. Fresh local *_test DB:
// pnpm exec tsx --test apps/web/src/subscriptions/grants/mysql.integration.ts
const testDatabaseUrl = process.env["GRANT_MYSQL_TEST_URL"];
const database = process.env["GRANT_MYSQL_TEST_DATABASE"];
if (!testDatabaseUrl || !database)
  throw new Error("Explicit fresh local MySQL test database required");
const url = new URL(testDatabaseUrl);
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !database.endsWith("_test"))
  throw new Error("Integration database must be local *_test");
const options = grantDatabaseOptions(testDatabaseUrl, decodeURIComponent(url.username), database);
const now = Math.floor(Date.now() / 1000),
  end = now + 3600;
let keeper: mysql.Connection | undefined;
function db() {
  if (!keeper) throw new Error("Integration not initialized");
  return keeper;
}
function unresolved(): void {
  throw new Error("Deferred not initialized");
}
function deferred() {
  let resolve: () => void = unresolved;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}
const receipt = (eventId: string): GrantReceipt => ({
  eventId,
  observedAt: now * 1000,
  projectionReason: "rails-owner",
  terminalZeroSeatSubscriptions: [],
  outcomes: [],
  skippedSubscriptions: 0,
  ownershipSkips: 0,
  tenantMetadataConflicts: 0,
  unresolvedDeletedCustomers: 0,
});
async function scalar(sql: string, values: string[] = []) {
  const [rows] = await db().execute(sql, values);
  return z.array(z.object({ n: z.coerce.number() })).parse(rows)[0]?.n;
}
function connection(
  onLock?: () => void,
  onMappingLock?: (phase: "attempt" | "held") => void | Promise<void>,
  afterDiscovery?: () => void | Promise<void>,
): () => Promise<GrantConnection> {
  return async () => {
    const sql = await mysql.createConnection(options);
    await sql.execute("SET SESSION innodb_lock_wait_timeout = 1");
    const lifecycle: { phase: "outside" | "transaction" } = { phase: "outside" };
    return {
      execute: async (statement, values) => {
        if (statement.includes("FOR UPDATE") && statement.includes("FROM egghead_Entitlement"))
          onLock?.();
        const mappingLock =
          statement.includes("WHERE id = ? FOR UPDATE") &&
          statement.includes("FROM egghead_MerchantCustomer");
        if (mappingLock) await onMappingLock?.("attempt");
        const result = await sql.execute(statement, values);
        if (mappingLock) await onMappingLock?.("held");
        if (
          lifecycle.phase === "transaction" &&
          statement.includes("FROM egghead_MerchantCustomer") &&
          statement.includes("WHERE identifier IN") &&
          !statement.includes("FOR UPDATE")
        )
          await afterDiscovery?.();
        return result;
      },
      beginTransaction: async () => {
        await sql.beginTransaction();
        lifecycle.phase = "transaction";
      },
      commit: async () => {
        await sql.commit();
        lifecycle.phase = "outside";
      },
      rollback: async () => {
        await sql.rollback();
        lifecycle.phase = "outside";
      },
      end: () => sql.end(),
    };
  };
}
function store(
  onLock?: () => void,
  onMappingLock?: (phase: "attempt" | "held") => void | Promise<void>,
  afterDiscovery?: () => void | Promise<void>,
) {
  return createMysqlGrantStore(
    testDatabaseUrl ?? "",
    decodeURIComponent(url.username),
    database ?? "",
    connection(onLock, onMappingLock, afterDiscovery),
  );
}
before(async () => {
  keeper = await mysql.createConnection(options);
  // No IF NOT EXISTS: refuse to take over any pre-existing tables or work.
  await db().execute(
    "CREATE TABLE egghead_Entitlement (id VARCHAR(191) PRIMARY KEY, sourceType VARCHAR(191), sourceId VARCHAR(191), entitlementType VARCHAR(191), userId VARCHAR(191), organizationId VARCHAR(191), organizationMembershipId VARCHAR(191), expiresAt DATETIME(3), deletedAt DATETIME(3), updatedAt DATETIME(3), metadata JSON, KEY source_idx (sourceType, sourceId)) ENGINE=InnoDB",
  );
  await db().execute(
    "CREATE TABLE egghead_OrganizationMembership (id VARCHAR(191) PRIMARY KEY, userId VARCHAR(191), organizationId VARCHAR(191), fields JSON) ENGINE=InnoDB",
  );
  const canonical = await readFile(
    new URL("../../../../builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
    "utf8",
  );
  await mapInOrder(["egghead_User", "egghead_MerchantCustomer"], async (table) => {
    const statement = canonical
      .split(";")
      .find((part) => part.includes(`CREATE TABLE \`${table}\``));
    if (!statement) throw new Error("Canonical customer schema missing");
    await db().execute(statement);
  });
  await mapInOrder(
    ["0001-imported-grant-mirror.sql", "0002-parked-resolution.sql"],
    async (file) => {
      const ddl = await readFile(new URL(`./migrations/${file}`, import.meta.url), "utf8");
      await mapInOrder(
        ddl
          .split("\n")
          .filter((line) => !line.trimStart().startsWith("--"))
          .join("\n")
          .split(";")
          .filter((part) => part.includes("CREATE TABLE")),
        (statement) => db().execute(statement),
      );
    },
  );
});
after(async () => {
  await keeper?.end();
});
beforeEach(async () => {
  // Every table below was created by this suite in the fresh dedicated DB.
  await mapInOrder(
    [
      "GrantEventResolution",
      "GrantEventParked",
      "GrantEventReceipt",
      "GrantEventClaim",
      "GrantSubscriptionMap",
      "egghead_Entitlement",
      "egghead_OrganizationMembership",
      "egghead_MerchantCustomer",
      "egghead_User",
    ],
    (table) => db().execute(`DELETE FROM ${table}`),
  );
  await db().execute(
    "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
    ["sub_synthetic", "7"],
  );
  await db().execute(
    "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,userId,expiresAt,metadata) VALUES (?,?,?,?,?,FROM_UNIXTIME(?),?)",
    [
      "grant_synthetic",
      "rails_account_subscription",
      "7",
      "egghead_all_access_subscription",
      "user_synthetic",
      now,
      "{}",
    ],
  );
});

void test(
  "real SQL claim, mapping, locked UTC date update, receipt and concurrent duplicate",
  { timeout: 10000 },
  async () => {
    const entered = deferred(),
      release = deferred();
    const first = store().process("evt_duplicate", async (tx) => {
      assert.deepEqual(await tx.mappings("sub_synthetic"), ["7"]);
      const row = (await tx.lockGrants(["7"])).get("7")?.[0];
      assert.ok(row);
      assert.equal(row.expiresAt, now);
      entered.resolve();
      await release.promise;
      await tx.update(row, end);
      return receipt("evt_duplicate");
    });
    await entered.promise;
    const second = store().process("evt_duplicate", async () => {
      throw new Error("Duplicate executed work");
    });
    release.resolve();
    assert.deepEqual(
      (await Promise.all([first, second])).map((result) => result.status).toSorted(),
      ["complete", "duplicate"],
    );
    assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim"), 1);
    assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt"), 1);
    assert.equal(
      await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
      end,
    );
  },
);
void test(
  "two events on one real row observe the previous commit after their lock",
  { timeout: 10000 },
  async () => {
    const locked = deferred(),
      release = deferred(),
      attempting = deferred();
    const first = store().process("evt_first", async (tx) => {
      const row = (await tx.lockGrants(["7"])).get("7")?.[0];
      assert.ok(row);
      locked.resolve();
      await release.promise;
      await tx.update(row, end);
      return receipt("evt_first");
    });
    await locked.promise;
    const second = store(() => attempting.resolve()).process("evt_second", async (tx) => {
      const row = (await tx.lockGrants(["7"])).get("7")?.[0];
      assert.ok(row);
      assert.equal(row.expiresAt, end);
      await tx.update(row, now);
      return receipt("evt_second");
    });
    await attempting.promise;
    release.resolve();
    await Promise.all([first, second]);
    assert.equal(
      await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
      now,
    );
    assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt"), 2);
  },
);
void test("throw after a real UPDATE rolls back dates, claim and receipt; retry succeeds", async () => {
  await assert.rejects(
    store().process("evt_rollback", async (tx) => {
      const row = (await tx.lockGrants(["7"])).get("7")?.[0];
      assert.ok(row);
      await tx.update(row, end);
      throw new Error("Injected after update");
    }),
  );
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    now,
  );
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim"), 0);
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt"), 0);
  assert.equal(
    (await store().process("evt_rollback", async () => receipt("evt_rollback"))).status,
    "complete",
  );
});
const stripe: ShadowStripeReader = {
  retrieve: async (resource) =>
    resource === "subscriptions"
      ? {
          id: "sub_synthetic",
          customer: "cus_synthetic",
          status: "active",
          current_period_end: end,
          current_period_start: now - 100,
          cancel_at_period_end: false,
          latest_invoice: "in_synthetic",
          items: {
            data: [{ quantity: 1, price: { id: "price_synthetic", product: "prod_synthetic" } }],
          },
        }
      : resource === "invoices"
        ? {
            id: "in_synthetic",
            subscription: "sub_synthetic",
            paid: true,
            status: "paid",
            lines: {
              data: [
                {
                  type: "subscription",
                  subscription: "sub_synthetic",
                  period: { start: now - 1, end },
                },
              ],
            },
          }
        : { id: "cus_synthetic", metadata: {} },
  subscriptions: async () => [],
  events: async function* () {
    yield {
      id: "evt_catchup",
      created: now,
      type: "customer.subscription.updated",
      data: { object: { id: "sub_synthetic" } },
    };
  },
};
const catalogue = { products: ["prod_synthetic"], prices: ["price_synthetic"] };
void test("erased financial customer parks durably with no access write; duplicate remains parked", async () => {
  await db().execute("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
    "erased",
    "erased@users.invalid",
  ]);
  await db().execute(
    "INSERT INTO egghead_MerchantCustomer (id, identifier, userId, merchantAccountId) VALUES (?, ?, ?, ?)",
    ["mc_synthetic", "cus_synthetic", "erased", "ma_synthetic"],
  );
  const input = {
    id: "evt_erased",
    created: now,
    type: "customer.subscription.updated",
    data: { object: { id: "sub_synthetic" } },
  };
  const dependencies = {
    store: store(),
    stripe,
    catalogue,
    erasureSupportKey: "synthetic_key",
    log: () => {},
  };
  const first = await dispatchGrantEvent(input, dependencies, now * 1000);
  assert.equal(first.status, "complete");
  if (first.status !== "complete") throw new Error("Missing parked receipt");
  assert.equal(first.receipt.parked?.code, "erasure_parked_paid_order");
  assert.match(first.receipt.parked?.customerRef ?? "", /^[a-f0-9]{24}$/);
  assert.deepEqual(first.receipt.outcomes, []);
  assert.equal(
    await scalar(
      "SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement WHERE id = ?",
      ["grant_synthetic"],
    ),
    now,
  );
  assert.equal(
    await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim WHERE stripeEventId = ?", [input.id]),
    1,
  );
  assert.equal(
    await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt WHERE stripeEventId = ?", [input.id]),
    1,
  );
  assert.deepEqual(await dispatchGrantEvent(input, dependencies, now * 1000), {
    status: "duplicate",
    parked: first.receipt.parked,
  });
  // An erased customer's grants may already be deleted. Absence is not a skip.
  await db().execute("DELETE FROM egghead_Entitlement WHERE id = ?", ["grant_synthetic"]);
  const noRows = await dispatchGrantEvent(
    { ...input, id: "evt_erased_no_rows" },
    dependencies,
    now * 1000,
  );
  assert.equal(noRows.status, "complete");
  assert.ok(noRows.status === "complete" && noRows.receipt.parked);
});
void test(
  "real lock wait failure yields HTTP 503 with no partial claim or receipt",
  { timeout: 10000 },
  async () => {
    const locker = await mysql.createConnection(options);
    await locker.beginTransaction();
    await locker.execute("SELECT id FROM egghead_Entitlement FOR UPDATE");
    try {
      const body = JSON.stringify({
        id: "evt_timeout",
        created: now,
        type: "customer.subscription.updated",
        data: { object: { id: "sub_synthetic" } },
      });
      const signature = createHmac("sha256", "synthetic").update(`${now}.${body}`).digest("hex");
      const request = new Request("https://synthetic.invalid", {
        method: "POST",
        body,
        headers: { "stripe-signature": `t=${now},v1=${signature}` },
      });
      const response = await handleGrantRequest(
        request,
        "synthetic",
        () => ({
          store: store(),
          stripe,
          catalogue,
          erasureSupportKey: "synthetic_key",
          log: () => {},
        }),
        now * 1000,
        true,
      );
      assert.equal(response.status, 503);
    } finally {
      await locker.rollback();
      await locker.end();
    }
    assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim"), 0);
    assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt"), 0);
  },
);
async function seedNonOwner(grantId: string, userId = "user_synthetic", railsUserId = "17") {
  const membershipId = `member_${grantId}`;
  await db().execute(
    "INSERT INTO egghead_OrganizationMembership (id,userId,organizationId,fields) VALUES (?,?,?,?)",
    [
      membershipId,
      userId,
      "org_synthetic",
      JSON.stringify({
        legacyRailsUserId: railsUserId,
        legacyRailsAccountId: "23",
        hasAccountOwnerRole: false,
        hasAccountMemberRole: true,
      }),
    ],
  );
  await db().execute(
    "UPDATE egghead_Entitlement SET userId = ?, organizationId = ?, organizationMembershipId = ?, metadata = ? WHERE id = ?",
    [
      userId,
      "org_synthetic",
      membershipId,
      JSON.stringify({ railsUserId, railsAccountId: "23" }),
      grantId,
    ],
  );
}

void test("team zero-quantity renewal updates only eligible source members and org, never creates seats", async () => {
  await db().execute(
    "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,userId,organizationId,expiresAt,metadata) VALUES (?,?,?,?,?,?,FROM_UNIXTIME(?),?)",
    [
      "org_synthetic",
      "rails_account_subscription",
      "7",
      "egghead_all_access_subscription",
      null,
      "org_synthetic",
      now,
      "{}",
    ],
  );
  await mapInOrder(
    [
      { id: "old_synthetic", source: "7", expiry: now - 1001 },
      { id: "other_source_synthetic", source: "8", expiry: now },
    ],
    (row) =>
      db().execute(
        "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,userId,expiresAt,metadata) VALUES (?,?,?,?,?,FROM_UNIXTIME(?),?)",
        [
          row.id,
          "rails_account_subscription",
          row.source,
          "egghead_all_access_subscription",
          "user_synthetic",
          row.expiry,
          "{}",
        ],
      ),
  );
  const teamStripe: ShadowStripeReader = {
    ...stripe,
    retrieve: async (resource, id) => {
      const raw = await stripe.retrieve(resource, id);
      if (resource !== "subscriptions") return raw;
      return {
        ...z.object({}).passthrough().parse(raw),
        items: {
          data: [{ quantity: 0, price: { id: "price_synthetic", product: "prod_synthetic" } }],
        },
      };
    },
  };
  await seedNonOwner("grant_synthetic");
  await seedNonOwner("old_synthetic", "user_old_synthetic", "18");
  const result = await dispatchGrantEvent(
    {
      id: "evt_team_zero",
      created: now,
      type: "invoice.paid",
      data: { object: { id: "in_synthetic", subscription: "sub_synthetic" } },
    },
    {
      erasureSupportKey: "synthetic_key",
      store: store(),
      stripe: teamStripe,
      catalogue,
      log: () => {},
      readTeamPeriod: async () => ({ kind: "proved", previousPeriodStart: now - 1000 }),
    },
    now * 1000,
  );
  assert.equal(result.status, "complete");
  assert.equal(
    await scalar(
      "SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement WHERE id = ?",
      ["grant_synthetic"],
    ),
    end,
  );
  assert.equal(
    await scalar(
      "SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement WHERE id = ?",
      ["org_synthetic"],
    ),
    end,
  );
  assert.equal(
    await scalar(
      "SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement WHERE id = ?",
      ["old_synthetic"],
    ),
    now - 1001,
  );
  assert.equal(
    await scalar(
      "SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement WHERE id = ?",
      ["other_source_synthetic"],
    ),
    now,
  );
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM egghead_Entitlement"), 4);
  // The age cutoff protects this row's expiry, not membership authorization:
  // the real reader still grants this role holder through the renewed org.
  const [covered] = await db().execute(ACCESS_ENTITLEMENT_ROWS_SQL, [
    "user_old_synthetic",
    "user_old_synthetic",
    "user_old_synthetic",
  ]);
  assert.ok(
    z
      .array(z.object({ entitlementType: z.string() }))
      .parse(covered)
      .some((row) => row.entitlementType === "egghead_all_access_subscription"),
  );
  await db().execute(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountMemberRole', false) WHERE id = ?",
    ["member_old_synthetic"],
  );
  const [removed] = await db().execute(ACCESS_ENTITLEMENT_ROWS_SQL, [
    "user_old_synthetic",
    "user_old_synthetic",
    "user_old_synthetic",
  ]);
  assert.equal(z.array(z.unknown()).parse(removed).length, 0);
});
void test("team lineage preflight failure creates no transaction claim or date write", async () => {
  await seedNonOwner("grant_synthetic");
  const teamStripe: ShadowStripeReader = {
    ...stripe,
    retrieve: async (resource, id) => {
      const raw = await stripe.retrieve(resource, id);
      if (resource !== "subscriptions") return raw;
      return {
        ...z.object({}).passthrough().parse(raw),
        items: {
          data: [{ quantity: 2, price: { id: "price_synthetic", product: "prod_synthetic" } }],
        },
      };
    },
  };
  await assert.rejects(() =>
    dispatchGrantEvent(
      {
        id: "evt_team_failed_lineage",
        created: now,
        type: "invoice.paid",
        data: { object: { id: "in_synthetic", subscription: "sub_synthetic" } },
      },
      {
        erasureSupportKey: "synthetic_key",
        store: store(),
        stripe: teamStripe,
        catalogue,
        log: () => {},
        readTeamPeriod: async () => {
          throw new Error("Synthetic provider failure");
        },
      },
      now * 1000,
    ),
  );
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim"), 0);
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt"), 0);
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    now,
  );
});
void test(
  "a renewal that waited for a new member's grant also sees the membership that came with it",
  { timeout: 10000 },
  async () => {
    await seedNonOwner("grant_synthetic");
    const importer = await mysql.createConnection(options),
      attempting = deferred();
    await importer.beginTransaction();
    await importer.execute("SELECT id FROM egghead_Entitlement WHERE sourceId = ? FOR UPDATE", [
      "7",
    ]);
    const running = dispatchGrantEvent(
      {
        id: "evt_new_member",
        created: now,
        type: "invoice.paid",
        data: { object: { id: "in_synthetic", subscription: "sub_synthetic" } },
      },
      {
        erasureSupportKey: "synthetic_key",
        store: store(() => attempting.resolve()),
        stripe: {
          ...stripe,
          retrieve: async (resource, id) => {
            const raw = await stripe.retrieve(resource, id);
            if (resource !== "subscriptions") return raw;
            return {
              ...z.object({}).passthrough().parse(raw),
              items: {
                data: [
                  { quantity: 2, price: { id: "price_synthetic", product: "prod_synthetic" } },
                ],
              },
            };
          },
        },
        catalogue,
        log: () => {},
        // The owner is extended without this proof, anybody else on the team isn't.
        readTeamPeriod: async () => ({ kind: "refused", reason: "team_period_lineage_missing" }),
      },
      now * 1000,
    );
    try {
      // The writer has read the map by now, so its snapshot is older than these rows.
      await Promise.race([
        attempting.promise,
        running.then(() => {
          throw new Error("Delivery completed before the grant lock");
        }),
      ]);
      await importer.execute(
        "INSERT INTO egghead_OrganizationMembership (id,userId,organizationId,fields) VALUES (?,?,?,?)",
        [
          "member_new",
          "user_new",
          "org_synthetic",
          JSON.stringify({
            legacyRailsUserId: "19",
            legacyRailsAccountId: "23",
            hasAccountOwnerRole: true,
          }),
        ],
      );
      // The second row names a membership that doesn't exist: still no reason to fail.
      await mapInOrder(
        [
          { id: "grant_synthetic_new", userId: "user_new", member: "member_new" },
          { id: "grant_synthetic_none", userId: "user_none", member: "member_none" },
        ],
        (row) =>
          importer.execute(
            "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,userId,organizationId,organizationMembershipId,expiresAt,metadata) VALUES (?,?,?,?,?,?,?,FROM_UNIXTIME(?),?)",
            [
              row.id,
              "rails_account_subscription",
              "7",
              "egghead_all_access_subscription",
              row.userId,
              "org_synthetic",
              row.member,
              now,
              JSON.stringify({ railsUserId: "19", railsAccountId: "23" }),
            ],
          ),
      );
      await importer.commit();
      const result = await running;
      assert.ok(result.status === "complete");
      assert.deepEqual(
        result.receipt.outcomes.map((row) => [row.grantId, row.payerEvidence, row.reason]),
        [
          ["grant_synthetic", "not-owner", "team_period_lineage_missing"],
          ["grant_synthetic_new", "owner", "paid_extension"],
          ["grant_synthetic_none", "unknown", "team_period_lineage_missing"],
        ],
      );
      assert.equal(
        await scalar(
          "SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement WHERE id = ?",
          ["grant_synthetic_new"],
        ),
        end,
      );
    } finally {
      await importer.rollback();
      await importer.end();
    }
  },
);
/** A paid renewal, of a two-seat team by default. Stripe may not prove its previous period. */
function teamRenewal(
  id: string,
  provesPeriod: boolean,
  grants: ReturnType<typeof store>,
  seats = 2,
) {
  const event = {
    id,
    created: now,
    type: "invoice.paid",
    data: { object: { id: "in_synthetic", subscription: "sub_synthetic" } },
  };
  const deps = {
    erasureSupportKey: "synthetic_key",
    store: grants,
    stripe: {
      ...stripe,
      retrieve: async (resource: Parameters<ShadowStripeReader["retrieve"]>[0], ref: string) => {
        const raw = await stripe.retrieve(resource, ref);
        if (resource !== "subscriptions") return raw;
        return {
          ...z.object({}).passthrough().parse(raw),
          items: {
            data: [
              { quantity: seats, price: { id: "price_synthetic", product: "prod_synthetic" } },
            ],
          },
        };
      },
    },
    catalogue,
    log: () => {},
    readTeamPeriod: async (): Promise<TeamPeriodEvidence> =>
      provesPeriod
        ? { kind: "proved", previousPeriodStart: now - 1000 }
        : { kind: "refused", reason: "team_period_lineage_missing" },
  };
  return { event, deps };
}
type Seat = { userId: string; member: boolean; owner: boolean };
const seatFields = (seat: Seat) =>
  JSON.stringify({
    legacyRailsUserId: "19",
    legacyRailsAccountId: "23",
    hasAccountMemberRole: seat.member,
    hasAccountOwnerRole: seat.owner,
  });
const seated: Seat = { userId: "user_new", member: true, owner: true };
const staleSeats: {
  name: string;
  proved: boolean;
  before: Seat;
  after: Seat;
  /** The new grant's end; the previous period starts at `now - 1000`. */
  ends?: number;
  evidence: string;
}[] = [
  {
    name: "a member gets a seat, proved period",
    proved: true,
    before: { ...seated, member: false, owner: false },
    after: { ...seated, owner: false },
    evidence: "not-owner",
  },
  {
    name: "somebody becomes the owner, proved period",
    proved: true,
    before: { ...seated, member: false, owner: false },
    after: seated,
    evidence: "not-owner",
  },
  {
    name: "the owner is linked to another user, proved period",
    proved: true,
    before: { ...seated, userId: "user_before" },
    after: seated,
    evidence: "unknown",
  },
  {
    name: "the owner gets a seat, unproved period",
    proved: false,
    before: { ...seated, member: false },
    after: seated,
    evidence: "owner",
  },
  {
    name: "somebody becomes the owner, unproved period",
    proved: false,
    before: { ...seated, member: false, owner: false },
    after: seated,
    evidence: "owner",
  },
  {
    name: "the owner is linked to another user, unproved period",
    proved: false,
    before: { ...seated, userId: "user_before" },
    after: seated,
    evidence: "owner",
  },
  {
    name: "somebody whose grant ended before the proved period becomes the owner",
    proved: true,
    before: { ...seated, member: false, owner: false },
    after: seated,
    ends: now - 2000,
    evidence: "owner",
  },
  {
    name: "the owner, whose grant ended before the proved period, is linked to another user",
    proved: true,
    before: { ...seated, userId: "user_before" },
    after: seated,
    ends: now - 2000,
    evidence: "owner",
  },
];
for (const seat of staleSeats)
  void test(
    `a renewal that waited isn't misled by the membership from before: ${seat.name}`,
    { timeout: 10000 },
    async () => {
      await seedNonOwner("grant_synthetic");
      await db().execute(
        "INSERT INTO egghead_OrganizationMembership (id,userId,organizationId,fields) VALUES (?,?,?,?)",
        ["member_new", seat.before.userId, "org_synthetic", seatFields(seat.before)],
      );
      const importer = await mysql.createConnection(options),
        attempting = deferred();
      await importer.beginTransaction();
      await importer.execute("SELECT id FROM egghead_Entitlement WHERE sourceId = ? FOR UPDATE", [
        "7",
      ]);
      const { event, deps } = teamRenewal(
        "evt_stale_seat",
        seat.proved,
        store(() => attempting.resolve()),
      );
      const running = dispatchGrantEvent(event, deps, now * 1000);
      try {
        // The writer has read the map by now, so its snapshot has the old membership.
        await Promise.race([
          attempting.promise,
          running.then(() => {
            throw new Error("Delivery completed before the grant lock");
          }),
        ]);
        await importer.execute(
          "UPDATE egghead_OrganizationMembership SET userId = ?, fields = ? WHERE id = ?",
          [seat.after.userId, seatFields(seat.after), "member_new"],
        );
        await importer.execute(
          "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,userId,organizationId,organizationMembershipId,expiresAt,metadata) VALUES (?,?,?,?,?,?,?,FROM_UNIXTIME(?),?)",
          [
            "grant_synthetic_new",
            "rails_account_subscription",
            "7",
            "egghead_all_access_subscription",
            seat.after.userId,
            "org_synthetic",
            "member_new",
            seat.ends ?? now,
            JSON.stringify({ railsUserId: "19", railsAccountId: "23" }),
          ],
        );
        await importer.commit();
        const result = await running;
        assert.ok(result.status === "complete");
        assert.deepEqual(
          result.receipt.outcomes.map((row) => [row.grantId, row.payerEvidence, row.reason]),
          [
            [
              "grant_synthetic",
              "not-owner",
              seat.proved ? "paid_extension" : "team_period_lineage_missing",
            ],
            ["grant_synthetic_new", seat.evidence, "paid_extension"],
          ],
        );
        assert.equal(
          await scalar(
            "SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement WHERE id = ?",
            ["grant_synthetic_new"],
          ),
          end,
        );
      } finally {
        await importer.rollback();
        await importer.end();
      }
    },
  );
for (const left of [
  { name: "lapsed member of a team", seats: 2, proved: true, ends: now - 2000, change: "stays" },
  {
    name: "deleted membership on a one-seat plan",
    seats: 1,
    proved: false,
    ends: now,
    change: "deleted",
  },
  {
    name: "membership now of another user on a one-seat plan",
    seats: 1,
    proved: false,
    ends: now,
    change: "linked",
  },
])
  void test(
    `the second read extends nobody who isn't the owner: ${left.name}`,
    { timeout: 10000 },
    async () => {
      await seedNonOwner("grant_synthetic");
      await db().execute(
        "UPDATE egghead_Entitlement SET expiresAt = FROM_UNIXTIME(?) WHERE id = ?",
        [left.ends, "grant_synthetic"],
      );
      const importer = await mysql.createConnection(options),
        attempting = deferred();
      await importer.beginTransaction();
      await importer.execute("SELECT id FROM egghead_Entitlement WHERE sourceId = ? FOR UPDATE", [
        "7",
      ]);
      const { event, deps } = teamRenewal(
        "evt_not_the_owner",
        left.proved,
        store(() => attempting.resolve()),
        left.seats,
      );
      const running = dispatchGrantEvent(event, deps, now * 1000);
      try {
        await Promise.race([
          attempting.promise,
          running.then(() => {
            throw new Error("Delivery completed before the grant lock");
          }),
        ]);
        if (left.change === "deleted")
          await importer.execute("DELETE FROM egghead_OrganizationMembership WHERE id = ?", [
            "member_grant_synthetic",
          ]);
        if (left.change === "linked")
          await importer.execute(
            "UPDATE egghead_OrganizationMembership SET userId = ? WHERE id = ?",
            ["user_other", "member_grant_synthetic"],
          );
        await importer.commit();
        const result = await running;
        assert.ok(result.status === "complete");
        assert.deepEqual(
          result.receipt.outcomes.map((row) => [row.payerEvidence, row.reason, row.after]),
          [
            [
              "not-owner",
              left.proved ? "team_member_outside_previous_period" : "team_period_lineage_missing",
              left.ends,
            ],
          ],
        );
      } finally {
        await importer.rollback();
        await importer.end();
      }
    },
  );
void test("a proved renewal without a lapsed seat locks no membership", async () => {
  await seedNonOwner("grant_synthetic");
  const statements: string[] = [];
  const connect = connection();
  const watched = createMysqlGrantStore(
    testDatabaseUrl ?? "",
    decodeURIComponent(url.username),
    database ?? "",
    async () => {
      const sql = await connect();
      return {
        ...sql,
        execute: (statement, values) => {
          statements.push(statement);
          return sql.execute(statement, values);
        },
      };
    },
  );
  const { event, deps } = teamRenewal("evt_no_new_lock", true, watched);
  const result = await dispatchGrantEvent(event, deps, now * 1000);
  assert.ok(result.status === "complete");
  assert.deepEqual(
    result.receipt.outcomes.map((row) => row.reason),
    ["paid_extension"],
  );
  assert.ok(statements.some((sql) => sql.includes("FROM egghead_OrganizationMembership")));
  assert.deepEqual(
    statements.filter((sql) => sql.includes("FOR SHARE")),
    [],
  );
});
void test(
  "a deadlock with a team change rolls the event back; the next delivery extends the new owner",
  { timeout: 10000 },
  async () => {
    await seedNonOwner("grant_synthetic");
    const asking = deferred(),
      codes: string[] = [];
    const connect = connection();
    const deadlocking = createMysqlGrantStore(
      testDatabaseUrl ?? "",
      decodeURIComponent(url.username),
      database ?? "",
      async () => {
        const sql = await connect();
        return {
          ...sql,
          execute: async (statement, values) => {
            const pending = sql.execute(statement, values);
            if (statement.includes("FOR SHARE")) asking.resolve();
            try {
              return await pending;
            } catch (error) {
              codes.push(z.object({ code: z.string() }).parse(error).code);
              throw error;
            }
          },
        };
      },
    );
    const { event, deps } = teamRenewal("evt_deadlock", false, deadlocking);
    const body = JSON.stringify(event),
      secret = "synthetic",
      signature = createHmac("sha256", secret).update(`${now}.${body}`).digest("hex");
    const deliver = () =>
      handleGrantRequest(
        new Request("https://synthetic.invalid", {
          method: "POST",
          body,
          headers: { "stripe-signature": `t=${now},v1=${signature}` },
        }),
        secret,
        () => deps,
        now * 1000,
        true,
      );
    const change = await mysql.createConnection(options);
    try {
      // Memberships first, then grants, as a team change does. MySQL stops the side
      // that wrote less, so this one writes more than the event.
      await change.beginTransaction();
      await change.execute(
        "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountOwnerRole', TRUE) WHERE id = ?",
        ["member_grant_synthetic"],
      );
      await mapInOrder(
        Array.from({ length: 40 }, (_, index) => `member_other_${index}`),
        (id) =>
          change.execute(
            "INSERT INTO egghead_OrganizationMembership (id,userId,organizationId,fields) VALUES (?,?,?,?)",
            [id, `user_${id}`, "org_other", "{}"],
          ),
      );
      const delivery = deliver();
      await Promise.race([
        asking.promise,
        delivery.then(() => {
          throw new Error("Delivery completed without asking for the membership");
        }),
      ]);
      await change.execute("SELECT id FROM egghead_Entitlement WHERE sourceId = ? FOR UPDATE", [
        "7",
      ]);
      const response = await delivery;
      assert.equal(response.status, 503);
      assert.deepEqual(codes, ["ER_LOCK_DEADLOCK"]);
      await change.commit();
    } finally {
      await change.rollback();
      await change.end();
    }
    const grantEnd = () =>
      scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement WHERE id = ?", [
        "grant_synthetic",
      ]);
    assert.equal(await grantEnd(), now);
    await mapInOrder(
      ["GrantEventClaim", "GrantEventReceipt", "GrantEventParked", "GrantEventResolution"],
      async (table) => assert.equal(await scalar(`SELECT COUNT(*) AS n FROM ${table}`), 0),
    );
    assert.equal((await deliver()).status, 200);
    assert.equal(await grantEnd(), end);
  },
);
void test("failure after real transactional work rolls back claim and changed dates", async () => {
  let rollbacks = 0;
  const connect = connection();
  const real = createMysqlGrantStore(
    testDatabaseUrl ?? "",
    decodeURIComponent(url.username),
    database ?? "",
    async () => {
      const sql = await connect();
      return {
        ...sql,
        rollback: async () => {
          rollbacks++;
          await sql.rollback();
        },
      };
    },
  );
  await assert.rejects(() =>
    dispatchGrantEvent(
      {
        id: "evt_inside_failed",
        created: now,
        type: "invoice.paid",
        data: { object: { id: "in_synthetic", subscription: "sub_synthetic" } },
      },
      {
        erasureSupportKey: "synthetic_key",
        store: {
          parkingHealth: real.parkingHealth.bind(real),
          configurationPending: real.configurationPending.bind(real),
          inspectParked: real.inspectParked.bind(real),
          unresolvedParkedCount: real.unresolvedParkedCount.bind(real),
          process: (id, work, prepare) =>
            real.process(
              id,
              async (transaction) => {
                const result = await work(transaction);
                assert.ok(
                  result.outcomes.some(
                    (row) => row.reason === "paid_extension" && row.after === end,
                  ),
                );
                throw new Error("Synthetic failure after real expiry update");
              },
              prepare,
            ),
        },
        stripe,
        catalogue,
        log: () => {},
      },
      now * 1000,
    ),
  );
  assert.equal(rollbacks, 1);
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim"), 0);
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt"), 0);
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    now,
  );
});
void test(
  "largest observed team: 12 members plus org, one payer batch, lineage before transaction",
  { timeout: 10000 },
  async () => {
    const people = Array.from({ length: 12 }, (_, index) => ({
      id: index === 0 ? "grant_synthetic" : `large_member_${index}`,
      userId: `user_large_${index}`,
      railsUserId: String(100 + index),
      index,
    }));
    await mapInOrder(people, async (person) => {
      if (person.index > 0)
        await db().execute(
          "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,userId,expiresAt,metadata) VALUES (?,?,?,?,?,FROM_UNIXTIME(?),?)",
          [
            person.id,
            "rails_account_subscription",
            "7",
            "egghead_all_access_subscription",
            person.userId,
            now,
            "{}",
          ],
        );
      await seedNonOwner(person.id, person.userId, person.railsUserId);
    });
    await db().execute(
      "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,organizationId,expiresAt,metadata) VALUES (?,?,?,?,?,FROM_UNIXTIME(?),?)",
      [
        "large_org",
        "rails_account_subscription",
        "7",
        "egghead_all_access_subscription",
        "org_synthetic",
        now,
        "{}",
      ],
    );
    let lineageFinished = 0,
      began = 0,
      batches = 0;
    const readTeamPeriod = createTeamPeriodReader("synthetic", async () => {
      assert.equal(began, 0);
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      lineageFinished = Date.now();
      return Response.json({
        has_more: false,
        data: [
          {
            id: "in_prior_large",
            subscription: "sub_synthetic",
            status: "paid",
            paid: true,
            lines: {
              has_more: false,
              data: [
                {
                  type: "subscription",
                  subscription: "sub_synthetic",
                  proration: false,
                  period: { start: now - 1000, end: now - 100 },
                },
              ],
            },
          },
        ],
      });
    });
    const connect = async (): Promise<GrantConnection> => {
      const sql = await connection()();
      return {
        ...sql,
        beginTransaction: () => {
          assert.ok(lineageFinished > 0);
          began = Date.now();
          return sql.beginTransaction();
        },
        execute: (statement, values) => {
          if (statement.includes("FROM egghead_OrganizationMembership")) {
            batches++;
            assert.ok(statement.includes(" IN ("));
            assert.equal(values.length, 12);
          }
          return sql.execute(statement, values);
        },
      };
    };
    const result = await dispatchGrantEvent(
      {
        id: "evt_largest_team",
        type: "invoice.paid",
        created: now,
        data: { object: { id: "in_synthetic", subscription: "sub_synthetic" } },
      },
      {
        stripe,
        erasureSupportKey: "synthetic_key",
        store: createMysqlGrantStore(
          testDatabaseUrl ?? "",
          decodeURIComponent(url.username),
          database ?? "",
          connect,
        ),
        readTeamPeriod,
        catalogue,
        log: () => {},
      },
      now * 1000,
    );
    assert.equal(result.status, "complete");
    assert.equal(batches, 1);
    assert.ok(began >= lineageFinished);
    const lockedMs = Date.now() - began;
    assert.ok(lockedMs < 15000);
    assert.equal(
      await scalar(
        "SELECT COUNT(*) AS n FROM egghead_Entitlement WHERE expiresAt = FROM_UNIXTIME(?)",
        [String(end)],
      ),
      13,
    );
    console.info(
      JSON.stringify({
        name: "grant.largest_team.timing",
        members: 12,
        rows: 13,
        payerBatches: batches,
        lockedMs,
      }),
    );
  },
);
async function seedFinancialOwner(userId = "user_synthetic") {
  await db().execute("INSERT INTO egghead_User (id, email) VALUES (?, ?), (?, ?)", [
    "user_synthetic",
    "person@synthetic.invalid",
    "erased",
    "erased@users.invalid",
  ]);
  await db().execute(
    "INSERT INTO egghead_MerchantCustomer (id, identifier, userId, merchantAccountId) VALUES (?, ?, ?, ?)",
    ["mc_synthetic", "cus_synthetic", userId, "ma_synthetic"],
  );
}
const renewalEvent = {
  id: "evt_resolution",
  created: now,
  type: "customer.subscription.updated",
  data: { object: { id: "sub_synthetic" } },
};
void test(
  "mapping lock contention observes an erasure committed while waiting, not the preflight owner",
  { timeout: 10000 },
  async () => {
    await seedFinancialOwner();
    const blocker = await mysql.createConnection(options),
      attempting = deferred();
    await blocker.beginTransaction();
    await blocker.execute("SELECT id FROM egghead_MerchantCustomer WHERE id = ? FOR UPDATE", [
      "mc_synthetic",
    ]);
    await blocker.execute("UPDATE egghead_MerchantCustomer SET userId = ? WHERE id = ?", [
      "erased",
      "mc_synthetic",
    ]);
    const running = dispatchGrantEvent(
      renewalEvent,
      {
        store: store(undefined, (phase) => {
          if (phase === "attempt") attempting.resolve();
        }),
        stripe,
        catalogue,
        erasureSupportKey: "synthetic_key",
        log: () => {},
      },
      now * 1000,
    );
    try {
      await Promise.race([
        attempting.promise,
        running.then(() => {
          throw new Error("Delivery completed before mapping lock");
        }),
      ]);
      await blocker.commit();
      const result = await running;
      assert.ok(result.status === "complete" && result.receipt.parked);
      assert.equal(
        await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
        now,
      );
    } finally {
      await blocker.rollback();
      await blocker.end();
    }
  },
);
void test(
  "holding the mapping lock does not lock the login User row",
  { timeout: 10000 },
  async () => {
    await seedFinancialOwner();
    const held = deferred(),
      release = deferred();
    const running = dispatchGrantEvent(
      renewalEvent,
      {
        store: store(undefined, async (phase) => {
          if (phase === "held") {
            held.resolve();
            await release.promise;
          }
        }),
        stripe,
        catalogue,
        erasureSupportKey: "synthetic_key",
        log: () => {},
      },
      now * 1000,
    );
    const login = await mysql.createConnection(options);
    try {
      await login.execute("SET SESSION innodb_lock_wait_timeout = 1");
      await Promise.race([
        held.promise,
        running.then(() => {
          throw new Error("Delivery completed before held mapping barrier");
        }),
      ]);
      await login.execute("UPDATE egghead_User SET name = ? WHERE id = ?", [
        "Synthetic login",
        "user_synthetic",
      ]);
    } finally {
      release.resolve();
      await login.end();
    }
    assert.equal((await running).status, "complete");
  },
);
void test("resolution appends atomically, preserves parked bytes and claims, counts unresolved uniquely, and rolls back failed append", async () => {
  await seedFinancialOwner("erased");
  const originalStore = store(),
    dependencies = {
      store: originalStore,
      stripe,
      catalogue,
      erasureSupportKey: "synthetic_key",
      log: () => {},
    };
  await dispatchGrantEvent(renewalEvent, dependencies, now * 1000);
  await dispatchGrantEvent(renewalEvent, dependencies, now * 1000);
  assert.equal(await originalStore.unresolvedParkedCount(), 1);
  const original = JSON.stringify(
    (
      await db().execute("SELECT receipt FROM GrantEventReceipt WHERE stripeEventId = ?", [
        renewalEvent.id,
      ])
    )[0],
  );
  await assert.rejects(() =>
    dispatchGrantEvent(renewalEvent, dependencies, now * 1000, { operator: "desk" }),
  );
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventResolution"), 0);
  // Fixture-only simulation of a separately approved support repair.
  await db().execute("UPDATE egghead_MerchantCustomer SET userId = ? WHERE id = ?", [
    "user_synthetic",
    "mc_synthetic",
  ]);
  const connect = connection();
  const failing = createMysqlGrantStore(
    testDatabaseUrl ?? "",
    decodeURIComponent(url.username),
    database ?? "",
    async () => {
      const sql = await connect();
      return {
        ...sql,
        execute: async (statement, values) => {
          if (statement.includes("INTO GrantEventResolution"))
            throw new Error("Synthetic append failure");
          return sql.execute(statement, values);
        },
      };
    },
  );
  await assert.rejects(() =>
    dispatchGrantEvent(renewalEvent, { ...dependencies, store: failing }, now * 1000 + 1000, {
      operator: "desk",
    }),
  );
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    now,
  );
  assert.equal(await originalStore.unresolvedParkedCount(), 1);
  const results = await Promise.all([
    dispatchGrantEvent(renewalEvent, dependencies, now * 1000 + 1000, { operator: "desk" }),
    dispatchGrantEvent(renewalEvent, dependencies, now * 1000 + 1000, { operator: "desk" }),
  ]);
  assert.deepEqual(results.map((result) => result.status).toSorted(), ["complete", "duplicate"]);
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventResolution"), 1);
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim"), 1);
  assert.equal(await originalStore.unresolvedParkedCount(), 0);
  assert.equal(
    JSON.stringify(
      (
        await db().execute("SELECT receipt FROM GrantEventReceipt WHERE stripeEventId = ?", [
          renewalEvent.id,
        ])
      )[0],
    ),
    original,
  );
  assert.deepEqual((await originalStore.inspectParked(renewalEvent.id))?.resolution, {
    operator: "desk",
    resolvedAt: now * 1000 + 1000,
  });
  const storedRows = z
    .tuple([z.array(z.object({ json: z.string() })), z.unknown()])
    .parse(
      await db().execute(
        "SELECT CAST(receipt AS CHAR) AS json FROM GrantEventResolution WHERE stripeEventId = ?",
        [renewalEvent.id],
      ),
    );
  const encoded = storedRows[0][0]?.json;
  if (!encoded) throw new Error("Missing resolution JSON");
  const stored: unknown = JSON.parse(encoded);
  const safe = z
    .object({
      outcome: z.literal("applied"),
      evaluation: z
        .object({
          source: z.literal("event_get"),
          effect: z.literal("applied"),
          projectionReason: z.literal("rails-owner"),
        })
        .strict(),
      customerRef: z.string().regex(/^[a-f0-9]{24}$/),
      observedAt: z.number().int(),
      outcomes: z.array(
        z
          .object({ reason: z.literal("paid_extension"), before: z.number(), after: z.number() })
          .strict(),
      ),
    })
    .strict()
    .parse(stored);
  assert.equal(safe.outcomes.length, 1);
  for (const forbidden of [
    "@",
    "userId",
    "email",
    "beneficiary",
    "grantId",
    "subscriptionId",
    "evidenceInvoiceId",
    renewalEvent.id,
  ])
    assert.ok(!encoded.includes(forbidden));
  const ddl = await readFile(
    new URL("./migrations/0002-parked-resolution.sql", import.meta.url),
    "utf8",
  );
  // Idempotent/additive, executed individually without widening connection capabilities.
  await mapInOrder(
    ddl
      .split(";")
      .filter(
        (statement) => statement.includes("CREATE TABLE") || statement.includes("SELECT CASE"),
      ),
    (statement) => db().execute(statement),
  );
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventResolution"), 1);
});
async function parkedBytes() {
  return JSON.stringify(
    (
      await db().execute("SELECT receipt FROM GrantEventReceipt WHERE stripeEventId = ?", [
        renewalEvent.id,
      ])
    )[0],
  );
}
async function resolutionOutcome() {
  const [raw] = await db().execute(
    "SELECT JSON_UNQUOTE(JSON_EXTRACT(receipt, '$.outcome')) AS outcome FROM GrantEventResolution WHERE stripeEventId = ?",
    [renewalEvent.id],
  );
  return z.array(z.object({ outcome: z.enum(["applied", "noop", "expired"]) })).parse(raw)[0]
    ?.outcome;
}
void test("a discovered mapping's changed identifier is caught by primary-key locking", async () => {
  await seedFinancialOwner();
  let changed = 0;
  const sqlStore = store(undefined, undefined, async () => {
    changed++;
    await db().execute("UPDATE egghead_MerchantCustomer SET identifier = ? WHERE id = ?", [
      "cus_changed",
      "mc_synthetic",
    ]);
  });
  const dependencies = {
    store: sqlStore,
    stripe,
    catalogue,
    erasureSupportKey: "synthetic_key",
    log: () => {},
  };
  await assert.rejects(() => dispatchGrantEvent(renewalEvent, dependencies, now * 1000));
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt"), 0);
  await db().execute("UPDATE egghead_MerchantCustomer SET identifier = ? WHERE id = ?", [
    "cus_synthetic",
    "mc_synthetic",
  ]);
  const result = await dispatchGrantEvent(
    { ...renewalEvent, created: now - 3 * 86400 - 1 },
    dependencies,
    now * 1000,
  );
  assert.equal(changed, 2);
  assert.ok(result.status === "complete" && result.receipt.parked);
  assert.equal(result.receipt.parked.reason, "identity_drift");
  assert.equal(result.receipt.parked.code, "identity_drift");
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt)+0 AS n FROM egghead_Entitlement"),
    now,
  );
});
void test(
  "checkout can insert a missing MerchantCustomer while grant locks and fresh read are held",
  { timeout: 10000 },
  async () => {
    const entered = deferred(),
      release = deferred();
    let reads = 0;
    const gated: ShadowStripeReader = {
      ...stripe,
      retrieve: async (resource, id) => {
        if (resource === "subscriptions" && ++reads === 2) {
          entered.resolve();
          await release.promise;
        }
        return stripe.retrieve(resource, id);
      },
    };
    const running = dispatchGrantEvent(
      renewalEvent,
      {
        store: store(),
        stripe: gated,
        catalogue,
        erasureSupportKey: "synthetic_key",
        log: () => {},
      },
      now * 1000,
    );
    await entered.promise;
    const checkout = await mysql.createConnection(options);
    try {
      await checkout.execute("SET SESSION innodb_lock_wait_timeout = 1");
      // Await success with the grant transaction still held. The server timeout
      // fails this test if a gap lock blocks insertion; no scheduling race.
      await checkout.execute(
        "INSERT INTO egghead_MerchantCustomer (id,identifier,userId,merchantAccountId) VALUES (?,?,?,?)",
        ["mc_checkout", "cus_synthetic", "checkout_user", "ma_synthetic"],
      );
    } finally {
      release.resolve();
      await running;
      await checkout.end();
    }
  },
);
void test("a membership-scoped organisation grant parks when its membership user is the sentinel", async () => {
  await seedFinancialOwner();
  await db().execute(
    "INSERT INTO egghead_OrganizationMembership (id,userId,organizationId,fields) VALUES (?,?,?,?)",
    ["member_erased", "erased", "org_synthetic", "{}"],
  );
  await db().execute(
    "UPDATE egghead_Entitlement SET userId = NULL, organizationId = ?, organizationMembershipId = ?, metadata = ?",
    ["org_synthetic", "member_erased", '{"quantity":2}'],
  );
  const result = await dispatchGrantEvent(
    renewalEvent,
    { store: store(), stripe, catalogue, erasureSupportKey: "synthetic_key", log: () => {} },
    now * 1000,
  );
  assert.ok(result.status === "complete" && result.receipt.parked);
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    now,
  );
});
void test("a fixture with no HMAC key at all parks a normal paid event with 2xx and no access write", async () => {
  const sqlStore = store();
  const dependencies = { store: sqlStore, stripe, catalogue, log: () => {} };
  assert.equal(Object.hasOwn(dependencies, "erasureSupportKey"), false);
  const body = JSON.stringify(renewalEvent),
    secret = "synthetic";
  const signature = createHmac("sha256", secret).update(`${now}.${body}`).digest("hex");
  const response = await handleGrantRequest(
    new Request("https://synthetic.invalid", {
      method: "POST",
      body,
      headers: { "stripe-signature": `t=${now},v1=${signature}` },
    }),
    secret,
    () => dependencies,
    now * 1000,
    true,
  );
  assert.equal(response.status, 200);
  assert.equal(z.object({ status: z.string() }).parse(await response.json()).status, "parked");
  assert.equal((await sqlStore.inspectParked(renewalEvent.id))?.parked.customerRef, "unavailable");
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    now,
  );
  assert.equal(await sqlStore.unresolvedParkedCount(), 1);
  assert.equal(
    (await sqlStore.inspectParked(renewalEvent.id))?.parked.reason,
    "config_missing_key",
  );
  assert.deepEqual(await sqlStore.parkingHealth(), { unresolved: 1, configMissingKey: 1 });
  const original = await parkedBytes();
  const recoveryStripe: ShadowStripeReader = {
    ...stripe,
    events: async function* () {
      yield renewalEvent;
    },
  };
  const recovered = await catchUpGrantEvents({
    mode: "apply",
    approved: true,
    configure: () => ({ ...dependencies, erasureSupportKey: "synthetic_restored" }),
    stripe: recoveryStripe,
    from: now - 1,
    to: now + 1,
    now: now * 1000 + 1000,
  });
  assert.deepEqual(recovered.parked, []);
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    end,
  );
  assert.equal(await parkedBytes(), original);
  assert.deepEqual(await sqlStore.parkingHealth(), { unresolved: 0, configMissingKey: 0 });
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventParked"), 1);
  assert.equal(
    await scalar(
      "SELECT COUNT(*) AS n FROM GrantEventResolution WHERE operator = 'automatic_config_recovery'",
    ),
    1,
  );
});
void test("an unparseable retained parked shape is acknowledged 2xx with receipt_shape_unknown, with no access write", async () => {
  const sqlStore = store();
  await dispatchGrantEvent(
    renewalEvent,
    { store: sqlStore, stripe, catalogue, log: () => {} },
    now * 1000,
  );
  await db().execute(
    "UPDATE GrantEventReceipt SET receipt = JSON_SET(receipt, '$.parked', CAST(? AS JSON)) WHERE stripeEventId = ?",
    ['{"future_shape":true}', renewalEvent.id],
  );
  const body = JSON.stringify(renewalEvent),
    secret = "synthetic",
    signature = createHmac("sha256", secret).update(`${now}.${body}`).digest("hex");
  const response = await handleGrantRequest(
    new Request("https://synthetic.invalid", {
      method: "POST",
      body,
      headers: { "stripe-signature": `t=${now},v1=${signature}` },
    }),
    secret,
    () => ({
      store: sqlStore,
      stripe,
      catalogue,
      erasureSupportKey: "synthetic_key",
      log: () => {},
    }),
    now * 1000,
    true,
  );
  assert.equal(response.status, 200);
  assert.equal(
    z.object({ code: z.string() }).parse(await response.json()).code,
    "receipt_shape_unknown",
  );
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    now,
  );
  assert.equal(await sqlStore.unresolvedParkedCount(), 1);
  const bytes = await parkedBytes();
  const recovery: ShadowStripeReader = {
    ...stripe,
    events: async function* () {
      yield renewalEvent;
    },
  };
  const result = await catchUpGrantEvents({
    mode: "apply",
    approved: true,
    configure: () => ({
      store: sqlStore,
      stripe,
      catalogue,
      erasureSupportKey: "synthetic_restored",
      log: () => {},
    }),
    stripe: recovery,
    from: now - 1,
    to: now + 1,
    now: now * 1000 + 1000,
  });
  assert.deepEqual(result.failures, []);
  assert.equal(await sqlStore.unresolvedParkedCount(), 0);
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt)+0 AS n FROM egghead_Entitlement"),
    end,
  );
  assert.equal(await parkedBytes(), bytes);
});
void test("failure after the actual parked-index insert rolls back its claim, receipt and index together", async () => {
  const connect = connection();
  const sqlStore = createMysqlGrantStore(
    testDatabaseUrl ?? "",
    decodeURIComponent(url.username),
    database ?? "",
    async () => {
      const sql = await connect();
      return {
        ...sql,
        execute: async (statement, values) => {
          const result = await sql.execute(statement, values);
          if (statement.includes("INTO GrantEventParked"))
            throw new Error("Synthetic parking insert acknowledgement loss");
          return result;
        },
      };
    },
  );
  await assert.rejects(() =>
    dispatchGrantEvent(
      renewalEvent,
      { store: sqlStore, stripe, catalogue, log: () => {} },
      now * 1000,
    ),
  );
  await mapInOrder(
    ["GrantEventClaim", "GrantEventReceipt", "GrantEventParked", "GrantEventResolution"],
    async (table) => assert.equal(await scalar(`SELECT COUNT(*) AS n FROM ${table}`), 0),
  );
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    now,
  );
});
for (const failure of [
  { errno: 1205, code: "ER_LOCK_WAIT_TIMEOUT" },
  { errno: 1213, code: "ER_LOCK_DEADLOCK" },
]) {
  void test(`SQL ${failure.errno} after a real update rolls back and returns retryable HTTP 503, never parking`, async () => {
    const connect = connection();
    const failing = createMysqlGrantStore(
      testDatabaseUrl ?? "",
      decodeURIComponent(url.username),
      database ?? "",
      async () => {
        const sql = await connect();
        return {
          ...sql,
          execute: async (statement, values) => {
            if (statement.includes("INTO GrantEventReceipt"))
              throw Object.assign(new Error("Synthetic lock fault"), failure);
            return sql.execute(statement, values);
          },
        };
      },
    );
    const body = JSON.stringify(renewalEvent),
      secret = "synthetic",
      signature = createHmac("sha256", secret).update(`${now}.${body}`).digest("hex");
    const response = await handleGrantRequest(
      new Request("https://synthetic.invalid", {
        method: "POST",
        body,
        headers: { "stripe-signature": `t=${now},v1=${signature}` },
      }),
      secret,
      () => ({
        store: failing,
        stripe,
        catalogue,
        erasureSupportKey: "synthetic_key",
        log: () => {},
      }),
      now * 1000,
      true,
    );
    assert.equal(response.status, 503);
    assert.equal(
      await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
      now,
    );
    await mapInOrder(
      ["GrantEventClaim", "GrantEventReceipt", "GrantEventParked", "GrantEventResolution"],
      async (table) => assert.equal(await scalar(`SELECT COUNT(*) AS n FROM ${table}`), 0),
    );
  });
}
void test("no-op resolution records the fresh evaluation and catch-up agrees with unresolved health", async () => {
  await seedFinancialOwner("erased");
  const sqlStore = store(),
    dependencies = {
      store: sqlStore,
      stripe,
      catalogue,
      erasureSupportKey: "synthetic_key",
      log: () => {},
    };
  await dispatchGrantEvent(renewalEvent, dependencies, now * 1000);
  const original = await parkedBytes();
  await db().execute("UPDATE egghead_MerchantCustomer SET userId = ? WHERE id = ?", [
    "user_synthetic",
    "mc_synthetic",
  ]);
  const noOpStripe: ShadowStripeReader = {
    ...stripe,
    retrieve: async (resource, id) =>
      resource === "customers"
        ? { id, metadata: { egghead_owner: "cb", egghead_owner_timeline: "cb@0" } }
        : stripe.retrieve(resource, id),
    events: async function* () {
      yield renewalEvent;
    },
  };
  const current = { ...dependencies, stripe: noOpStripe };
  await reconcileParkedGrant({
    eventId: renewalEvent.id,
    apply: true,
    operator: "desk",
    dependencies: current,
    readEvent: async () => renewalEvent,
    now: now * 1000 + 1000,
  });
  assert.equal(await resolutionOutcome(), "noop");
  assert.equal(await sqlStore.unresolvedParkedCount(), 0);
  assert.equal(await parkedBytes(), original);
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    now,
  );
  const caught = await catchUpGrantEvents({
    mode: "apply",
    approved: true,
    configure: () => current,
    stripe: noOpStripe,
    from: now - 1,
    to: now + 1,
    now: now * 1000,
  });
  assert.deepEqual(caught.parked, []);
  assert.equal(caught.duplicate, 1);
});
void test("expired event uses exact subject GET and current paid state in the same SQL projection", async () => {
  await seedFinancialOwner("erased");
  const sqlStore = store(),
    dependencies = {
      store: sqlStore,
      stripe,
      catalogue,
      erasureSupportKey: "synthetic_key",
      log: () => {},
    };
  await dispatchGrantEvent(renewalEvent, dependencies, now * 1000);
  const original = await parkedBytes();
  await db().execute("UPDATE egghead_MerchantCustomer SET userId = ? WHERE id = ?", [
    "user_synthetic",
    "mc_synthetic",
  ]);
  const current = now + 31 * 86400;
  const live: ShadowStripeReader = {
    ...stripe,
    retrieve: async (resource, id) => {
      if (resource === "subscriptions")
        return {
          id,
          customer: "cus_synthetic",
          status: "active",
          current_period_start: current - 100,
          current_period_end: current + 3600,
          latest_invoice: "in_synthetic",
          items: {
            data: [{ quantity: 1, price: { id: "price_synthetic", product: "prod_synthetic" } }],
          },
        };
      if (resource === "invoices")
        return {
          id,
          subscription: "sub_synthetic",
          status: "paid",
          paid: true,
          lines: {
            data: [
              {
                type: "subscription",
                subscription: "sub_synthetic",
                period: { start: current - 100, end: current + 3600 },
              },
            ],
          },
        };
      return stripe.retrieve(resource, id);
    },
  };
  await reconcileParkedGrant({
    eventId: renewalEvent.id,
    apply: true,
    operator: "desk",
    dependencies: { ...dependencies, stripe: live },
    readEvent: async () => {
      throw new StripeEventExpired();
    },
    expiredSubject: { kind: "subscription", id: "sub_synthetic" },
    readSubject: async () => ({ id: "sub_synthetic", customer: "cus_synthetic" }),
    now: current * 1000,
  });
  assert.equal(await resolutionOutcome(), "expired");
  assert.equal(await sqlStore.unresolvedParkedCount(), 0);
  assert.equal(await parkedBytes(), original);
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    current + 3600,
  );
});
void test("missing grant during reconciliation stays unresolved with grant_missing and never appends a resolution", async () => {
  await seedFinancialOwner("erased");
  const sqlStore = store(),
    dependencies = {
      store: sqlStore,
      stripe,
      catalogue,
      erasureSupportKey: "synthetic_key",
      log: () => {},
    };
  await dispatchGrantEvent(renewalEvent, dependencies, now * 1000);
  const original = await parkedBytes();
  await db().execute("UPDATE egghead_MerchantCustomer SET userId = ? WHERE id = ?", [
    "user_synthetic",
    "mc_synthetic",
  ]);
  await db().execute("DELETE FROM egghead_Entitlement");
  await assert.rejects(
    () =>
      reconcileParkedGrant({
        eventId: renewalEvent.id,
        apply: true,
        operator: "desk",
        dependencies,
        readEvent: async () => renewalEvent,
        now: now * 1000 + 1000,
      }),
    { code: "grant_missing" },
  );
  assert.equal(await sqlStore.unresolvedParkedCount(), 1);
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventResolution"), 0);
  assert.equal(await parkedBytes(), original);
});
void test("garbage legacy receipt gains a health index before duplicate acknowledgment", async () => {
  const serialized = JSON.stringify({ parked: { future_shape: true } });
  await db().execute("CREATE USER 'unknown_index_writer'@'%' IDENTIFIED BY ''");
  await db().execute(
    "GRANT SELECT ON " + mysql.escapeId(database ?? "") + ".* TO 'unknown_index_writer'@'%'",
  );
  await db().execute(
    "GRANT INSERT ON " +
      mysql.escapeId(database ?? "") +
      ".GrantEventParked TO 'unknown_index_writer'@'%'",
  );
  const limited = new URL(testDatabaseUrl ?? "");
  limited.username = "unknown_index_writer";
  limited.password = "";
  const sqlStore = createMysqlGrantStore(limited.href, "unknown_index_writer", database ?? "");
  const limitedConnection = await mysql.createConnection(limited.href);
  try {
    await assert.rejects(
      () => limitedConnection.execute("UPDATE GrantEventParked SET reason = reason"),
      { code: "ER_TABLEACCESS_DENIED_ERROR" },
    );
  } finally {
    await limitedConnection.end();
  }
  await db().execute("INSERT INTO GrantEventClaim (stripeEventId) VALUES (?)", [renewalEvent.id]);
  await db().execute(
    "INSERT INTO GrantEventReceipt (stripeEventId,observedAt,receipt) VALUES (?,?,?)",
    [renewalEvent.id, now * 1000, serialized],
  );
  const beforeBytes = await parkedBytes();
  assert.equal(await sqlStore.unresolvedParkedCount(), 0);
  const result = await dispatchGrantEvent(
    renewalEvent,
    {
      store: sqlStore,
      stripe: {
        ...stripe,
        retrieve: async () => {
          throw new Error("Unexpected provider replay");
        },
      },
      catalogue,
      erasureSupportKey: "synthetic_key",
      log: () => {},
    },
    now * 1000,
  );
  assert.equal(
    result.status === "duplicate" ? result.parked?.reason : null,
    "receipt_shape_unknown",
  );
  assert.equal(await sqlStore.unresolvedParkedCount(), 1);
  assert.equal(await parkedBytes(), beforeBytes);
  assert.deepEqual(await sqlStore.configurationPending(now - 1, now + 1), []);
});
void test("catch-up shares one SQL connection for inspection and configuration recovery", async () => {
  await dispatchGrantEvent(
    renewalEvent,
    { store: store(), stripe, catalogue, log: () => {} },
    now * 1000,
  );
  let connects = 0;
  const open = connection();
  const sqlStore = createMysqlGrantStore(
    testDatabaseUrl ?? "",
    decodeURIComponent(url.username),
    database ?? "",
    async () => {
      connects++;
      return open();
    },
  );
  const events = {
    events: async function* () {
      yield renewalEvent;
    },
  };
  const result = await catchUpGrantEvents({
    mode: "apply",
    approved: true,
    configure: () => ({
      store: sqlStore,
      stripe,
      catalogue,
      erasureSupportKey: "synthetic_key",
      log: () => {},
    }),
    stripe: events,
    from: now - 1,
    to: now + 1,
    now: now * 1000,
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.complete, 1);
  assert.equal(connects, 1);
  assert.equal(await sqlStore.unresolvedParkedCount(), 0);
});
void test("schema readiness refuses missing 0002 before work and writes", async () => {
  await db().execute("RENAME TABLE GrantEventParked TO GrantEventParkedFixtureHidden");
  try {
    let worked = false;
    // A cached pass is invalidated by a failed store operation.
    await assert.rejects(() => store().parkingHealth());
    await assert.rejects(
      () =>
        store().process("evt_missing_schema", async () => {
          worked = true;
          return receipt("evt_missing_schema");
        }),
      GrantSchemaMissing,
    );
    assert.equal(worked, false);
    assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim"), 0);
  } finally {
    await db().execute("RENAME TABLE GrantEventParkedFixtureHidden TO GrantEventParked");
  }
});
void test("0002 assertion fails on pre-existing wrong columns and succeeds after exact readback", async () => {
  const ddl = await readFile(
    new URL("./migrations/0002-parked-resolution.sql", import.meta.url),
    "utf8",
  );
  const statements = ddl
    .split(";")
    .filter((sql) => sql.includes("CREATE TABLE") || sql.includes("SELECT /*vt+"));
  await db().execute(
    "ALTER TABLE GrantEventResolution MODIFY operator VARCHAR(63) CHARACTER SET ascii COLLATE ascii_bin NOT NULL",
  );
  try {
    await assert.rejects(
      () => verifyGrantSchema({ execute: (sql, values) => db().execute(sql, values) }),
      GrantSchemaMissing,
    );
    await assert.rejects(() => mapInOrder(statements, (sql) => db().execute(sql)));
  } finally {
    await db().execute(
      "ALTER TABLE GrantEventResolution MODIFY operator VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL",
    );
  }
  await mapInOrder(statements, (sql) => db().execute(sql));
  await verifyGrantSchema({ execute: (sql, values) => db().execute(sql, values) });
});
void test("0002 engine assertion and runtime check refuse each MyISAM table", async () => {
  const ddl = await readFile(
    new URL("./migrations/0002-parked-resolution.sql", import.meta.url),
    "utf8",
  );
  const assertions = ddl.split(";").filter((sql) => sql.includes("SELECT /*vt+"));
  assert.equal(assertions.length, 2);
  const [columnsAssertion, enginesAssertion] = assertions;
  assert.ok(columnsAssertion);
  assert.ok(enginesAssertion);
  await mapInOrder(["GrantEventParked", "GrantEventResolution"], async (table) => {
    await db().execute(`ALTER TABLE ${table} ENGINE=MyISAM`);
    try {
      const queries: string[] = [];
      await assert.rejects(
        () =>
          verifyGrantSchema({
            execute: (sql, values) => {
              queries.push(sql);
              return db().execute(sql, values);
            },
          }),
        GrantSchemaMissing,
      );
      // Reaching TABLES proves the runtime column comparison already passed.
      assert.deepEqual(queries, [GRANT_SCHEMA_QUERY, GRANT_SCHEMA_TABLES_QUERY]);
      const [columnRows] = await db().execute(columnsAssertion);
      assert.deepEqual(
        z.array(z.object({ grant_schema_verified: z.coerce.number() })).parse(columnRows),
        [{ grant_schema_verified: 1 }],
      );
      // Execute only the engine assertion: a column-stage error cannot satisfy this.
      await assert.rejects(() => db().execute(enginesAssertion));
    } finally {
      await db().execute(`ALTER TABLE ${table} ENGINE=InnoDB`);
    }
    await mapInOrder(assertions, (sql) => db().execute(sql));
    await verifyGrantSchema({ execute: (sql, values) => db().execute(sql, values) });
  });
});
void test("catch-up apply uses the real dispatcher and SQL store; rerun is a duplicate", async () => {
  const input = {
    mode: "apply" as const,
    approved: true as const,
    configure: () => ({
      store: store(),
      stripe,
      catalogue,
      erasureSupportKey: "synthetic_key",
      log: () => {},
    }),
    stripe,
    from: now - 1,
    to: now + 1,
    now: now * 1000,
  };
  assert.equal((await catchUpGrantEvents(input)).complete, 1);
  assert.equal((await catchUpGrantEvents(input)).duplicate, 1);
  assert.equal(
    await scalar("SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement"),
    end,
  );
  assert.equal(await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt"), 1);
});
