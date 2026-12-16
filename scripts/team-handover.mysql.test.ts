// Native MySQL evidence for the team handover (team-seats S5): `adoptHandedOver`
// switches a Rails team's access to CourseBuilder in one transaction, holds what
// it must, survives a crash at every write, replays as a no-op, and
// `releaseHandedOver` undoes it for a handback.
//
// Opt-in, run by `pnpm subscription:mysql-test` against a disposable local MySQL 8
// database ending in `_test` (same guards as subscription-mysql.test.ts). Rows
// carry a run-unique prefix. It deletes nothing except the triggers it creates.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const rawUrl = process.env["SUBSCRIPTION_MYSQL_URL"];
if (!rawUrl)
  throw new Error("Set SUBSCRIPTION_MYSQL_URL to a disposable local MySQL *_test database");
const runtime = process.env["EGGHEAD_RUNTIME"];
if (runtime && runtime !== "local")
  throw new Error("The native handover suite only runs with EGGHEAD_RUNTIME=local");
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = rawUrl;
process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";

const localDocker = await import("../apps/web/src/db/local-docker");
const safety = localDocker.assertLocalDockerDatabaseUrl(rawUrl);
if (!safety.database.endsWith("_test") || !/^[a-z0-9_]+$/.test(safety.database))
  throw new Error("The native handover suite needs a database named *_test");

const push = spawnSync(
  "pnpm",
  ["exec", "drizzle-kit", "push", "--config=test/subscription-drizzle.config.ts"],
  {
    cwd: fileURLToPath(new URL("../apps/web", import.meta.url)),
    env: { ...process.env, DATABASE_URL: rawUrl },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  },
);
if (push.status !== 0) throw new Error(`drizzle-kit push failed:\n${push.stdout}${push.stderr}`);

const { getMembershipDatabase } = await import("../apps/web/src/subscriptions/database");
const { createSubscriptionStore } = await import("../apps/web/src/subscriptions/store");
const { createHandoverStore, handoverRowIds } =
  await import("../apps/web/src/subscriptions/handover-store");
const { ACCESS_ENTITLEMENT_ROWS_SQL } = await import("../apps/web/src/access/evaluate");
const { mapInOrder } = await import("../apps/web/src/subscriptions/grants/in-order");
const lifecycle = await import("../apps/web/src/subscriptions/lifecycle");
type SubscriptionSnapshot = z.infer<typeof lifecycle.subscriptionSnapshotSchema>;

const NOW = Date.parse("2026-11-18T12:00:00.000Z");
// Far enough ahead that the database's own clock (access SQL) still sees it live.
const PERIOD_END = Math.floor(NOW / 1000) + 400 * 24 * 3600;
const RUN = `h${Date.now().toString(36)}`;
const RUN_NUMBER = String(Date.now()).slice(-9);
const PRODUCT = `handover-pro-${RUN}`;
const rowsSchema = z.array(z.record(z.string(), z.unknown()));

const pool = localDocker.getEggheadMysqlPool();
const database = getMembershipDatabase();
const store = createSubscriptionStore(
  database,
  () => NOW,
  async () => true,
);
const handover = createHandoverStore(database, () => NOW);

// The grant map is an operator-applied migration, not part of the Drizzle schema:
// the same DDL as grants/migrations/0001-imported-grant-mirror.sql.
await pool.query(`CREATE TABLE IF NOT EXISTS GrantSubscriptionMap (
  stripeSubscriptionId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sourceId VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (stripeSubscriptionId),
  UNIQUE KEY grant_map_source_id (sourceId)
) ENGINE=InnoDB`);
await pool.query(
  "INSERT IGNORE INTO egghead_MerchantAccount (id, label, identifier, status) VALUES ('it-account', 'stripe', 'it-stripe', 1)",
);
await pool.query(
  "INSERT IGNORE INTO egghead_Product (id,name,type,status,fields) VALUES (?, 'Synthetic team membership','membership',1,?)",
  [PRODUCT, JSON.stringify({ slug: PRODUCT })],
);
await pool.query(
  "INSERT IGNORE INTO egghead_MerchantProduct (id,merchantAccountId,productId,identifier,status) VALUES (?,'it-account',?,?,1)",
  [`mp-${PRODUCT}`, PRODUCT, `prod_${RUN}`],
);

async function rows(statement: string, values: unknown[] = []) {
  const [result] = await pool.query(statement, values);
  return rowsSchema.parse(result);
}

type Team = {
  readonly n: number;
  readonly owner: string;
  readonly members: readonly string[];
  readonly sourceId: string;
  readonly organizationId: string;
  readonly stripeSubscriptionId: string;
  readonly customerId: string;
};
let sequence = 0;

/** A Rails team as the access-delta import projects it, plus its reviewed map row. */
async function importedTeam(input: {
  members: string[];
  owners?: string[];
  mapped?: boolean;
  /** Rails `account_users` with neither role (CourseBuilder role `user`): a membership, no grant. */
  bystanders?: string[];
}): Promise<Team> {
  const n = ++sequence;
  const user = (name: string) => `${RUN}-${n}-${name}`;
  const members = input.members.map(user);
  const owners = (input.owners ?? [input.members[0] ?? "owner"]).map(user);
  const owner = owners[0] ?? user("owner");
  const people = [...new Set([...owners, ...members, ...(input.bystanders ?? []).map(user)])];
  const organizationId = `eh_org_${RUN}_${n}`;
  const sourceId = `${RUN_NUMBER}${n}`;
  const team: Team = {
    n,
    owner,
    members,
    sourceId,
    organizationId,
    stripeSubscriptionId: `sub_${RUN}x${n}`,
    customerId: `cus_${RUN}x${n}`,
  };
  await pool.query("INSERT INTO egghead_User (id, email) VALUES ?", [
    people.map((id) => [id, `${id}@example.test`]),
  ]);
  await pool.query("INSERT INTO egghead_Organization (id, name) VALUES (?, ?)", [
    organizationId,
    `Rails account ${n}`,
  ]);
  await pool.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId, fields) VALUES ?",
    [
      people.map((id) => [
        `eh_orgmem_${id}`,
        organizationId,
        id,
        id,
        JSON.stringify({
          source: "rails_account_user",
          hasAccountOwnerRole: owners.includes(id),
          hasAccountMemberRole: members.includes(id),
        }),
      ]),
    ],
  );
  const expiresAt = new Date(PERIOD_END * 1000);
  await pool.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt) VALUES ?",
    [
      [
        [`eh_ent_${RUN}_${n}_org`, null, null],
        ...members.map((id) => [`eh_ent_${id}`, id, `eh_orgmem_${id}`]),
      ].map(([id, userId, membershipId]) => [
        id,
        "egghead_all_access_subscription",
        userId,
        organizationId,
        membershipId,
        "rails_account_subscription",
        sourceId,
        JSON.stringify({ source: "enabled_account_subscription" }),
        expiresAt,
      ]),
    ],
  );
  if (input.mapped !== false)
    await pool.query(
      "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
      [team.stripeSubscriptionId, sourceId],
    );
  return team;
}

function snapshot(team: Team, overrides: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    stripeSubscriptionId: team.stripeSubscriptionId,
    stripeCustomerId: team.customerId,
    status: "active",
    seats: 3,
    seatsReported: true,
    currentPeriodEnd: PERIOD_END,
    event: {
      id: `evt_adopt_${team.n}_${++sequence}`,
      createdAt: 1000 + sequence,
      observedAt: NOW,
      kind: "subscription_update",
    },
    ...overrides,
  };
}

const adopt = (
  team: Team,
  options: {
    holders?: number;
    snapshot?: Partial<SubscriptionSnapshot>;
    owner?: "cb" | "rails";
    billingInFlight?: boolean;
  } = {},
) =>
  handover.adoptHandedOver({
    stripeSubscriptionId: team.stripeSubscriptionId,
    productId: PRODUCT,
    railsHolders: options.holders ?? team.members.length,
    billingInFlight: options.billingInFlight ?? false,
    snapshot: snapshot(team, options.snapshot),
    ownership: { owner: options.owner ?? "cb", stripeCustomerId: team.customerId },
  });
const release = (team: Team, owner: "cb" | "rails" = "rails") =>
  handover.releaseHandedOver({
    stripeSubscriptionId: team.stripeSubscriptionId,
    ownership: { owner, stripeCustomerId: team.customerId },
  });

const sorted = (values: readonly string[]) => [...values].toSorted((a, b) => a.localeCompare(b));
async function liveImported(team: Team) {
  const result = await rows(
    "SELECT userId FROM egghead_Entitlement WHERE sourceType = 'rails_account_subscription' AND sourceId = ? AND deletedAt IS NULL",
    [team.sourceId],
  );
  return sorted(
    result.map((row) => z.string().nullable().parse(row["userId"]) ?? "(organization)"),
  );
}
async function courseBuilderGrants(team: Team) {
  const result = await rows(
    "SELECT userId FROM egghead_Entitlement WHERE sourceType = 'stripe_subscription' AND sourceId = ? AND deletedAt IS NULL",
    [handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription],
  );
  return sorted(result.map((row) => z.string().parse(row["userId"])));
}
async function memberFlags(team: Team) {
  const result = await rows(
    "SELECT userId, JSON_UNQUOTE(JSON_EXTRACT(fields, '$.hasAccountMemberRole')) AS flag FROM egghead_OrganizationMembership WHERE organizationId = ? ORDER BY userId",
    [team.organizationId],
  );
  return Object.fromEntries(
    result.map((row) => [
      z.string().parse(row["userId"]),
      z.string().nullable().parse(row["flag"]) ?? "null",
    ]),
  );
}
async function adoptedRows(team: Team) {
  const ids = handoverRowIds(team.stripeSubscriptionId, team.customerId);
  const [subscriptions, merchants, customers] = await Promise.all([
    rows("SELECT id FROM egghead_Subscription WHERE id = ?", [ids.subscription]),
    rows("SELECT id FROM egghead_MerchantSubscription WHERE identifier = ?", [
      team.stripeSubscriptionId,
    ]),
    rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [team.customerId]),
  ]);
  return subscriptions.length + merchants.length + customers.length;
}
/** Production's content-access read: does this user hold a granting row? */
async function hasAccess(userId: string) {
  const result = await rows(ACCESS_ENTITLEMENT_ROWS_SQL, [userId, userId, userId]);
  return result.some((row) => row["entitlementType"] === "egghead_all_access_subscription");
}
/** Nothing was switched: the team is exactly as the import left it. */
async function assertUntouched(team: Team) {
  assert.equal(await adoptedRows(team), 0);
  assert.deepEqual(await liveImported(team), sorted(["(organization)", ...team.members]));
  assert.deepEqual(await courseBuilderGrants(team), []);
  assert.ok(
    Object.entries(await memberFlags(team)).every(
      ([userId, flag]) => flag === String(team.members.includes(userId)),
    ),
  );
}

await test("adoption switches access in one step and a replay changes nothing", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [owner, a, b] = team.members;
  assert.ok(owner && a && b);
  assert.equal(await hasAccess(a), true);
  const adopted = await adopt(team);
  assert.deepEqual(adopted, {
    status: "adopted",
    subscriptionId: handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription,
  });
  assert.deepEqual(await courseBuilderGrants(team), sorted(team.members));
  assert.deepEqual(await liveImported(team), []);
  assert.deepEqual(Object.values(await memberFlags(team)), ["false", "false", "false"]);
  assert.deepEqual(
    await Promise.all(team.members.map(hasAccess)),
    team.members.map(() => true),
  );

  const before = await rows(
    "SELECT id, deletedAt, updatedAt FROM egghead_Entitlement WHERE organizationId = ? ORDER BY id",
    [team.organizationId],
  );
  assert.equal((await adopt(team)).status, "already-adopted");
  assert.deepEqual(
    await rows(
      "SELECT id, deletedAt, updatedAt FROM egghead_Entitlement WHERE organizationId = ? ORDER BY id",
      [team.organizationId],
    ),
    before,
  );
});

await test("memberships without the member role get no seat (Lockjaw: 129 rows for 95 holders)", async () => {
  const team = await importedTeam({ members: ["owner", "a"], bystanders: ["x", "y"] });
  const bystanders = [`${RUN}-${team.n}-x`, `${RUN}-${team.n}-y`];
  assert.equal(Object.keys(await memberFlags(team)).length, 4);
  assert.equal((await adopt(team)).status, "adopted");
  assert.deepEqual(await courseBuilderGrants(team), sorted(team.members));
  assert.deepEqual(await Promise.all(bystanders.map(hasAccess)), [false, false]);
});

await test("a member removed in CourseBuilder loses access, even with teammates' grants live", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [owner, a] = team.members;
  assert.ok(owner && a);
  const adopted = await adopt(team);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  const removed = await store.removeSeat({
    subscriptionId: adopted.subscriptionId,
    ownerId: owner,
    userId: a,
  });
  assert.equal(removed.status, "removed");
  // Without clearing the imported member flag, production access would still
  // grant `a` through the owner's and b's live grants on the organization.
  assert.equal(await hasAccess(a), false);
  assert.equal(await hasAccess(owner), true);
});

await test("every hold writes nothing and names its reason", async () => {
  const cases: Array<[string, () => Promise<unknown>, unknown]> = [];
  const unmapped = await importedTeam({ members: ["owner", "a", "b"] });
  cases.push([
    "unmapped member",
    () => adopt(unmapped, { holders: 4 }),
    { status: "held", holds: ["roster_unmapped"] },
  ]);
  const crowded = await importedTeam({ members: ["owner", "a", "b"] });
  cases.push([
    "over capacity",
    () => adopt(crowded, { snapshot: { seats: 2 } }),
    { status: "held", holds: ["seats_over_capacity"] },
  ]);
  const twoOwners = await importedTeam({ members: ["owner", "a"], owners: ["owner", "a"] });
  cases.push([
    "two owners",
    () => adopt(twoOwners),
    { status: "held", holds: ["owner_not_unique"] },
  ]);
  const unpaid = await importedTeam({ members: ["owner", "a"] });
  cases.push([
    "unpaid",
    () => adopt(unpaid, { snapshot: { status: "unpaid" } }),
    { status: "held", holds: ["status_not_eligible"] },
  ]);
  const noMap = await importedTeam({ members: ["owner", "a"], mapped: false });
  cases.push(["no map row", () => adopt(noMap), { status: "not-mapped" }]);
  const railsOwned = await importedTeam({ members: ["owner", "a"] });
  cases.push([
    "Rails still owns it",
    () => adopt(railsOwned, { owner: "rails" }),
    { status: "not-owner" },
  ]);
  const inFlight = await importedTeam({ members: ["owner", "a"] });
  cases.push([
    "billing in flight",
    () => adopt(inFlight, { billingInFlight: true }),
    { status: "held", holds: ["billing_in_flight"] },
  ]);
  const taken = await importedTeam({ members: ["owner", "a"] });
  await pool.query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'it-account', ?, 1)",
    [`mc-taken-${RUN}`, `${RUN}-someone-else`, taken.customerId],
  );
  cases.push([
    "customer owned by another user",
    () => adopt(taken),
    { status: "held", holds: ["customer_owner_conflict"] },
  ]);
  await mapInOrder(cases, async ([name, run, expected]) => {
    assert.deepEqual(await run(), expected, name);
  });
  await mapInOrder(
    [unmapped, crowded, twoOwners, unpaid, noMap, railsOwned, inFlight],
    assertUntouched,
  );
  assert.deepEqual(await liveImported(taken), sorted(["(organization)", ...taken.members]));
});

await test("a crash at any write leaves the team exactly as Rails had it, and a retry adopts", async () => {
  const steps: Array<[string, (team: Team, trigger: string) => string]> = [
    [
      "merchant customer",
      (team, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON egghead_MerchantCustomer FOR EACH ROW BEGIN IF NEW.identifier = '${team.customerId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
    [
      "merchant subscription",
      (team, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON egghead_MerchantSubscription FOR EACH ROW BEGIN IF NEW.identifier = '${team.stripeSubscriptionId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
    [
      "subscription row",
      (team, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON egghead_Subscription FOR EACH ROW BEGIN IF NEW.organizationId = '${team.organizationId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
    [
      "CourseBuilder grants",
      (team, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON egghead_Entitlement FOR EACH ROW BEGIN IF NEW.organizationId = '${team.organizationId}' AND NEW.sourceType = 'stripe_subscription' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
    [
      "state write",
      (team, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON egghead_Subscription FOR EACH ROW BEGIN IF NEW.organizationId = '${team.organizationId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
    [
      "closing imported grants",
      (team, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON egghead_Entitlement FOR EACH ROW BEGIN IF OLD.sourceId = '${team.sourceId}' AND OLD.sourceType = 'rails_account_subscription' AND NEW.deletedAt IS NOT NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
    [
      "clearing member flags",
      (team, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON egghead_OrganizationMembership FOR EACH ROW BEGIN IF NEW.organizationId = '${team.organizationId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
  ];
  // One trigger at a time, in order: each crashes one write of a fresh team.
  await mapInOrder([...steps.entries()], async ([index, [name, create]]) => {
    const team = await importedTeam({ members: ["owner", "a", "b"] });
    const trigger = `${RUN}_crash_${index}`;
    await pool.query(create(team, trigger));
    try {
      await assert.rejects(adopt(team), /crash/, name);
    } finally {
      // Removes only the trigger this run created above.
      await pool.query(`DROP TRIGGER ${trigger}`);
    }
    await assertUntouched(team);
    assert.equal((await adopt(team)).status, "adopted", name);
    assert.deepEqual(await courseBuilderGrants(team), sorted(team.members), name);
  });
});

await test("a handback reopens Rails access for today's roster, reports the drift, and can hand over again", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [owner, a, b] = team.members;
  assert.ok(owner && a && b);
  const adopted = await adopt(team);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  const newcomer = `${RUN}-newcomer`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
    newcomer,
    `${newcomer}@example.test`,
  ]);
  assert.equal(
    (await store.removeSeat({ subscriptionId: adopted.subscriptionId, ownerId: owner, userId: b }))
      .status,
    "removed",
  );
  assert.equal(
    (
      await store.assignSeat({
        subscriptionId: adopted.subscriptionId,
        ownerId: owner,
        userId: newcomer,
      })
    ).status,
    "assigned",
  );

  assert.deepEqual(await release(team, "cb"), { status: "not-owner" });
  assert.deepEqual(await release(team), {
    status: "released",
    subscriptionId: adopted.subscriptionId,
    addedInCourseBuilder: 1,
    removedInCourseBuilder: 1,
  });
  assert.deepEqual(await courseBuilderGrants(team), []);
  assert.deepEqual(await liveImported(team), sorted(["(organization)", owner, a]));
  assert.deepEqual(await memberFlags(team), {
    [a]: "true",
    [b]: "false",
    [owner]: "true",
    [newcomer]: "null",
  });
  assert.equal(await hasAccess(a), true);
  assert.equal(await hasAccess(b), false);
  // Support adds the newcomer in Rails by hand; CourseBuilder invents no Rails grant.
  assert.equal(await hasAccess(newcomer), false);
  assert.deepEqual(await release(team), { status: "already-released" });

  // A second handover adopts the Rails roster as it now stands.
  assert.deepEqual(await adopt(team, { holders: 2 }), {
    status: "adopted",
    subscriptionId: adopted.subscriptionId,
  });
  assert.deepEqual(await courseBuilderGrants(team), sorted([owner, a]));
  assert.deepEqual(await liveImported(team), []);
});

await test("an identity collision is a value-free data error that writes nothing", async () => {
  const { SubscriptionDataError, reportSubscriptionAlert } =
    await import("../apps/web/src/subscriptions/alerts");
  const FIXED_MESSAGES = new Set([
    "The Stripe subscription already has a non-handover row",
    "The row was adopted from another Rails source",
    "The handover product has no single active merchant product",
  ]);
  const teamRows = async (team: Team) => ({
    entitlements: await rows(
      "SELECT id, deletedAt, updatedAt FROM egghead_Entitlement WHERE organizationId = ? ORDER BY id",
      [team.organizationId],
    ),
    memberships: await rows(
      "SELECT id, fields FROM egghead_OrganizationMembership WHERE organizationId = ? ORDER BY id",
      [team.organizationId],
    ),
    subscriptions: await rows("SELECT id, status, fields FROM egghead_Subscription WHERE id = ?", [
      handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription,
    ]),
  });

  // 1. CourseBuilder already sold this Stripe subscription: never adopted over.
  const sold = await importedTeam({ members: ["owner", "a"] });
  await pool.query(
    "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId) VALUES (?, 'it-account', ?, ?, ?)",
    [`ms-sold-${RUN}`, sold.stripeSubscriptionId, `mc-sold-${RUN}`, `mp-${PRODUCT}`],
  );
  await pool.query(
    "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES (?, NULL, ?, ?, 1, ?)",
    [`sub-sold-${RUN}`, PRODUCT, `ms-sold-${RUN}`, JSON.stringify({ ownerId: sold.owner })],
  );
  // 2. Adopted from one Rails source, then the map names another.
  const moved = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(moved)).status, "adopted");
  await pool.query("UPDATE GrantSubscriptionMap SET sourceId = ? WHERE stripeSubscriptionId = ?", [
    `${RUN_NUMBER}999`,
    moved.stripeSubscriptionId,
  ]);
  // 3. The product the row would point at has no single active merchant product.
  const unpriced = await importedTeam({ members: ["owner", "a"] });

  const cases: Array<[string, Team, () => Promise<unknown>]> = [
    ["a CourseBuilder-born row", sold, () => adopt(sold)],
    ["another Rails source", moved, () => adopt(moved)],
    [
      "no merchant product",
      unpriced,
      () =>
        handover.adoptHandedOver({
          stripeSubscriptionId: unpriced.stripeSubscriptionId,
          productId: `missing-${RUN}`,
          railsHolders: 2,
          billingInFlight: false,
          snapshot: snapshot(unpriced),
          ownership: { owner: "cb", stripeCustomerId: unpriced.customerId },
        }),
    ],
  ];
  await mapInOrder(cases, async ([name, team, run]) => {
    const before = await teamRows(team);
    const error = await run().then(
      () => assert.fail(`${name}: adopted instead of colliding`),
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof SubscriptionDataError, name);
    assert.equal(error.code, "handover-identity-collision", name);
    // Fixed text only: no Stripe, Rails, organization or user value.
    assert.ok(FIXED_MESSAGES.has(error.message), name);
    assert.deepEqual(await teamRows(team), before, name);

    const lines: string[] = [];
    const original = console.error;
    console.error = (line: string) => {
      lines.push(line);
    };
    try {
      reportSubscriptionAlert(error.code);
    } finally {
      console.error = original;
    }
    assert.deepEqual(lines, ["[egghead-subscriptions] alert=handover-identity-collision {}"], name);
    for (const value of [team.stripeSubscriptionId, team.customerId, team.sourceId, team.owner])
      assert.ok(!`${error.message} ${lines.join("")}`.includes(value), name);
  });
  await assertUntouched(unpriced);
});

await pool.end();
