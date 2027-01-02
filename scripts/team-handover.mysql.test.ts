// Native MySQL evidence for the team handover (team-seats S5, review r1):
// `adoptHandedOver` switches a Rails team's access to CourseBuilder in one
// transaction on the handover writer, holds what it must, survives a crash at
// every write, replays as a no-op, touches no neighbour, and `releaseHandedOver`
// restores exactly what it recorded.
//
// "Writes nothing" and "touches no neighbour" are proven by dumping every table
// the handover can touch before and after, and diffing whole rows.
//
// Opt-in, run by `pnpm subscription:mysql-test` against a disposable local MySQL 8
// database ending in `_test` (same guards as subscription-mysql.test.ts). Rows
// carry a run-unique prefix. It deletes nothing except the triggers it creates.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

const { getHandoverDatabase, getMembershipDatabase } =
  await import("../apps/web/src/subscriptions/database");
const { createSubscriptionStore, decodeLocked, lockRow, persist } =
  await import("../apps/web/src/subscriptions/store");
const { createHandoverStore, handoverRowIds } =
  await import("../apps/web/src/subscriptions/handover-store");
const { SubscriptionDataError, reportSubscriptionAlert } =
  await import("../apps/web/src/subscriptions/alerts");
const { ACCESS_ENTITLEMENT_ROWS_SQL } = await import("../apps/web/src/access/evaluate");
const { mapInOrder } = await import("../apps/web/src/subscriptions/grants/in-order");
const { teamInviteKey } = await import("../apps/web/src/subscriptions/team-contracts");
const lifecycle = await import("../apps/web/src/subscriptions/lifecycle");
const { sweepOverCapacity } = await import("../apps/web/src/subscriptions/over-capacity-sweep");
const {
  countMapRows,
  readAdoptedPeriodEnd,
  readBackHandover,
  readBackRelease,
  readConnectionUser,
  readPeopleSinceMove,
  readRestorationSet,
  readRoster,
  countWithoutAccount,
} = await import("../apps/web/src/subscriptions/handover-readback");
const { getEggheadDatabase } = await import("../apps/web/src/db/adapter");
const { getOwnedTeamSubscription } = await import("../apps/web/src/subscriptions/team");
const { applyDeltaOps } = await import("../apps/web/src/access/rails-access-delta-store");
const { newCursor, planSha256 } = await import("../apps/web/src/access/rails-access-delta-plan");
const { projectionIds } = await import("../apps/web/src/access/rails-access-delta");
const { analyze } = await import("./access-delta-run");
const { EMPTY, railsExport } = await import("./access-delta-scenario.fixtures");
const { member, subscription } = await import("./access-delta.fixtures");
type SubscriptionSnapshot = z.infer<typeof lifecycle.subscriptionSnapshotSchema>;

const NOW = Date.parse("2026-11-18T12:00:00.000Z");
// Counted from today, not from NOW: the access SQL reads the database's own clock.
const PERIOD_END = Math.floor(Date.now() / 1000) + 400 * 24 * 3600;
const FRESH_PERIOD_END = PERIOD_END + 30 * 24 * 3600;
const RUN = `h${Date.now().toString(36)}`;
// Rails ids never start with 0, and the store refuses one that does.
const RUN_NUMBER = `1${String(Date.now()).slice(-8)}`;
const PRODUCT = `handover-pro-${RUN}`;
const OTHER_PRODUCT = `handover-other-${RUN}`;
const rowsSchema = z.array(z.record(z.string(), z.unknown()));

const pool = localDocker.getEggheadMysqlPool();
const production = getMembershipDatabase();
const store = createSubscriptionStore(
  production,
  () => NOW,
  async () => true,
);
const handover = createHandoverStore(getHandoverDatabase(), () => NOW);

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
await mapInOrder([PRODUCT, OTHER_PRODUCT], async (product) => {
  await pool.query(
    "INSERT IGNORE INTO egghead_Product (id,name,type,status,fields) VALUES (?, 'Synthetic team membership','membership',1,?)",
    [product, JSON.stringify({ slug: product })],
  );
  await pool.query(
    "INSERT IGNORE INTO egghead_MerchantProduct (id,merchantAccountId,productId,identifier,status) VALUES (?,'it-account',?,?,1)",
    [`mp-${product}`, product, `prod_${product}`],
  );
});

async function rows(statement: string, values: unknown[] = []) {
  const [result] = await pool.query(statement, values);
  return rowsSchema.parse(result);
}

type Team = {
  readonly n: number;
  readonly owner: string;
  readonly members: readonly string[];
  readonly people: readonly string[];
  /** The members' Rails user ids, as Rails' account_member holders (PR 189 M1). */
  readonly railsIds: readonly string[];
  /** Every person's Rails user id, as the import writes it on their membership. */
  readonly railsIdOf: ReadonlyMap<string, string>;
  readonly sourceId: string;
  readonly organizationId: string;
  readonly stripeSubscriptionId: string;
  readonly customerId: string;
};
let sequence = 0;

/** A Rails team as the access-delta import projects it, plus its reviewed map row. */
async function importedTeam(input: {
  members: string[];
  /** Default: the first member. An owner outside `members` is not a Rails member. */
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
  // Unique across the run: egghead_User.legacyRailsUserId is a unique column.
  const railsIdOf = new Map(
    people.map((id, index) => [id, `1${RUN_NUMBER}${n}${String(index + 1).padStart(3, "0")}`]),
  );
  const team: Team = {
    n,
    owner,
    members,
    people,
    railsIds: members.map((id) => railsIdOf.get(id) ?? "0"),
    railsIdOf,
    sourceId,
    organizationId,
    stripeSubscriptionId: `sub_${RUN}x${n}`,
    customerId: `cus_${RUN}x${n}`,
  };
  // The import writes the Rails id on the user's fields; egghead_User.legacyRailsUserId
  // is generated from it. Memberships carry none (PR 189 M1 r1).
  await pool.query("INSERT INTO egghead_User (id, email, fields) VALUES ?", [
    people.map((id) => [
      id,
      `${id}@example.test`,
      JSON.stringify({ legacyRailsUserId: railsIdOf.get(id) }),
    ]),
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
  await importedGrants(team, [
    [`eh_ent_${RUN}_${n}_org`, null, null],
    ...members.map((id): [string, string, string] => [`eh_ent_${id}`, id, `eh_orgmem_${id}`]),
  ]);
  if (input.mapped !== false)
    await pool.query(
      "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
      [team.stripeSubscriptionId, sourceId],
    );
  return team;
}

/** Live imported grants for a team's source: [id, userId, membershipId]. */
async function importedGrants(
  team: Pick<Team, "organizationId" | "sourceId">,
  grants: ReadonlyArray<readonly [string, string | null, string | null]>,
) {
  await pool.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt) VALUES ?",
    [
      grants.map(([id, userId, membershipId]) => [
        id,
        "egghead_all_access_subscription",
        userId,
        team.organizationId,
        membershipId,
        "rails_account_subscription",
        team.sourceId,
        JSON.stringify({ source: "enabled_account_subscription" }),
        new Date(PERIOD_END * 1000),
      ]),
    ],
  );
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
    railsHolderIds?: readonly string[];
    snapshot?: Partial<SubscriptionSnapshot>;
    owner?: "cb" | "rails";
    customerId?: string;
    productId?: string;
    billingInFlight?: boolean;
    scheduleActive?: boolean;
  } = {},
) => {
  const customerId = options.customerId ?? team.customerId;
  return handover.adoptHandedOver({
    stripeSubscriptionId: team.stripeSubscriptionId,
    productId: options.productId ?? PRODUCT,
    railsHolders: options.holders ?? team.members.length,
    railsHolderIds: options.railsHolderIds ?? team.railsIds,
    billingInFlight: options.billingInFlight ?? false,
    scheduleActive: options.scheduleActive ?? false,
    snapshot: snapshot(team, { stripeCustomerId: customerId, ...options.snapshot }),
    readOwnership: async () => ({ owner: options.owner ?? "cb", stripeCustomerId: customerId }),
  });
};
const release = (
  team: Team,
  options: { owner?: "cb" | "rails"; customerId?: string; periodEnd?: number | null } = {},
) =>
  handover.releaseHandedOver({
    stripeSubscriptionId: team.stripeSubscriptionId,
    currentPeriodEnd: options.periodEnd === undefined ? FRESH_PERIOD_END : options.periodEnd,
    readOwnership: async () => ({
      owner: options.owner ?? "rails",
      stripeCustomerId: options.customerId ?? team.customerId,
    }),
  });

/** As the team page does it, on a team we own. */
const onTeamPage = (team: Team, userId: string) => ({
  subscriptionId: handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription,
  ownerId: team.owner,
  userId,
});
const unknown = (people: number) =>
  `[egghead-subscriptions] warning=team-join-date-unknown {"people":${people}}`;
const sqlFile = (name: string) => readFileSync(new URL(`sql/${name}.sql`, import.meta.url), "utf8");

/** Poll until the check passes, up to five seconds. */
async function waitFor(check: () => Promise<boolean>, deadline = Date.now() + 5000): Promise<void> {
  if (await check()) return;
  if (Date.now() > deadline) throw new Error("timed out waiting");
  await new Promise((resolve) => setTimeout(resolve, 25));
  return waitFor(check, deadline);
}
const sorted = (values: readonly string[]) => [...values].toSorted((a, b) => a.localeCompare(b));
const userIds = (result: Array<Record<string, unknown>>) =>
  sorted(result.map((row) => z.string().nullable().parse(row["userId"]) ?? "(organization)"));
async function liveImported(team: Team) {
  return userIds(
    await rows(
      "SELECT userId FROM egghead_Entitlement WHERE sourceType = 'rails_account_subscription' AND sourceId = ? AND deletedAt IS NULL",
      [team.sourceId],
    ),
  );
}
async function courseBuilderGrants(team: Team) {
  return userIds(
    await rows(
      "SELECT userId FROM egghead_Entitlement WHERE sourceType = 'stripe_subscription' AND sourceId = ? AND deletedAt IS NULL",
      [handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription],
    ),
  );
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
/** A grant row without its write time, to compare two projections. */
const columns = (result: Array<Record<string, unknown>>) =>
  result.map(({ updatedAt: _updated, ...rest }) => rest);
/** Production's content-access read: does this user hold a granting row? */
async function hasAccess(userId: string) {
  const result = await rows(ACCESS_ENTITLEMENT_ROWS_SQL, [userId, userId, userId]);
  return result.some((row) => row["entitlementType"] === "egghead_all_access_subscription");
}
/** Every person's effective access, by user id. */
async function accessOf(people: readonly string[]) {
  const access = await Promise.all(people.map(hasAccess));
  return Object.fromEntries(people.map((userId, index) => [userId, access[index]]));
}

// Whole-table dumps: every table the handover writer can touch.
const DUMPED = [
  ["egghead_Entitlement", "id"],
  ["egghead_OrganizationMembership", "id"],
  ["egghead_Subscription", "id"],
  ["egghead_MerchantSubscription", "id"],
  ["egghead_MerchantCustomer", "id"],
  ["egghead_Organization", "id"],
  ["GrantSubscriptionMap", "stripeSubscriptionId"],
] as const;
async function dump() {
  const tables = await Promise.all(
    DUMPED.map(async ([table, key]) => {
      const result = await rows(`SELECT * FROM ${table} ORDER BY ${key}`);
      return result.map((row): [string, string] => [
        `${table}:${z.string().parse(row[key])}`,
        JSON.stringify(row),
      ]);
    }),
  );
  return new Map(tables.flat());
}
/** The keys of rows added, removed or changed between two dumps. */
function changed(before: Map<string, string>, after: Map<string, string>) {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return sorted([...keys].filter((key) => before.get(key) !== after.get(key)));
}
/** Every changed row belongs to this team: its organization, its source or its handover rows. */
async function assertOnlyTeamChanged(team: Team, keys: readonly string[]) {
  const ids = handoverRowIds(team.stripeSubscriptionId, team.customerId);
  const after = await dump();
  for (const key of keys) {
    const raw = after.get(key);
    const row = raw === undefined ? {} : z.record(z.string(), z.unknown()).parse(JSON.parse(raw));
    const ours =
      row["organizationId"] === team.organizationId ||
      row["sourceId"] === team.sourceId ||
      row["sourceId"] === ids.subscription ||
      row["identifier"] === team.stripeSubscriptionId ||
      row["identifier"] === team.customerId;
    assert.ok(ours, `changed a row outside the team: ${key}`);
  }
}

/** An adoption's answer without its counts, for tests about which row it is. */
function rowOf(result: Awaited<ReturnType<typeof adopt>>) {
  return result.status === "adopted"
    ? { status: result.status, subscriptionId: result.subscriptionId }
    : result;
}

/** A preview's counts, in adoption's shape. */
function countsOf(prediction: Awaited<ReturnType<typeof preview>>) {
  return prediction.status === "would-adopt"
    ? {
        grantsWritten: prediction.grantsWritten,
        grantsClosed: prediction.grantsClosed,
        membershipsCleared: prediction.membershipsCleared,
      }
    : null;
}

await test("adoption switches access in one step, changes nobody's access, and a replay changes nothing", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const before = await accessOf(team.people);
  assert.ok(Object.values(before).every(Boolean));
  const imported = (await liveImported(team)).length;
  const adopted = await adopt(team);
  assert.deepEqual(adopted, {
    status: "adopted",
    subscriptionId: handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription,
    adoptedAt: NOW,
    // What it wrote (item 18): a grant and a cleared flag per member, every imported grant closed.
    counts: { grantsWritten: 3, grantsClosed: imported, membershipsCleared: 3 },
  });
  assert.deepEqual(await courseBuilderGrants(team), sorted(team.members));
  assert.deepEqual(await liveImported(team), []);
  assert.deepEqual(Object.values(await memberFlags(team)), ["false", "false", "false"]);
  assert.deepEqual(await accessOf(team.people), before);

  const settled = await dump();
  assert.equal((await adopt(team)).status, "already-adopted");
  assert.deepEqual(changed(settled, await dump()), []);
});

await test("an owner who is not a Rails member is adopted seatless; nobody's access changes either way (R2 revised)", async () => {
  const team = await importedTeam({ members: ["a", "b"], owners: ["owner"] });
  const before = await accessOf(team.people);
  assert.equal(before[team.owner], false);
  const adopted = await adopt(team, { holders: 2 });
  assert.equal(adopted.status, "adopted");
  assert.deepEqual(await courseBuilderGrants(team), sorted(team.members));
  assert.deepEqual(await accessOf(team.people), before);
  // The owner's membership is not a member row: its flags are untouched.
  assert.equal((await memberFlags(team))[team.owner], "false");
  assert.equal((await release(team)).status, "released");
  assert.deepEqual(await accessOf(team.people), before);
});

await test("memberships without the member role get no seat (Lockjaw: 129 rows for 95 holders)", async () => {
  const team = await importedTeam({ members: ["owner", "a"], bystanders: ["x", "y"] });
  const bystanders = [`${RUN}-${team.n}-x`, `${RUN}-${team.n}-y`];
  assert.equal(Object.keys(await memberFlags(team)).length, 4);
  assert.equal((await adopt(team)).status, "adopted");
  assert.deepEqual(await courseBuilderGrants(team), sorted(team.members));
  assert.deepEqual(await Promise.all(bystanders.map(hasAccess)), [false, false]);
  assert.deepEqual(
    await memberFlags(team),
    Object.fromEntries([
      ...team.members.map((id) => [id, "false"]),
      ...bystanders.map((id) => [id, "false"]),
    ]),
  );
});

await test("a member removed in CourseBuilder loses access, even with teammates' grants live", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [owner, a, b] = team.members;
  assert.ok(owner && a && b);
  const adopted = await adopt(team);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  const bRow = await rows("SELECT * FROM egghead_Entitlement WHERE sourceId = ? AND userId = ?", [
    adopted.subscriptionId,
    b,
  ]);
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
  // Production's projection after the removal rewrote b's row with the same values.
  const bAfter = await rows("SELECT * FROM egghead_Entitlement WHERE sourceId = ? AND userId = ?", [
    adopted.subscriptionId,
    b,
  ]);
  assert.deepEqual(columns(bAfter), columns(bRow));
});

await test("the handover's projection is row for row what production persist writes", async () => {
  const shapes: Array<[string, string[], number]> = [
    ["owner only", ["owner"], 1],
    ["owner and two members", ["owner", "a", "b"], 3],
    ["the 12-member max case", ["owner", ...Array.from({ length: 11 }, (_, i) => `m${i}`)], 12],
  ];
  await mapInOrder(shapes, async ([name, members, seats]) => {
    const team = await importedTeam({ members });
    const adopted = await adopt(team, { snapshot: { seats } });
    assert.equal(adopted.status, "adopted", name);
    if (adopted.status !== "adopted") return;
    const projection = async () =>
      (
        await rows(
          "SELECT id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt, deletedAt FROM egghead_Entitlement WHERE sourceType = 'stripe_subscription' AND sourceId = ? ORDER BY id",
          [adopted.subscriptionId],
        )
      ).map((row) => JSON.stringify(row));
    const handoverRows = await projection();
    assert.equal(handoverRows.length, members.length, name);
    // Production persist, from the stored state, on the production writer.
    await production.transaction(async (transaction) => {
      const locked = await lockRow(transaction, adopted.subscriptionId);
      if (!locked) throw new Error("adopted row missing");
      const stored = await decodeLocked(transaction, locked);
      await persist(transaction, stored, stored.state, NOW);
    });
    assert.deepEqual(await projection(), handoverRows, name);
  });
});

await test("adopting one team leaves every neighbour byte-for-byte unchanged, and so does its release", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const neighbour = await importedTeam({ members: ["owner", "a"] });
  const adoptedNeighbour = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(adoptedNeighbour)).status, "adopted");
  // Another customer already known to CourseBuilder.
  await pool.query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'it-account', ?, 1)",
    [`mc-other-${RUN}`, neighbour.owner, `cus_other_${RUN}`],
  );
  const before = await dump();
  assert.equal((await adopt(team)).status, "adopted");
  const adoptedKeys = changed(before, await dump());
  assert.ok(adoptedKeys.length > 0);
  await assertOnlyTeamChanged(team, adoptedKeys);

  const beforeRelease = await dump();
  assert.equal((await release(team)).status, "released");
  const releasedKeys = changed(beforeRelease, await dump());
  assert.ok(releasedKeys.length > 0);
  await assertOnlyTeamChanged(team, releasedKeys);
});

await test("every hold writes nothing at all and names its reason", async () => {
  const cases: Array<[string, () => Promise<unknown>, unknown]> = [];
  const hold = (name: string, run: () => Promise<unknown>, ...holds: string[]) =>
    cases.push([name, run, { status: "held", holds }]);

  const unmapped = await importedTeam({ members: ["owner", "a", "b"] });
  hold("Rails counts another member", () => adopt(unmapped, { holders: 4 }), "roster_unmapped");
  const crowded = await importedTeam({ members: ["owner", "a", "b"] });
  hold("over capacity", () => adopt(crowded, { snapshot: { seats: 2 } }), "seats_over_capacity");
  const twoOwners = await importedTeam({ members: ["owner", "a"], owners: ["owner", "a"] });
  hold("two owners", () => adopt(twoOwners), "owner_not_unique");
  const unpaid = await importedTeam({ members: ["owner", "a"] });
  hold("unpaid", () => adopt(unpaid, { snapshot: { status: "unpaid" } }), "status_not_eligible");
  const lapsed = await importedTeam({ members: ["owner", "a"] });
  hold(
    "past due beyond paid-through",
    () =>
      adopt(lapsed, {
        snapshot: { status: "past_due", currentPeriodEnd: Math.floor(NOW / 1000) - 60 },
      }),
    "not_paid_through",
  );
  const unreported = await importedTeam({ members: ["owner", "a"] });
  hold(
    "seats unreported",
    () => adopt(unreported, { snapshot: { seatsReported: false } }),
    "seats_unreported",
  );
  const inFlight = await importedTeam({ members: ["owner", "a"] });
  hold("billing in flight", () => adopt(inFlight, { billingInFlight: true }), "billing_in_flight");
  const scheduled = await importedTeam({ members: ["owner", "a"] });
  hold("schedule attached", () => adopt(scheduled, { scheduleActive: true }), "schedule_active");

  const mixed = await importedTeam({ members: ["owner", "a"] });
  await pool.query("INSERT INTO egghead_Organization (id, name) VALUES (?, 'elsewhere')", [
    `${mixed.organizationId}_x`,
  ]);
  await importedGrants({ organizationId: `${mixed.organizationId}_x`, sourceId: mixed.sourceId }, [
    [`eh_ent_${RUN}_mixed`, null, null],
  ]);
  hold(
    "grants across organizations",
    () => adopt(mixed),
    "mixed_organizations",
    "organization_grant_not_unique",
  );
  const duplicate = await importedTeam({ members: ["owner", "a"] });
  const [, dupA] = duplicate.members;
  assert.ok(dupA);
  await importedGrants(duplicate, [[`eh_ent_${RUN}_dup`, dupA, `eh_orgmem_${dupA}`]]);
  hold("a member with two grants", () => adopt(duplicate), "duplicate_member");
  // Sol B1 / Opus B1: a grant for an unflagged bystander stands in for a flagged member.
  const swapped = await importedTeam({ members: ["owner", "a"], bystanders: ["x"] });
  const swappedX = `${RUN}-${swapped.n}-x`;
  await importedGrants(swapped, [[`eh_ent_${swappedX}`, swappedX, `eh_orgmem_${swappedX}`]]);
  await pool.query("UPDATE egghead_Entitlement SET deletedAt = NOW(3) WHERE id = ?", [
    `eh_ent_${swapped.members[1] ?? ""}`,
  ]);
  // Rails' members are still owner and a, so the roster has drifted by identity too (M1).
  hold(
    "grant users and flag users differ",
    () => adopt(swapped),
    "roster_drift",
    "roster_mismatch",
  );
  const shared = await importedTeam({ members: ["owner", "a"] });
  await pool.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, sourceType, sourceId, expiresAt) VALUES (?, 'egghead_all_access_subscription', NULL, ?, 'rails_account_subscription', '999999999', ?)",
    [`eh_ent_${RUN}_shared`, shared.organizationId, new Date(PERIOD_END * 1000)],
  );
  hold("another source on the organization", () => adopt(shared), "organization_shared");
  const crowdedReads = await importedTeam({ members: ["owner", "a"] });
  await importedGrants(
    crowdedReads,
    Array.from({ length: 400 }, (_, i) => [`eh_ent_${RUN}_bulk_${i}`, null, null] as const),
  );
  hold(
    "a locking read at its limit",
    () => adopt(crowdedReads),
    "organization_grant_not_unique",
    "read_truncated",
    // The bulk rows sort first, so the truncated read also misses the members.
    "roster_drift",
    "roster_mismatch",
    // 400 grants to close is also past the writer's id limit (r2 N1).
    "roster_too_large",
    "roster_unmapped",
  );
  const stale = await importedTeam({ members: ["owner", "a"] });
  await pool.query("UPDATE egghead_Entitlement SET expiresAt = ? WHERE id = ?", [
    new Date(NOW - 1000),
    `eh_ent_${RUN}_${stale.n}_org`,
  ]);
  hold("a stale grant", () => adopt(stale), "stale_grant");
  const taken = await importedTeam({ members: ["owner", "a"] });
  await pool.query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'it-account', ?, 1)",
    [`mc-taken-${RUN}`, `${RUN}-someone-else`, taken.customerId],
  );
  hold("customer owned by another user", () => adopt(taken), "customer_owner_conflict");

  // r2 F-d: the data-shape holds write nothing in MySQL too.
  const misbound = await importedTeam({ members: ["owner", "a"] });
  await pool.query("UPDATE egghead_Entitlement SET organizationMembershipId = ? WHERE id = ?", [
    `eh_orgmem_${misbound.owner}`,
    `eh_ent_${misbound.members[1] ?? ""}`,
  ]);
  hold("a grant bound to someone else's membership", () => adopt(misbound), "membership_mismatch");
  const undecodable = await importedTeam({ members: ["owner", "a"], bystanders: ["x"] });
  await pool.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountOwnerRole', 'yes') WHERE id = ?",
    [`eh_orgmem_${RUN}-${undecodable.n}-x`],
  );
  hold("a membership whose roles don't decode", () => adopt(undecodable), "membership_malformed");
  // r2 N1: 100 members plus the organization grant is 101 ids in one statement.
  const full = await importedTeam({
    members: ["owner", ...Array.from({ length: 99 }, (_, i) => `m${i}`)],
  });
  hold(
    "a full 100-member team",
    () => adopt(full, { snapshot: { seats: 100 } }),
    "roster_too_large",
  );
  const noMap = await importedTeam({ members: ["owner", "a"], mapped: false });
  cases.push(["no map row", () => adopt(noMap), { status: "not-mapped" }]);
  const railsOwned = await importedTeam({ members: ["owner", "a"] });
  cases.push([
    "Rails still owns it",
    () => adopt(railsOwned, { owner: "rails" }),
    { status: "not-owner" },
  ]);

  await mapInOrder(cases, async ([name, run, expected]) => {
    const before = await dump();
    assert.deepEqual(await run(), expected, name);
    assert.deepEqual(changed(before, await dump()), [], name);
  });
});

await test("a crash at any adoption write leaves every row as it was, and a retry adopts", async () => {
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
    const before = await dump();
    try {
      await assert.rejects(adopt(team), /crash/, name);
    } finally {
      // Removes only the trigger this run created above.
      await pool.query(`DROP TRIGGER ${trigger}`);
    }
    assert.deepEqual(changed(before, await dump()), [], name);
    assert.equal((await adopt(team)).status, "adopted", name);
    assert.deepEqual(await courseBuilderGrants(team), sorted(team.members), name);
  });
});

await test("a handback restores exactly what adoption recorded, drift included, and can hand over again", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [owner, a, b] = team.members;
  assert.ok(owner && a && b);
  const railsState = {
    flags: await memberFlags(team),
    access: await accessOf(team.people),
  };
  const adopted = await adopt(team);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  const inviteKey = async () => {
    const [row] = await rows("SELECT fields FROM egghead_Subscription WHERE id = ?", [
      adopted.subscriptionId,
    ]);
    return teamInviteKey(row?.["fields"]);
  };
  // Nobody was invited here before the first handover.
  assert.equal(await inviteKey(), null);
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
      await store.assignSeat(
        {
          subscriptionId: adopted.subscriptionId,
          ownerId: owner,
          userId: newcomer,
        },
        null,
      )
    ).status,
    "assigned",
  );

  assert.deepEqual(await release(team, { owner: "cb" }), { status: "not-owner" });
  // R8: the ownership read must be about this subscription's customer.
  assert.deepEqual(await release(team, { customerId: `cus_other_${RUN}` }), {
    status: "not-owner",
  });
  assert.deepEqual(await release(team), {
    status: "released",
    subscriptionId: adopted.subscriptionId,
    addedInCourseBuilder: 1,
    removedInCourseBuilder: 1,
  });
  assert.deepEqual(await courseBuilderGrants(team), []);
  // Exactly the pre-adoption grants and flags, b included: Rails still lists them.
  assert.deepEqual(await liveImported(team), sorted(["(organization)", owner, a, b]));
  const flags = await memberFlags(team);
  assert.deepEqual(Object.fromEntries(team.people.map((id) => [id, flags[id]])), railsState.flags);
  assert.deepEqual(await accessOf(team.people), railsState.access);
  // The newcomer was CourseBuilder's only; Support adds them in Rails by hand.
  assert.equal(await hasAccess(newcomer), false);
  // R8: the reopened grants run to Stripe's fresh period end, not the stored one.
  const expiries = await rows(
    "SELECT DISTINCT DATE_FORMAT(expiresAt, '%Y-%m-%d %H:%i:%s') AS at FROM egghead_Entitlement WHERE sourceType = 'rails_account_subscription' AND sourceId = ?",
    [team.sourceId],
  );
  // Drizzle stores DATETIME as UTC wall-clock text (production's session is UTC too).
  assert.deepEqual(
    expiries.map((row) => z.string().parse(row["at"])),
    [new Date(FRESH_PERIOD_END * 1000).toISOString().slice(0, 19).replace("T", " ")],
  );
  const settled = await dump();
  assert.deepEqual(await release(team), { status: "already-released" });
  assert.deepEqual(changed(settled, await dump()), []);

  // A second handover adopts the Rails roster as it now stands, and earlier invitations end.
  const firstTime = await inviteKey();
  assert.deepEqual(rowOf(await adopt(team)), {
    status: "adopted",
    subscriptionId: adopted.subscriptionId,
  });
  assert.deepEqual(await courseBuilderGrants(team), sorted([owner, a, b]));
  assert.deepEqual(await liveImported(team), []);
  assert.ok(firstTime);
  assert.match((await inviteKey()) ?? "", /^[0-9a-f-]{36}$/);
  assert.notEqual(await inviteKey(), firstTime);
});

await test("a handback holds, writing nothing, without a fresh period end or when a recorded row moved", async () => {
  const noPeriod = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(noPeriod)).status, "adopted");
  const moved = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(moved)).status, "adopted");
  await pool.query("INSERT INTO egghead_Organization (id, name) VALUES (?, 'elsewhere')", [
    `${moved.organizationId}_y`,
  ]);
  await pool.query("UPDATE egghead_Entitlement SET organizationId = ? WHERE id = ?", [
    `${moved.organizationId}_y`,
    `eh_ent_${RUN}_${moved.n}_org`,
  ]);
  const cases: Array<[string, () => Promise<unknown>, unknown]> = [
    [
      "no period end",
      () => release(noPeriod, { periodEnd: null }),
      { status: "held", holds: ["period_end_unknown"] },
    ],
    [
      "a recorded grant moved",
      () => release(moved),
      { status: "held", holds: ["restore_mismatch"] },
    ],
  ];
  await mapInOrder(cases, async ([name, run, expected]) => {
    const before = await dump();
    assert.deepEqual(await run(), expected, name);
    assert.deepEqual(changed(before, await dump()), [], name);
  });
});

await test("a crash at any handback write leaves the adopted team as it was, and a retry releases", async () => {
  const steps: Array<[string, (team: Team, subscriptionId: string, trigger: string) => string]> = [
    [
      "closing CourseBuilder grants",
      (_team, subscriptionId, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON egghead_Entitlement FOR EACH ROW BEGIN IF OLD.sourceId = '${subscriptionId}' AND NEW.deletedAt IS NOT NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
    [
      "reopening imported grants",
      (team, _id, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON egghead_Entitlement FOR EACH ROW BEGIN IF OLD.sourceId = '${team.sourceId}' AND NEW.deletedAt IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
    [
      "restoring member flags",
      (team, _id, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON egghead_OrganizationMembership FOR EACH ROW BEGIN IF NEW.organizationId = '${team.organizationId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
    [
      "recording the handback",
      (_team, subscriptionId, trigger) =>
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON egghead_Subscription FOR EACH ROW BEGIN IF OLD.id = '${subscriptionId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'crash'; END IF; END`,
    ],
  ];
  await mapInOrder([...steps.entries()], async ([index, [name, create]]) => {
    const team = await importedTeam({ members: ["owner", "a", "b"] });
    const adopted = await adopt(team);
    assert.equal(adopted.status, "adopted", name);
    if (adopted.status !== "adopted") return;
    const trigger = `${RUN}_release_crash_${index}`;
    await pool.query(create(team, adopted.subscriptionId, trigger));
    const before = await dump();
    try {
      await assert.rejects(release(team), /crash/, name);
    } finally {
      // Removes only the trigger this run created above.
      await pool.query(`DROP TRIGGER ${trigger}`);
    }
    assert.deepEqual(changed(before, await dump()), [], name);
    assert.equal((await release(team)).status, "released", name);
    assert.deepEqual(await liveImported(team), sorted(["(organization)", ...team.members]), name);
  });
});

await test("a re-adoption with another customer or product holds and writes nothing (R9)", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(team)).status, "adopted");
  assert.equal((await release(team)).status, "released");
  const cases: Array<[string, () => Promise<unknown>]> = [
    ["another customer", () => adopt(team, { customerId: `cus_${RUN}_moved` })],
    ["another product", () => adopt(team, { productId: OTHER_PRODUCT })],
  ];
  await mapInOrder(cases, async ([name, run]) => {
    const before = await dump();
    assert.deepEqual(await run(), { status: "held", holds: ["readoption_identity_changed"] }, name);
    assert.deepEqual(changed(before, await dump()), [], name);
  });
});

await test("an identity collision is a value-free data error that writes nothing", async () => {
  const FIXED_MESSAGES = new Set([
    "The Stripe subscription already has a non-handover row",
    "The row was adopted from another Rails source",
    "The handover product has no single active merchant product",
    "The adopted row belongs to another customer",
    "The handover record does not decode",
  ]);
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
  // 4. r2 F-c: already adopted, but the ownership read names another customer.
  const adoptedElsewhere = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(adoptedElsewhere)).status, "adopted");
  // 5. r3 F1: an adopted row whose handover record no longer decodes.
  const corrupted = await importedTeam({ members: ["owner", "a"] });
  const corruptedRow = await adopt(corrupted);
  assert.equal(corruptedRow.status, "adopted");
  if (corruptedRow.status !== "adopted") return;
  await pool.query(
    "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.handover.closedGrants', 'x') WHERE id = ?",
    [corruptedRow.subscriptionId],
  );

  const cases: Array<[string, Team, () => Promise<unknown>, string]> = [
    [
      "a CourseBuilder-born row",
      sold,
      () => adopt(sold),
      "The Stripe subscription already has a non-handover row",
    ],
    [
      "another Rails source",
      moved,
      () => adopt(moved),
      "The row was adopted from another Rails source",
    ],
    [
      "no merchant product",
      unpriced,
      () => adopt(unpriced, { productId: `missing-${RUN}` }),
      "The handover product has no single active merchant product",
    ],
    [
      "adopted for another customer",
      adoptedElsewhere,
      () => adopt(adoptedElsewhere, { customerId: `cus_${RUN}_elsewhere` }),
      "The adopted row belongs to another customer",
    ],
    [
      "a handover record that does not decode",
      corrupted,
      () => adopt(corrupted),
      "The handover record does not decode",
    ],
  ];
  await mapInOrder(cases, async ([name, team, run, message]) => {
    const before = await dump();
    const error = await run().then(
      () => assert.fail(`${name}: adopted instead of colliding`),
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof SubscriptionDataError, name);
    assert.equal(error.code, "handover-identity-collision", name);
    // Fixed text only: no Stripe, Rails, organization or user value.
    assert.ok(FIXED_MESSAGES.has(error.message), name);
    assert.equal(error.message, message, name);
    assert.deepEqual(changed(before, await dump()), [], name);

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
});

await test("a seatless owner with no members adopts and hands back; nobody's access changes (r2 N2)", async () => {
  const team = await importedTeam({ members: [], owners: ["owner"] });
  const railsState = { access: await accessOf(team.people), flags: await memberFlags(team) };
  assert.equal((await adopt(team)).status, "adopted");
  assert.deepEqual(await courseBuilderGrants(team), []);
  assert.deepEqual(await liveImported(team), []);
  assert.deepEqual(await memberFlags(team), railsState.flags);
  assert.deepEqual(await accessOf(team.people), railsState.access);
  assert.equal((await release(team)).status, "released");
  assert.deepEqual(await liveImported(team), ["(organization)"]);
  assert.deepEqual(await memberFlags(team), railsState.flags);
  assert.deepEqual(await accessOf(team.people), railsState.access);
});

await test("a handback holds, writing nothing, on a moved CourseBuilder grant or a reassigned membership (r2 N4, N5)", async () => {
  const cbMoved = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(cbMoved)).status, "adopted");
  await pool.query("INSERT INTO egghead_Organization (id, name) VALUES (?, 'elsewhere')", [
    `${cbMoved.organizationId}_z`,
  ]);
  await pool.query(
    "UPDATE egghead_Entitlement SET organizationId = ? WHERE sourceType = 'stripe_subscription' AND sourceId = ? AND userId = ?",
    [
      `${cbMoved.organizationId}_z`,
      handoverRowIds(cbMoved.stripeSubscriptionId, cbMoved.customerId).subscription,
      cbMoved.owner,
    ],
  );
  const reassigned = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(reassigned)).status, "adopted");
  const stranger = `${RUN}-${reassigned.n}-stranger`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
    stranger,
    `${stranger}@example.test`,
  ]);
  await pool.query("UPDATE egghead_OrganizationMembership SET userId = ? WHERE id = ?", [
    stranger,
    `eh_orgmem_${reassigned.members[1] ?? ""}`,
  ]);
  const cases: Array<[string, Team]> = [
    ["a CourseBuilder grant in another organization", cbMoved],
    ["a recorded membership now someone else's", reassigned],
  ];
  await mapInOrder(cases, async ([name, team]) => {
    const before = await dump();
    assert.deepEqual(await release(team), { status: "held", holds: ["restore_mismatch"] }, name);
    assert.deepEqual(changed(before, await dump()), [], name);
  });
  assert.equal(await hasAccess(stranger), false);
});

await test("a re-adoption holds, writing nothing, when its CourseBuilder grant moved organization (r2 N3)", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(team)).status, "adopted");
  assert.equal((await release(team)).status, "released");
  await pool.query("INSERT INTO egghead_Organization (id, name) VALUES (?, 'elsewhere')", [
    `${team.organizationId}_w`,
  ]);
  await pool.query(
    "UPDATE egghead_Entitlement SET organizationId = ? WHERE sourceType = 'stripe_subscription' AND sourceId = ? AND userId = ?",
    [
      `${team.organizationId}_w`,
      handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription,
      team.owner,
    ],
  );
  const before = await dump();
  assert.deepEqual(await adopt(team), {
    status: "held",
    holds: ["readoption_organization_changed"],
  });
  assert.deepEqual(changed(before, await dump()), []);
});

await test("adoption reads the clock after its locks: a lock wait past paid-through holds (r2 N6)", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  let now = NOW;
  const timed = createHandoverStore(getHandoverDatabase(), () => now);
  const blocker = await pool.getConnection();
  await blocker.beginTransaction();
  await blocker.query(
    "SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ? FOR UPDATE",
    [team.stripeSubscriptionId],
  );
  const before = await dump();
  const pending = timed.adoptHandedOver({
    stripeSubscriptionId: team.stripeSubscriptionId,
    productId: PRODUCT,
    railsHolders: team.members.length,
    railsHolderIds: team.railsIds,
    billingInFlight: false,
    scheduleActive: false,
    snapshot: snapshot(team),
    readOwnership: async () => ({ owner: "cb", stripeCustomerId: team.customerId }),
  });
  try {
    // Wait until the adoption is blocked on the map lock, then let time pass it by.
    await waitFor(async () => {
      // A primary-key FOR UPDATE that waits shows in the process list, not as LOCK WAIT.
      const waiting = await rows(
        "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE COMMAND = 'Query' AND INFO LIKE 'SELECT sourceId FROM GrantSubscriptionMap%FOR UPDATE' AND INFO LIKE ?",
        [`%${team.stripeSubscriptionId}%`],
      );
      return Number(waiting[0]?.["n"]) > 0;
    });
    now = PERIOD_END * 1000 + 1000;
  } finally {
    await blocker.rollback();
    blocker.release();
  }
  assert.deepEqual(await pending, { status: "held", holds: ["not_paid_through", "stale_grant"] });
  assert.deepEqual(changed(before, await dump()), []);
});

await test("after a handback, a webhook or a seat command reprojects nothing, whatever the marker says (r2 F-a)", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  const adopted = await adopt(team);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  assert.equal((await release(team)).status, "released");
  const settled = await dump();
  // The marker says Rails after a handback; even a drifted CourseBuilder marker changes nothing.
  await mapInOrder(["rails", "cb"] as const, async (owner) =>
    assert.deepEqual(
      await store.reconcile(snapshot(team, { seats: 5 }), {
        owner,
        stripeCustomerId: team.customerId,
      }),
      { status: "not-owner", subscriptionId: null },
      owner,
    ),
  );
  assert.equal(
    (
      await store.removeSeat({
        subscriptionId: adopted.subscriptionId,
        ownerId: team.owner,
        userId: team.members[1] ?? "",
      })
    ).status,
    "not-found",
  );
  assert.deepEqual(changed(settled, await dump()), []);
});

await test("a re-adoption holds, writing nothing, when its closed CourseBuilder grant changed type (r3 B4)", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(team)).status, "adopted");
  assert.equal((await release(team)).status, "released");
  await pool.query(
    "UPDATE egghead_Entitlement SET entitlementType = 'some_other_type' WHERE sourceType = 'stripe_subscription' AND sourceId = ? AND userId = ?",
    [handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription, team.owner],
  );
  const before = await dump();
  assert.deepEqual(await adopt(team), {
    status: "held",
    holds: ["readoption_identity_changed"],
  });
  assert.deepEqual(changed(before, await dump()), []);
});

await test("a handback holds, writing nothing, when a recorded membership's fields are not an object (r3 B5)", async () => {
  await mapInOrder(["CAST('5' AS JSON)", "JSON_ARRAY()", "CAST('null' AS JSON)"], async (value) => {
    const team = await importedTeam({ members: ["owner", "a"] });
    assert.equal((await adopt(team)).status, "adopted", value);
    await pool.query(`UPDATE egghead_OrganizationMembership SET fields = ${value} WHERE id = ?`, [
      `eh_orgmem_${team.members[1] ?? ""}`,
    ]);
    const before = await dump();
    assert.deepEqual(
      await release(team),
      { status: "held", holds: ["membership_malformed"] },
      value,
    );
    assert.deepEqual(changed(before, await dump()), [], value);
  });
});

await test("after a handback, assigning a seat and inviting are refused before any Stripe read (r3 F3)", async () => {
  const team = await importedTeam({ members: ["owner", "a"], bystanders: ["x"] });
  const adopted = await adopt(team);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  assert.equal((await release(team)).status, "released");
  let stripeReads = 0;
  const watched = createSubscriptionStore(
    production,
    () => NOW,
    async () => {
      stripeReads++;
      return true;
    },
  );
  const settled = await dump();
  const seat = {
    subscriptionId: adopted.subscriptionId,
    ownerId: team.owner,
    userId: `${RUN}-${team.n}-x`,
  };
  assert.equal((await watched.assignSeat(seat, null)).status, "not-found");
  assert.equal(
    (await watched.removeSeat({ ...seat, userId: team.members[1] ?? "" })).status,
    "not-found",
  );
  assert.equal(
    (
      await watched.prepareReduction({
        subscriptionId: adopted.subscriptionId,
        ownerId: team.owner,
        seats: 2,
        retainedUserIds: [],
      })
    ).status,
    "not-found",
  );
  assert.equal(await watched.owns({ subscriptionId: adopted.subscriptionId }), false);
  assert.equal(stripeReads, 0);
  assert.equal(await hasAccess(seat.userId), false);
  assert.deepEqual(changed(settled, await dump()), []);
});

await test("a handover key that doesn't decode refuses reconcile and commands, and alerts (r3 B1)", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  const adopted = await adopt(team);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  await pool.query(
    "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.handover', JSON_OBJECT('state', 'released')) WHERE id = ?",
    [adopted.subscriptionId],
  );
  const before = await dump();
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    assert.deepEqual(
      await store.reconcile(snapshot(team, { seats: 5 }), {
        owner: "cb",
        stripeCustomerId: team.customerId,
      }),
      { status: "not-owner", subscriptionId: null },
    );
    assert.equal(
      (
        await store.removeSeat({
          subscriptionId: adopted.subscriptionId,
          ownerId: team.owner,
          userId: team.members[1] ?? "",
        })
      ).status,
      "not-found",
    );
  } finally {
    console.error = original;
  }
  const alerts = lines.filter((line) => line.includes("alert=handover-record-malformed"));
  assert.equal(alerts.length, 2);
  // Value-free: the subscription id only, no record content.
  assert.ok(alerts.every((line) => !line.includes(team.owner) && !line.includes(team.customerId)));
  assert.deepEqual(changed(before, await dump()), []);
});

await test("a handback of a record with empty lists is malformed: refused, alerted, nothing written (r4 B1)", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  const adopted = await adopt(team);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  await pool.query(
    "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.handover.closedGrants', JSON_ARRAY(), '$.handover.clearedMemberships', JSON_ARRAY()) WHERE id = ?",
    [adopted.subscriptionId],
  );
  const before = await dump();
  const error = await release(team).then(
    () => assert.fail("handed back a record adoption never wrote"),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof SubscriptionDataError);
  assert.equal(error.message, "The handover record does not decode");
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    assert.deepEqual(
      await store.reconcile(snapshot(team, { seats: 5 }), {
        owner: "cb",
        stripeCustomerId: team.customerId,
      }),
      { status: "not-owner", subscriptionId: null },
    );
  } finally {
    console.error = original;
  }
  assert.equal(lines.filter((line) => line.includes("alert=handover-record-malformed")).length, 1);
  assert.deepEqual(changed(before, await dump()), []);
});

// S5 runner, ruling 1: `previewHandover` runs adoption's reads and plan with no
// lock and no write, on select-only allowlist entries.
const { HANDOVER_WRITER } = await import("../apps/web/src/subscriptions/handover-statements");
const { membershipConnection } = await import("../apps/web/src/subscriptions/writer-connection");
const { statementTemplate } = await import("../apps/web/src/subscriptions/writer-statements");
const { drizzle } = await import("drizzle-orm/mysql2");
const dbSchema = await import("../apps/web/src/db/schema");

/** A handover store on the same allowlist that records every statement it sends. */
function recordingHandoverStore() {
  const seen: string[] = [];
  const guarded = membershipConnection(pool, {
    statement: (statement) => {
      seen.push(statementTemplate(statement));
      return HANDOVER_WRITER.statement(statement);
    },
    binds: HANDOVER_WRITER.binds,
  });
  const recorder = createHandoverStore(
    drizzle(guarded, { mode: "planetscale", schema: dbSchema }),
    () => NOW,
  );
  return { recorder, seen };
}

const preview = (
  recorder: ReturnType<typeof createHandoverStore>,
  team: Team,
  options: {
    holders?: number;
    railsHolderIds?: readonly string[];
    snapshot?: Partial<SubscriptionSnapshot>;
    billingInFlight?: boolean;
  } = {},
) =>
  recorder.previewHandover({
    stripeSubscriptionId: team.stripeSubscriptionId,
    productId: PRODUCT,
    railsHolders: options.holders ?? team.members.length,
    railsHolderIds: options.railsHolderIds ?? team.railsIds,
    billingInFlight: options.billingInFlight ?? false,
    scheduleActive: false,
    stripeCustomerId: team.customerId,
    snapshot: snapshot(team, options.snapshot),
  });

/** A plain read: a select with no lock, or the transaction's own begin and end. */
const plainRead = (statement: string) =>
  ["begin", "commit", "rollback"].includes(statement) ||
  (/^select /i.test(statement) && !/ for update$/i.test(statement));

await test("S5 runner: the preview predicts adoption, sends only plain selects, and writes nothing", async () => {
  const { recorder, seen } = recordingHandoverStore();
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const before = await dump();
  const predicted = await preview(recorder, team);
  assert.deepEqual(changed(before, await dump()), [], "the preview wrote nothing");
  assert.ok(seen.length > 0);
  assert.deepEqual(
    seen.filter((statement) => !plainRead(statement)),
    [],
    "every statement is a plain select",
  );
  const flagsBefore = await memberFlags(team);
  const importedBefore = await liveImported(team);
  const actual = await adopt(team);
  assert.equal(actual.status, "adopted");
  const flagsAfter = await memberFlags(team);
  assert.deepEqual(predicted, {
    status: "would-adopt",
    railsSourceId: team.sourceId,
    organizationId: team.organizationId,
    seats: 3,
    addedHere: 0,
    takenOffHere: 0,
    grantsWritten: (await courseBuilderGrants(team)).length,
    grantsClosed: importedBefore.length - (await liveImported(team)).length,
    membershipsCleared: Object.keys(flagsBefore).filter(
      (userId) => flagsBefore[userId] === "true" && flagsAfter[userId] === "false",
    ).length,
  });
  // Adoption reports what it wrote, which the database just showed (item 18).
  assert.deepEqual(actual.status === "adopted" && actual.counts, countsOf(predicted));
  // After adoption the preview reports it, still writing nothing.
  const adopted = await dump();
  assert.equal((await preview(recorder, team)).status, "already-adopted");
  assert.deepEqual(changed(adopted, await dump()), []);
  assert.deepEqual(
    seen.filter((statement) => !plainRead(statement)),
    [],
  );
});

await test("S5 runner: the preview holds for the same reasons adoption does, writing nothing", async () => {
  const { recorder, seen } = recordingHandoverStore();
  const cases: Array<[Team, Parameters<typeof preview>[2]]> = [
    [await importedTeam({ members: ["owner", "a", "b"] }), { holders: 4 }],
    [await importedTeam({ members: ["owner", "a", "b"] }), { snapshot: { seats: 2 } }],
    [await importedTeam({ members: ["owner", "a"] }), { billingInFlight: true }],
  ];
  const unmapped = await importedTeam({ members: ["owner", "a"], mapped: false });
  const before = await dump();
  const previews = await Promise.all(
    cases.map(([team, options]) => preview(recorder, team, options)),
  );
  assert.equal((await preview(recorder, unmapped)).status, "not-mapped");
  assert.deepEqual(changed(before, await dump()), [], "no preview wrote anything");
  assert.deepEqual(previews, [
    { status: "held", holds: ["roster_unmapped"] },
    { status: "held", holds: ["seats_over_capacity"] },
    { status: "held", holds: ["billing_in_flight"] },
  ]);
  const adopted = await Promise.all(cases.map(([team, options]) => adopt(team, options)));
  assert.deepEqual(adopted, previews, "adoption holds for exactly the previewed reasons");
  assert.deepEqual(
    seen.filter((statement) => !plainRead(statement)),
    [],
  );
});

await test("S5 runner: the preview takes no lock, so it never waits on adoption's locks", async () => {
  const { recorder } = recordingHandoverStore();
  const team = await importedTeam({ members: ["owner", "a"] });
  const holder = await pool.getConnection();
  try {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ? FOR UPDATE",
      [team.stripeSubscriptionId],
    );
    await holder.query(
      "SELECT id FROM egghead_Entitlement WHERE organizationId = ? AND deletedAt IS NULL FOR UPDATE",
      [team.organizationId],
    );
    const timeout = new Promise<"blocked">((resolve) => {
      setTimeout(() => resolve("blocked"), 3000).unref();
    });
    const result = await Promise.race([
      preview(recorder, team).then((value) => value.status),
      timeout,
    ]);
    assert.equal(result, "would-adopt");
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
});

// S5 runner §5: the over-capacity backstop. The entry alert is dropped by
// writing the over-capacity state directly; the sweep raises it again.
await test("S5 runner: the sweep alerts once for an adopted team over its seats, and not for one at capacity or released", async () => {
  const localId = (team: Team) =>
    handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription;
  const setSeats = (team: Team, seats: number) =>
    pool.query(
      "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.membershipState.seats', ?) WHERE id = ?",
      [seats, localId(team)],
    );
  const over = await importedTeam({ members: ["owner", "a", "b"] });
  const atCapacity = await importedTeam({ members: ["owner", "a", "b"] });
  const released = await importedTeam({ members: ["owner", "a", "b"] });
  const adopted = await Promise.all([over, atCapacity, released].map((team) => adopt(team)));
  assert.deepEqual(
    adopted.map((result) => result.status),
    ["adopted", "adopted", "adopted"],
  );
  assert.equal((await release(released)).status, "released");
  await setSeats(over, 2);
  await setSeats(atCapacity, 3);
  await setSeats(released, 1);

  const lines: string[] = [];
  const receipts: string[] = [];
  const original = console.error;
  const originalInfo = console.info;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.info = (...args: unknown[]) => {
    receipts.push(args.map(String).join(" "));
  };
  const before = await dump();
  try {
    const result = await sweepOverCapacity();
    const mine = new Set([over, atCapacity, released].map(localId));
    assert.deepEqual(
      result.overCapacity.filter((id) => mine.has(id)),
      [localId(over)],
    );
    assert.equal(result.undecodable, 0);
    assert.equal(result.truncated, false);
    // Chunk 3 r1 item 14: one count-only summary receipt per sweep, no ids.
    assert.deepEqual(
      receipts.filter((line) => line.includes("receipt=team-over-capacity-sweep")),
      [
        `[egghead-subscriptions] receipt=team-over-capacity-sweep ${JSON.stringify({
          scanned: result.scanned,
          overCapacity: result.overCapacity.length,
          undecodable: 0,
        })}`,
      ],
    );
  } finally {
    console.error = original;
    console.info = originalInfo;
  }
  assert.deepEqual(changed(before, await dump()), [], "the sweep writes nothing");
  const about = (team: Team) => lines.filter((line) => line.includes(localId(team)));
  assert.deepEqual(about(over), [
    `[egghead-subscriptions] alert=team-over-capacity {"subscriptionId":"${localId(over)}","via":"sweep"}`,
  ]);
  assert.deepEqual(about(atCapacity), []);
  assert.deepEqual(about(released), []);
});

await test("S5 runner: the sweep counts an undecodable adopted row and alerts when it stops at its limit", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(team)).status, "adopted");
  const id = handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription;
  await pool.query(
    "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.membershipState.seats', 'many') WHERE id = ?",
    [id],
  );
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const all = await sweepOverCapacity();
    assert.ok(all.undecodable >= 1);
    assert.ok(lines.some((line) => line.includes("alert=team-over-capacity-sweep-undecodable")));
    assert.ok(
      lines.every((line) => !line.includes(id)),
      "an undecodable row is counted, not named",
    );
    const capped = await sweepOverCapacity(undefined, 1);
    assert.equal(capped.truncated, true);
    assert.equal(capped.scanned, 1);
    assert.ok(
      lines.includes(
        '[egghead-subscriptions] alert=team-over-capacity-sweep-truncated {"limit":1}',
      ),
    );
  } finally {
    console.error = original;
    await pool.query(
      "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.membershipState.seats', 3) WHERE id = ?",
      [id],
    );
  }
});

// Sol chunk 1 r1 finding: on re-adoption the projection rows already exist
// (closed by the handback) and are reopened, not inserted. The preview must
// still predict exactly what adoption does.
await test("S5 runner: the preview predicts a re-adoption, whose projection rows are reopened, and writes nothing", async () => {
  const { recorder, seen } = recordingHandoverStore();
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const first = await adopt(team);
  assert.equal(first.status, "adopted");
  assert.equal((await release(team)).status, "released");
  assert.deepEqual(
    await courseBuilderGrants(team),
    [],
    "the handback closed CourseBuilder's grants",
  );
  const before = await dump();
  const predicted = await preview(recorder, team);
  assert.deepEqual(changed(before, await dump()), [], "the preview wrote nothing");
  assert.deepEqual(
    seen.filter((statement) => !plainRead(statement)),
    [],
  );
  const flagsBefore = await memberFlags(team);
  const importedBefore = await liveImported(team);
  const again = await adopt(team);
  assert.deepEqual(rowOf(again), rowOf(first), "the same subscription row, re-adopted");
  const flagsAfter = await memberFlags(team);
  assert.deepEqual(predicted, {
    status: "would-adopt",
    railsSourceId: team.sourceId,
    organizationId: team.organizationId,
    seats: 3,
    addedHere: 0,
    takenOffHere: 0,
    grantsWritten: (await courseBuilderGrants(team)).length,
    grantsClosed: importedBefore.length - (await liveImported(team)).length,
    membershipsCleared: Object.keys(flagsBefore).filter(
      (userId) => flagsBefore[userId] === "true" && flagsAfter[userId] === "false",
    ).length,
  });
  assert.equal(predicted.status === "would-adopt" && predicted.grantsWritten, 3);
  assert.deepEqual(again.status === "adopted" && again.counts, countsOf(predicted));
});

await test("S5 runner: on a re-adoption whose closed grant moved organization, the preview holds as adoption does", async () => {
  const { recorder } = recordingHandoverStore();
  const team = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(team)).status, "adopted");
  assert.equal((await release(team)).status, "released");
  await pool.query("INSERT INTO egghead_Organization (id, name) VALUES (?, 'elsewhere')", [
    `${team.organizationId}_p`,
  ]);
  await pool.query(
    "UPDATE egghead_Entitlement SET organizationId = ? WHERE sourceType = 'stripe_subscription' AND sourceId = ? AND userId = ?",
    [
      `${team.organizationId}_p`,
      handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription,
      team.owner,
    ],
  );
  const before = await dump();
  const predicted = await preview(recorder, team);
  assert.deepEqual(predicted, { status: "held", holds: ["readoption_organization_changed"] });
  assert.deepEqual(await adopt(team), predicted);
  assert.deepEqual(changed(before, await dump()), []);
});

type ResolveTeam = (
  ownerId: string,
) => Promise<{ readonly id: string; readonly stripeSubscriptionId: string } | null>;
const readBack = (team: Team, resolveTeam: ResolveTeam = getOwnedTeamSubscription) =>
  readBackHandover(team.stripeSubscriptionId, {
    db: getEggheadDatabase(),
    resolveTeam,
    now: () => NOW,
  });
const resolvesNothing: ResolveTeam = async () => null;

await test("S5 runner: the read-backs run in a transaction the server keeps read-only (chunk 3 r1 item 16)", async () => {
  const { sql } = await import("drizzle-orm");
  const team = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(team)).status, "adopted");
  const db = getEggheadDatabase();
  const original = db.transaction.bind(db);
  // MySQL's ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION, nothing else.
  const READ_ONLY_REFUSAL = 1792;
  const refusals: unknown[] = [];
  // After each read, try a harmless write in the very transaction it opened.
  const probe: typeof original = (run, config) =>
    original(async (transaction) => {
      const result = await run(transaction);
      refusals.push(
        await transaction
          .execute(sql`UPDATE egghead_Subscription SET status = status WHERE id = 'no-such-row'`)
          .then(
            () => "written",
            (error: unknown) => Reflect.get(Object(error), "errno"),
          ),
      );
      return result;
    }, config);
  db.transaction = probe;
  try {
    assert.deepEqual(await readBack(team), [], "it still reads an adoption back clean");
    await readBackRelease(team.stripeSubscriptionId, null);
    assert.equal(await readAdoptedPeriodEnd(team.stripeSubscriptionId), PERIOD_END);
    assert.ok(await readRestorationSet(team.stripeSubscriptionId));
    assert.equal(await countMapRows([team.stripeSubscriptionId]), 1);
    assert.ok((await readConnectionUser()).length > 0);
    assert.ok(await readRoster(team.sourceId));
    assert.equal(await countWithoutAccount(team.railsIds), 0);
  } finally {
    db.transaction = original;
  }
  assert.deepEqual(
    refusals,
    Array.from({ length: 8 }, () => READ_ONLY_REFUSAL),
    "the server refused the write in all seven, as read-only",
  );
});

await test("S5 runner: the renewal read gives the adopted row's period end, and nothing once released (chunk 4c)", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  assert.equal(await readAdoptedPeriodEnd(team.stripeSubscriptionId), null, "not adopted yet");
  assert.equal((await adopt(team)).status, "adopted");
  assert.equal(await readAdoptedPeriodEnd(team.stripeSubscriptionId), PERIOD_END);
  assert.equal((await release(team)).status, "released");
  assert.equal(await readAdoptedPeriodEnd(team.stripeSubscriptionId), null, "released");
});

await test("/team dates a taken-over seat from when the person joined, not from the plan's first day", async () => {
  const PLAN_DAY = "2025-02-01T00:00:00.000Z";
  const JOINED = "2026-05-04T00:00:00.000Z";
  const n = ++sequence;
  const railsId = (index: number) => `2${RUN_NUMBER}${n}${index}`;
  const railsIds = [railsId(1), railsId(2), railsId(3)];
  const [ownerRails, lateRails, undatedRails] = railsIds;
  assert.ok(ownerRails && lateRails && undatedRails);
  const [sourceId, accountId] = [railsId(8), railsId(9)];
  const source = railsExport(
    [
      {
        ...subscription(
          sourceId,
          accountId,
          "active",
          4,
          new Date(PERIOD_END * 1000).toISOString(),
          [member(`${ownerRails}5`, ownerRails, { member: true, owner: true })],
        ),
        createdAt: PLAN_DAY,
        members: [
          {
            ...member(`${ownerRails}5`, ownerRails, { member: true, owner: true }),
            createdAt: PLAN_DAY,
          },
          {
            ...member(`${lateRails}5`, lateRails, { member: true, owner: false }),
            createdAt: JOINED,
          },
          // Only a role in Rails, and no row that says since when.
          { ...member(null, undatedRails, { member: true, owner: false }), createdAt: null },
        ],
      },
    ],
    NOW,
    railsIds,
  );

  // The real import, then the real handover.
  process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] ??= "synthetic-handover-fixture-key";
  // The import reads the block list: both hand-applied files, unless an earlier suite did it.
  await pool.query(
    sqlFile("erasure-suppression").replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "),
  );
  const blockList = await rows("SHOW COLUMNS FROM egghead_ErasureSuppression");
  if (!blockList.some((column) => column["Field"] === "railsReturnedAt"))
    await pool.query(sqlFile("returned-payer-lift").split(";\n\n")[0] ?? "");
  const { ops } = analyze(source, EMPTY, NOW).plan;
  const cursor = newCursor(
    { exportSha256: "0".repeat(64), database: "fixture", planSha256: planSha256(ops), ops },
    new Date(NOW).toISOString(),
  );
  await applyDeltaOps(getEggheadDatabase(), ops, cursor, {
    batchSize: 50,
    now: () => new Date(NOW),
    saveCursor: async () => {},
  });
  const members = railsIds.map((id) => projectionIds.user(id));
  const [owner, late, undated] = members;
  assert.ok(owner && late && undated);
  const team: Team = {
    n,
    owner,
    members,
    people: members,
    railsIds,
    railsIdOf: new Map(members.map((id, index) => [id, railsIds[index] ?? ""])),
    sourceId,
    organizationId: projectionIds.organization(accountId),
    stripeSubscriptionId: `sub_${RUN}x${n}`,
    customerId: `cus_${RUN}x${n}`,
  };
  await pool.query(
    "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
    [team.stripeSubscriptionId, sourceId],
  );
  // A later membership of some other organization says nothing about this team.
  await pool.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId, createdAt) VALUES (?, ?, ?, ?, '2026-10-01')",
    [`eh_orgmem_${RUN}_${n}_elsewhere`, `eh_org_${RUN}_${n}_elsewhere`, late, late],
  );
  const newcomer = `${RUN}-joins-here`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
    newcomer,
    `${newcomer}@example.test`,
  ]);
  /** Everybody's date in this order, and how many of them the log calls unknown. */
  const joined = async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (line: string) => void warnings.push(line);
    try {
      const from = new Date().toISOString();
      const page = await getOwnedTeamSubscription(owner);
      const dates = [owner, late, undated, newcomer].map((id) => {
        const at = page?.members.find(({ userId }) => userId === id)?.joinedAt.toISOString();
        return at !== undefined && at >= from ? "now" : at;
      });
      return [...dates, ...warnings];
    } finally {
      console.warn = original;
    }
  };
  const membershipOf = async (userId: string) => {
    const [found, ...more] = await rows(
      "SELECT createdAt FROM egghead_OrganizationMembership WHERE organizationId = ? AND userId = ?",
      [team.organizationId, userId],
    );
    assert.equal(more.length, 0);
    return z.date().parse(found?.["createdAt"]).toISOString();
  };
  assert.equal((await adopt(team, { snapshot: { seats: 4 } })).status, "adopted");

  const IMPORTED = new Date(NOW).toISOString();
  assert.deepEqual(await joined(), [PLAN_DAY, JOINED, IMPORTED, undefined]);

  // Somebody who joins here gets seat and membership in one go.
  assert.equal((await store.assignSeat(onTeamPage(team, newcomer), null)).status, "assigned");
  const joinedHere = await membershipOf(newcomer);
  assert.ok(joinedHere > IMPORTED);
  assert.deepEqual(await joined(), [PLAN_DAY, JOINED, IMPORTED, joinedHere]);

  // No date, a date ahead, or no membership at all: today. Also for who came after the move.
  const setDate = (userId: string, date: Date | null) =>
    pool.query(
      "UPDATE egghead_OrganizationMembership SET createdAt = ? WHERE organizationId = ? AND userId = ?",
      [date, team.organizationId, userId],
    );
  await setDate(newcomer, null);
  await setDate(undated, new Date("2037-01-01"));
  assert.deepEqual(await joined(), [PLAN_DAY, JOINED, "now", "now", unknown(2)]);
  await pool.query(
    "DELETE FROM egghead_OrganizationMembership WHERE organizationId = ? AND userId = ?",
    [team.organizationId, undated],
  );
  assert.deepEqual(await joined(), [PLAN_DAY, JOINED, "now", "now", unknown(2)]);

  // Two memberships of this team: the later one, and none of them if one has no date.
  const again = `eh_orgmem_${RUN}_${n}_again`;
  await pool.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId, createdAt) VALUES (?, ?, ?, ?, '2026-09-09')",
    [again, team.organizationId, late, late],
  );
  const returned = "2026-09-09T00:00:00.000Z";
  assert.deepEqual(await joined(), [PLAN_DAY, returned, "now", "now", unknown(2)]);
  await pool.query("UPDATE egghead_OrganizationMembership SET createdAt = NULL WHERE id = ?", [
    again,
  ]);
  assert.deepEqual(await joined(), [PLAN_DAY, "now", "now", "now", unknown(3)]);
  await pool.query("DELETE FROM egghead_OrganizationMembership WHERE id = ?", [again]);

  // A seat given later than the membership keeps its own day, also on a row without state.
  await pool.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId) VALUES (?, ?, ?, ?)",
    [`eh_orgmem_${RUN}_${n}_repaired`, team.organizationId, undated, undated],
  );
  await pool.query(
    "UPDATE egghead_OrganizationMembership SET createdAt = ? WHERE organizationId = ?",
    [new Date(JOINED), team.organizationId],
  );
  await pool.query(
    "UPDATE egghead_Entitlement SET createdAt = IF(userId = ?, '2026-08-01', ?) WHERE organizationId = ? AND sourceType = 'stripe_subscription'",
    [late, new Date(PLAN_DAY), team.organizationId],
  );
  await pool.query(
    "UPDATE egghead_Subscription SET fields = JSON_REMOVE(fields, '$.membershipState') WHERE organizationId = ?",
    [team.organizationId],
  );
  assert.deepEqual(await joined(), [JOINED, "2026-08-01T00:00:00.000Z", JOINED, JOINED]);
});

await test("S5 runner: the read-back passes an adoption, /team included, and names each broken fact", async () => {
  const clean = await importedTeam({ members: ["owner", "a", "b"] });
  assert.equal((await adopt(clean)).status, "adopted");
  assert.deepEqual(await readBack(clean), [], "a clean adoption reads back clean, /team resolving");
  assert.deepEqual(await readBack(clean, resolvesNothing), ["team-unresolved"]);

  const reopened = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(reopened)).status, "adopted");
  await pool.query(
    "UPDATE egghead_Entitlement SET deletedAt = NULL WHERE sourceType = 'rails_account_subscription' AND sourceId = ? AND userId IS NOT NULL",
    [reopened.sourceId],
  );
  assert.deepEqual(await readBack(reopened), ["imported-grants-open"]);

  const flagged = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(flagged)).status, "adopted");
  await pool.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountMemberRole', CAST('true' AS JSON)) WHERE id = ?",
    [`eh_orgmem_${flagged.members[1] ?? ""}`],
  );
  assert.deepEqual(await readBack(flagged), ["member-flags-set"]);

  const ungranted = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(ungranted)).status, "adopted");
  await pool.query(
    "UPDATE egghead_Entitlement SET deletedAt = NOW() WHERE sourceType = 'stripe_subscription' AND sourceId = ? AND userId = ?",
    [
      handoverRowIds(ungranted.stripeSubscriptionId, ungranted.customerId).subscription,
      ungranted.members[1] ?? "",
    ],
  );
  assert.deepEqual(await readBack(ungranted), ["grants-not-roster"]);

  const released = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(released)).status, "adopted");
  assert.equal((await release(released)).status, "released");
  assert.deepEqual(await readBack(released), ["record-not-adopted"]);

  const never = await importedTeam({ members: ["owner"] });
  assert.deepEqual(await readBack(never), ["row-missing"]);
});

const ALL_RELEASED = {
  rowReleased: true,
  importedGrantsReopened: true,
  memberFlagsRestored: true,
} as const;
const NOTHING_RELEASED = {
  rowReleased: false,
  importedGrantsReopened: false,
  memberFlagsRestored: false,
} as const;

await test("S5 runner: the release read-back proves a handback and names each broken fact (chunk 4)", async () => {
  const clean = await importedTeam({ members: ["owner", "a", "b"] });
  assert.equal((await adopt(clean)).status, "adopted");
  const cleanSet = await readRestorationSet(clean.stripeSubscriptionId);
  assert.ok(cleanSet && cleanSet.grantIds.length > 0, "an adopted team has a set to restore");
  assert.deepEqual(
    await readBackRelease(clean.stripeSubscriptionId, cleanSet),
    {
      rowReleased: false,
      importedGrantsReopened: false,
      memberFlagsRestored: false,
    },
    "an adopted team is not released",
  );
  assert.equal((await release(clean)).status, "released");
  assert.equal(await readRestorationSet(clean.stripeSubscriptionId), null, "nothing once released");
  assert.deepEqual(await readBackRelease(clean.stripeSubscriptionId, cleanSet), ALL_RELEASED);
  assert.deepEqual(
    await readBackRelease(clean.stripeSubscriptionId, null),
    { ...NOTHING_RELEASED, rowReleased: true },
    "no set read before the release proves no restoration",
  );
  // A record whose list lost member grants after the release doesn't match the set read before it.
  const [stored] = await rows(
    "SELECT s.id, s.fields FROM egghead_Subscription s JOIN egghead_MerchantSubscription m ON m.id = s.merchantSubscriptionId WHERE m.identifier = ?",
    [clean.stripeSubscriptionId],
  );
  const storedFields = z
    .object({
      handover: z
        .object({ closedGrants: z.array(z.object({ userId: z.unknown() }).passthrough()) })
        .passthrough(),
    })
    .passthrough()
    .parse(
      typeof stored?.["fields"] === "string" ? JSON.parse(stored["fields"]) : stored?.["fields"],
    );
  const kept = storedFields.handover.closedGrants.filter((grant) => grant.userId === null);
  assert.ok(kept.length < storedFields.handover.closedGrants.length, "a member grant to drop");
  await pool.query("UPDATE egghead_Subscription SET fields = ? WHERE id = ?", [
    JSON.stringify({ ...storedFields, handover: { ...storedFields.handover, closedGrants: kept } }),
    stored?.["id"],
  ]);
  assert.deepEqual(await readBackRelease(clean.stripeSubscriptionId, cleanSet), {
    ...ALL_RELEASED,
    importedGrantsReopened: false,
  });

  const closed = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(closed)).status, "adopted");
  const closedSet = await readRestorationSet(closed.stripeSubscriptionId);
  assert.equal((await release(closed)).status, "released");
  await pool.query(
    "UPDATE egghead_Entitlement SET deletedAt = NOW() WHERE sourceType = 'rails_account_subscription' AND sourceId = ? AND userId = ?",
    [closed.sourceId, closed.members[1] ?? ""],
  );
  assert.deepEqual(await readBackRelease(closed.stripeSubscriptionId, closedSet), {
    ...ALL_RELEASED,
    importedGrantsReopened: false,
  });

  const cleared = await importedTeam({ members: ["owner", "a"] });
  assert.equal((await adopt(cleared)).status, "adopted");
  const clearedSet = await readRestorationSet(cleared.stripeSubscriptionId);
  assert.equal((await release(cleared)).status, "released");
  await pool.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_REMOVE(fields, '$.hasAccountMemberRole') WHERE id = ?",
    [`eh_orgmem_${cleared.members[1] ?? ""}`],
  );
  assert.deepEqual(await readBackRelease(cleared.stripeSubscriptionId, clearedSet), {
    ...ALL_RELEASED,
    memberFlagsRestored: false,
  });

  const never = await importedTeam({ members: ["owner"] });
  assert.deepEqual(await readBackRelease(never.stripeSubscriptionId, null), NOTHING_RELEASED);
  assert.equal(await readRestorationSet(never.stripeSubscriptionId), null, "never adopted");
});

await test("S5 runner: map rows are counted for a customer's subscriptions only (chunk 3 r2 item 10)", async () => {
  const one = await importedTeam({ members: ["owner"] });
  const two = await importedTeam({ members: ["owner"] });
  const unmapped = await importedTeam({ members: ["owner"], mapped: false });
  assert.equal(await countMapRows([]), 0);
  assert.equal(await countMapRows([unmapped.stripeSubscriptionId]), 0);
  assert.equal(await countMapRows([one.stripeSubscriptionId]), 1);
  assert.equal(await countMapRows([one.stripeSubscriptionId, two.stripeSubscriptionId]), 2);
  assert.equal(await countMapRows([one.stripeSubscriptionId, "sub_nobody_knows"]), 1);
});

// ---------------------------------------------------------------------------
// The S5 loop on the real handover store (s5-runner-scoping.svx §2 step 6)

const { runHandover, runPlannedHandback } = await import("./team-handover-loop");
const { suggestedOwnershipPolicy } =
  await import("../apps/web/src/subscriptions/ownership/machine");
const { lenientStatusRule } = await import("../apps/web/src/subscriptions/ownership/access-rule");
const { readOwnerMarker } = await import("@egghead/core/owner-timeline");
const { valueShapes } = await import("./team-handover-value-free");
type LoopPorts = import("./team-handover-loop").RunnerPorts<{ readonly holders: number }>;
type LoopRun = import("./team-handover-loop").RunRecord;
type LoopWrite = import("./team-handover-loop").WriteEffect;

/**
 * One customer through the loop: a fake Stripe (metadata, Stripe's clock, events)
 * and Rails holders by facts read, against the real handover store.
 */
function loopOnStore(team: Team, holdersByRead: (read: number) => number) {
  let clock = Math.floor(NOW / 1000);
  let metadata: Record<string, string> = {};
  const events = [clock - 24 * 3600];
  const writes: LoopWrite[] = [];
  const alerts: string[] = [];
  const previews: string[] = [];
  let saved: LoopRun | null = null;
  let reads = 0;
  let restore: Awaited<ReturnType<typeof readRestorationSet>> = null;
  const ports: LoopPorts = {
    now: () => clock,
    sleepUntil: async (at) => {
      if (at > clock) clock = at;
    },
    gather: async () => {
      const holders = holdersByRead(reads++);
      return {
        ok: true,
        transition: {
          billingInFlight: {
            openInvoices: 0,
            pendingInvoiceItems: 0,
            activeSubscriptionSchedules: 0,
            openDisputes: 0,
            refundsInFlight: 0,
            complete: true,
          },
          liveMarker: readOwnerMarker(metadata),
          subscriptions: [
            {
              subscriptionId: team.stripeSubscriptionId,
              status: "active",
              paidThroughAt: PERIOD_END,
              seats: { quantity: 3, holders },
              railsEnabled: true,
              team: { seatsProjectedToCb: true, pendingSeatChange: false },
            },
          ],
          lastStripeEventAt: Math.max(...events),
          acceptAccessChange: false,
        },
        adoption: { holders },
      };
    },
    readLive: async () => ({ marker: readOwnerMarker(metadata), landedAt: clock }),
    writeMarker: async (effect) => {
      writes.push(effect);
      metadata = { ...metadata, ...effect.metadata };
      events.push(clock);
      return { status: "ok", marker: readOwnerMarker(metadata), landedAt: clock };
    },
    preview: async ({ holders }) => {
      const result = await handover.previewHandover({
        stripeSubscriptionId: team.stripeSubscriptionId,
        productId: PRODUCT,
        railsHolders: holders,
        railsHolderIds: team.railsIds,
        billingInFlight: false,
        scheduleActive: false,
        stripeCustomerId: team.customerId,
        snapshot: snapshot(team),
      });
      previews.push(result.status);
      if (result.status === "held") return { status: "held", holds: result.holds };
      if (result.status === "would-adopt") return { status: "would-adopt" };
      return { status: result.status };
    },
    adopt: async ({ holders }, readOwnership) => {
      const result = await handover.adoptHandedOver({
        stripeSubscriptionId: team.stripeSubscriptionId,
        productId: PRODUCT,
        railsHolders: holders,
        railsHolderIds: team.railsIds,
        billingInFlight: false,
        scheduleActive: false,
        snapshot: snapshot(team),
        readOwnership,
      });
      return result.status === "adopted" || result.status === "already-adopted"
        ? {
            status: result.status,
            subscriptionId: result.subscriptionId,
            adoptedAt: Math.floor(result.adoptedAt / 1000),
          }
        : result;
    },
    readBack: () => readBackHandover(team.stripeSubscriptionId),
    release: async (readOwnership) => {
      const result = await handover.releaseHandedOver({
        stripeSubscriptionId: team.stripeSubscriptionId,
        currentPeriodEnd: FRESH_PERIOD_END,
        readOwnership,
      });
      return result.status === "held"
        ? { status: "held", holds: result.holds }
        : { status: result.status };
    },
    beforeHandback: async () => {
      const people = await readPeopleSinceMove(team.stripeSubscriptionId);
      return people ? { ok: true, people } : { ok: false, holds: ["unreadable"] };
    },
    peopleSinceMove: () => readPeopleSinceMove(team.stripeSubscriptionId),
    restorationSet: async () => {
      restore = await readRestorationSet(team.stripeSubscriptionId);
      return restore;
    },
    readBackRelease: (expected) => readBackRelease(team.stripeSubscriptionId, expected),
    load: async () => saved,
    save: async (run) => {
      saved = run;
    },
    alert: (code, detail) => {
      alerts.push(`${code} ${JSON.stringify(detail)}`);
    },
  };
  const policy = suggestedOwnershipPolicy({
    cbAccessRule: lenientStatusRule,
    accessReadSide: "cb",
    cbMembershipWritesAllowed: true,
  });
  return {
    writes,
    alerts,
    previews,
    restored: () => restore,
    marker: () => readOwnerMarker(metadata),
    run: () =>
      runHandover(ports, {
        customerId: team.customerId,
        subscriptionId: team.stripeSubscriptionId,
        batchId: "batch-1",
        role: "canary-0",
        accessReadSide: "cb",
        policy,
      }),
    handBack: () =>
      runPlannedHandback(ports, {
        customerId: team.customerId,
        subscriptionId: team.stripeSubscriptionId,
        batchId: "batch-2",
        role: "canary-0",
        accessReadSide: "cb",
        policy,
      }),
  };
}

await test("S5 loop step 6: a member Rails adds after the preview holds adoption and hands back, writing nothing", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const before = await dump();
  const access = await accessOf(team.people);
  // Facts reads: request 0 and L1 1 see the team as previewed; at flipAt (2) Rails
  // has one more member than CourseBuilder's import, and stays that way.
  const s = loopOnStore(team, (read) => team.members.length + (read >= 2 ? 1 : 0));
  const outcome = await s.run();
  assert.deepEqual(s.previews, ["would-adopt", "would-adopt"], "the preview and L1 predicted it");
  assert.equal(outcome.kind, "handed-back");
  assert.ok(outcome.kind === "handed-back");
  assert.deepEqual(outcome.holds, ["roster_unmapped"]);
  // The handover write, then the handback's: Stripe routes the customer to Rails again.
  assert.deepEqual(
    s.writes.map((write) => write.timeline.map((entry) => entry.owner).join(">")),
    ["rails>cb", "rails>cb>rails"],
  );
  assert.equal(s.marker().timeline.at(-1)?.owner, "rails");
  // Nothing in CourseBuilder changed, the imported Rails grants included, and nobody's access.
  assert.deepEqual(changed(before, await dump()), []);
  assert.deepEqual(await accessOf(team.people), access);
  // One alert, and it is value-free.
  assert.deepEqual(s.alerts, [
    `handover-adoption-held {"customerId":"${team.customerId}","holds":"roster_unmapped"}`,
  ]);
  for (const line of s.alerts) assert.deepEqual(valueShapes(line), [], line);
});

await test("S5 loop chunk 4: a planned handback of an adopted team releases it at flipAt and reads it back", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const before = await dump();
  const access = await accessOf(team.people);
  const s = loopOnStore(team, () => team.members.length);
  assert.equal((await s.run()).kind, "adopted");
  const outcome = await s.handBack();
  assert.equal(outcome.kind, "released", JSON.stringify(outcome));
  assert.ok(outcome.kind === "released");
  assert.deepEqual(outcome.facts, ALL_RELEASED);
  assert.deepEqual(
    s.writes.map((write) => write.timeline.map((entry) => entry.owner).join(">")),
    ["rails>cb", "rails>cb>rails"],
  );
  assert.equal(s.marker().timeline.at(-1)?.owner, "rails");
  // Nobody's access changed across the round trip, and the release read-back is all true.
  assert.deepEqual(await accessOf(team.people), access);
  assert.deepEqual(outcome.facts, await readBackRelease(team.stripeSubscriptionId, s.restored()));
  assert.ok(changed(before, await dump()).length > 0, "the handover row stays, released");
  assert.deepEqual(s.alerts, []);
});

await test("S5 runner r4 B1: adoption returns its commit's stamp, and a later retry the same stamp", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  let now = NOW;
  const timed = createHandoverStore(getHandoverDatabase(), () => now);
  const input = {
    stripeSubscriptionId: team.stripeSubscriptionId,
    productId: PRODUCT,
    railsHolders: team.members.length,
    railsHolderIds: team.railsIds,
    billingInFlight: false,
    scheduleActive: false,
    snapshot: snapshot(team),
    readOwnership: async () => ({ owner: "cb" as const, stripeCustomerId: team.customerId }),
  };
  const first = await timed.adoptHandedOver(input);
  assert.ok(first.status === "adopted");
  assert.equal(first.adoptedAt, NOW);
  now = NOW + 24 * 60 * 60 * 1000;
  const retry = await timed.adoptHandedOver(input);
  assert.ok(retry.status === "already-adopted");
  assert.equal(retry.adoptedAt, NOW, "the commit's time, not the retry's");
});

await test("S5 runner item 16: both pools say which account they connect as", async () => {
  const { recorder, seen } = recordingHandoverStore();
  const writer = await recorder.currentUser();
  assert.ok(writer.length > 0);
  assert.deepEqual(seen, ["SELECT CURRENT_USER() AS user"], "on the writer's allowlist, alone");
  assert.ok((await readConnectionUser()).length > 0);
});

await test("PR 189 M1: a same-count member swap in Rails holds roster_drift and writes nothing; a matching roster adopts", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [ownerId, aId] = team.railsIds;
  assert.ok(ownerId && aId);
  // As the import leaves them: no Rails id on any membership, only on the users.
  const keyed = await rows(
    "SELECT COUNT(*) AS n FROM egghead_OrganizationMembership WHERE organizationId = ? AND JSON_CONTAINS_PATH(fields, 'one', '$.legacyRailsUserId')",
    [team.organizationId],
  );
  assert.equal(Number(keyed[0]?.["n"]), 0);
  // Rails replaced b with someone the import never projected: still three holders.
  const swapped = [ownerId, aId, "999999"];
  const before = await dump();
  assert.deepEqual(await preview(handover, team, { railsHolderIds: swapped }), {
    status: "held",
    holds: ["roster_drift"],
  });
  assert.deepEqual(await adopt(team, { railsHolderIds: swapped }), {
    status: "held",
    holds: ["roster_drift"],
  });
  assert.deepEqual(changed(before, await dump()), [], "nothing written");
  // The facts' read sees the same roster, by Rails id.
  assert.deepEqual(
    (await readRoster(team.sourceId))?.rosterIds.toSorted(),
    [...team.railsIds].toSorted(),
  );
  // In any order, the same people adopt.
  assert.equal(
    (await adopt(team, { railsHolderIds: team.railsIds.toReversed() })).status,
    "adopted",
  );
});

await test("PR 189 M1: a roster member whose user row has no Rails id holds roster_drift", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  await pool.query(
    "UPDATE egghead_User SET fields = JSON_REMOVE(fields, '$.legacyRailsUserId') WHERE id = ?",
    [team.members[1]],
  );
  assert.deepEqual(await adopt(team), { status: "held", holds: ["roster_drift"] });
  assert.ok((await readRoster(team.sourceId))?.rosterIds.includes(null));
});

/** As `pnpm old-team:member` leaves a row it changed. */
const byHand = (state: "added" | "removed") => ({
  oldTeamChange: {
    state,
    at: "2026-12-30T12:00:00.000Z",
    planSha256: "a".repeat(64),
    supportReference: "case-1",
  },
});
/** Somebody an operator put on the team here: a seat, and no grant of their own. */
async function addedHere(team: Team, name: string, railsId: string | null) {
  const userId = `${team.owner}-${name}`;
  await pool.query("INSERT INTO egghead_User (id, email, fields) VALUES ?", [
    [
      [
        userId,
        `${userId}@example.test`,
        JSON.stringify(railsId === null ? {} : { legacyRailsUserId: railsId }),
      ],
    ],
  ]);
  await pool.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId, fields) VALUES ?",
    [
      [
        [
          `eh_orgmem_${userId}`,
          team.organizationId,
          userId,
          userId,
          JSON.stringify({
            source: "old_team_member",
            hasAccountOwnerRole: false,
            hasAccountMemberRole: true,
            ...byHand("added"),
          }),
        ],
      ],
    ],
  );
  return userId;
}
/** Somebody an operator took off it: no seat, and their grant from it closed. */
async function takenOffHere(team: Team, userId: string) {
  await pool.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_MERGE_PATCH(fields, ?) WHERE organizationId = ? AND userId = ?",
    [
      JSON.stringify({ hasAccountMemberRole: false, ...byHand("removed") }),
      team.organizationId,
      userId,
    ],
  );
  await pool.query(
    "UPDATE egghead_Entitlement SET deletedAt = NOW(3) WHERE sourceId = ? AND userId = ?",
    [team.sourceId, userId],
  );
}

await test("a team an operator changed here moves over as it is here, reads back, and comes back the same", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [, stays, gone] = team.members;
  assert.ok(stays && gone);
  await takenOffHere(team, gone);
  assert.equal((await readRoster(team.sourceId))?.people, 2);
  const added = await addedHere(team, "new", null);
  // Rails lists the three it always had. It knows nothing of either change.
  assert.deepEqual(await readRoster(team.sourceId), {
    rosterIds: (await readRoster(team.sourceId))?.rosterIds,
    changedIds: [team.railsIds[2]],
    changed: 2,
    people: 3,
    ownerIsMember: true,
  });
  assert.deepEqual(
    (await readRoster(team.sourceId))?.rosterIds.toSorted(),
    team.railsIds.slice(0, 2).toSorted(),
  );
  const everybody = [...team.people, added];
  const access = await accessOf(everybody);
  assert.deepEqual(access, {
    [team.owner]: true,
    [stays]: true,
    [gone]: false,
    [added]: true,
  });
  const flags = await memberFlags(team);
  const predicted = await preview(handover, team);
  assert.ok(predicted.status === "would-adopt", JSON.stringify(predicted));
  assert.deepEqual([predicted.addedHere, predicted.takenOffHere], [1, 1]);
  const before = await dump();
  const adopted = await adopt(team);
  assert.ok(adopted.status === "adopted", JSON.stringify(adopted));
  assert.deepEqual(adopted.counts, countsOf(predicted));
  assert.equal(adopted.counts.grantsWritten, 3);
  assert.deepEqual(await courseBuilderGrants(team), sorted([team.owner, stays, added]));
  assert.deepEqual(await accessOf(everybody), access, "nobody's access changes");
  assert.deepEqual(await readBack(team), []);
  await assertOnlyTeamChanged(team, changed(before, await dump()));

  // Nobody came or went here since: the added seat comes back like everybody's.
  const released = await release(team);
  assert.ok(released.status === "released");
  assert.deepEqual([released.addedInCourseBuilder, released.removedInCourseBuilder], [0, 0]);
  assert.deepEqual(await accessOf(everybody), access);
  assert.deepEqual(await memberFlags(team), flags);
  const marks = await rows(
    "SELECT JSON_UNQUOTE(JSON_EXTRACT(fields, '$.oldTeamChange.state')) AS state FROM egghead_OrganizationMembership WHERE organizationId = ? AND JSON_CONTAINS_PATH(fields, 'one', '$.oldTeamChange')",
    [team.organizationId],
  );
  assert.deepEqual(sorted(marks.map((row) => z.string().parse(row["state"]))), [
    "added",
    "removed",
  ]);
  // And it can go over again.
  assert.equal((await adopt(team)).status, "adopted");
});

const peopleSince = async (team: Team) => {
  const people = await readPeopleSinceMove(team.stripeSubscriptionId);
  return people && [people.added, people.takenOff];
};

await test("a handback brings back somebody an operator added and the team took off since, and says so first", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  const added = await addedHere(team, "new", null);
  assert.equal(await peopleSince(team), null, "never moved");
  assert.equal((await adopt(team)).status, "adopted");
  assert.deepEqual(await peopleSince(team), [0, 0]);
  const taken = await store.removeSeat(onTeamPage(team, added));
  assert.equal(taken.status, "removed");
  assert.equal(await hasAccess(added), false);
  // What the runner reads before it asks for anything.
  const asked = await readPeopleSinceMove(team.stripeSubscriptionId);
  assert.deepEqual([asked?.added, asked?.takenOff], [0, 1]);
  const released = await release(team);
  assert.ok(released.status === "released");
  assert.deepEqual([released.addedInCourseBuilder, released.removedInCourseBuilder], [0, 1]);
  assert.equal(await hasAccess(added), true, "back on it, with their old seat");
  // And after it, when it's compared: the same people.
  assert.deepEqual(await readPeopleSinceMove(team.stripeSubscriptionId), asked);
});

await test("a handback takes off somebody an operator took off and the team brought back since, and says so first", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [, , gone] = team.members;
  assert.ok(gone);
  await takenOffHere(team, gone);
  assert.equal((await adopt(team)).status, "adopted");
  assert.equal(await hasAccess(gone), false);
  assert.equal((await store.assignSeat(onTeamPage(team, gone), null)).status, "assigned");
  assert.equal(await hasAccess(gone), true);
  const asked = await readPeopleSinceMove(team.stripeSubscriptionId);
  assert.deepEqual([asked?.added, asked?.takenOff], [1, 0]);
  const released = await release(team);
  assert.ok(released.status === "released");
  assert.deepEqual([released.addedInCourseBuilder, released.removedInCourseBuilder], [1, 0]);
  assert.equal(await hasAccess(gone), false, "off it again");
  assert.deepEqual(await readPeopleSinceMove(team.stripeSubscriptionId), asked);
});

await test("people since a move: as many as before but others, a full circle, and a row nobody can read", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [, one, two] = team.members;
  assert.ok(one && two);
  assert.equal((await adopt(team)).status, "adopted");
  const seat = async (change: "assignSeat" | "removeSeat", userId: string) =>
    change === "assignSeat"
      ? store.assignSeat(onTeamPage(team, userId), null)
      : store.removeSeat(onTeamPage(team, userId));
  await seat("removeSeat", one);
  const first = await readPeopleSinceMove(team.stripeSubscriptionId);
  await seat("assignSeat", one);
  assert.deepEqual(await peopleSince(team), [0, 0], "back again: nobody came or went");
  await seat("removeSeat", two);
  const second = await readPeopleSinceMove(team.stripeSubscriptionId);
  assert.deepEqual([first?.takenOff, second?.takenOff], [1, 1]);
  assert.notEqual(first?.sha256, second?.sha256);
  await pool.query(
    "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.membershipState', 'x') WHERE id = ?",
    [handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription],
  );
  assert.equal(await peopleSince(team), null);
});

await test("a team changed here still needs a seat for everybody, and Rails' list for everybody else", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const added = await addedHere(team, "new", "990001");
  const before = await dump();
  assert.deepEqual(await adopt(team), { status: "held", holds: ["seats_over_capacity"] });
  const room = { snapshot: { seats: 4 } };
  const swapped = [...team.railsIds.slice(0, 2), "999999"];
  assert.deepEqual(await adopt(team, { ...room, railsHolderIds: swapped }), {
    status: "held",
    holds: ["roster_drift"],
  });
  assert.deepEqual(changed(before, await dump()), []);
  // Whether Rails has them by now or not.
  const known = { ...room, holders: 4, railsHolderIds: [...team.railsIds, "990001"] };
  assert.equal((await preview(handover, team, known)).status, "would-adopt");
  assert.equal((await adopt(team, room)).status, "adopted");
  assert.ok(await hasAccess(added));
});

await test("an owner without a seat isn't on the team", async () => {
  const team = await importedTeam({ members: ["a", "b"], owners: ["owner"] });
  const roster = await readRoster(team.sourceId);
  assert.deepEqual([roster?.people, roster?.ownerIsMember], [2, false]);
});

await test("somebody deleted here whom Rails still lists holds the team, and is told apart", async () => {
  const team = await importedTeam({ members: ["owner", "a", "b"] });
  const [, , gone] = team.members;
  assert.equal(await countWithoutAccount([...team.railsIds, ...team.railsIds]), 0);
  assert.equal(await countWithoutAccount([]), 0);
  await pool.query("DELETE FROM egghead_Entitlement WHERE userId = ?", [gone]);
  await pool.query("DELETE FROM egghead_OrganizationMembership WHERE userId = ?", [gone]);
  await pool.query("DELETE FROM egghead_User WHERE id = ?", [gone]);
  assert.deepEqual(await preview(handover, team), {
    status: "held",
    holds: ["roster_drift", "roster_unmapped"],
  });
  assert.equal(await countWithoutAccount(team.railsIds), 1);
  // Once the old site's list has them no more, the rest goes over.
  const [first, second] = team.railsIds;
  assert.ok(first && second);
  assert.equal(
    (await adopt(team, { holders: 2, railsHolderIds: [first, second] })).status,
    "adopted",
  );
});

await test("a mark nobody can read holds the team", async () => {
  const team = await importedTeam({ members: ["owner", "a"] });
  await pool.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.oldTeamChange', 'added') WHERE organizationId = ? AND userId = ?",
    [team.organizationId, team.members[1]],
  );
  const before = await dump();
  assert.equal((await adopt(team)).status, "held");
  assert.deepEqual(changed(before, await dump()), []);
});

await test("renewal notice: an adopted team's recipient is its adopted owner; a released or mismatched record is nobody (handover gate 1)", async () => {
  const { renewalRecipient } = await import("../apps/web/src/subscriptions/renewal/recipient");
  const team = await importedTeam({ members: ["owner", "a"] });
  const recipient = () => renewalRecipient(pool, team.stripeSubscriptionId, team.customerId);
  assert.equal((await adopt(team)).status, "adopted");
  // Adoption keeps the map row and closes every imported grant.
  assert.deepEqual(await liveImported(team), []);
  const adopted = await recipient();
  assert.equal(adopted?.userId, team.owner, "the adopted owner gets the renewal notice");
  assert.equal(adopted?.email, `${team.owner}@example.test`);

  const subscriptionId = handoverRowIds(team.stripeSubscriptionId, team.customerId).subscription;
  const editRecord = (path: string, value: string) =>
    pool.query("UPDATE egghead_Subscription SET fields = JSON_SET(fields, ?, ?) WHERE id = ?", [
      path,
      value,
      subscriptionId,
    ]);
  // A record for another Rails subscription is no handover of this one.
  await editRecord("$.handover.sourceId", `${team.sourceId}0`);
  assert.equal(await recipient(), null, "mismatched sourceId");
  await editRecord("$.handover.sourceId", team.sourceId);
  // Released, yet the imported grants still closed: nobody owns the notice.
  await editRecord("$.handover.state", "released");
  assert.equal(await recipient(), null, "released record with closed imported grants");
  await editRecord("$.handover.state", "adopted");
  assert.equal((await recipient())?.userId, team.owner);

  // A real handback: Rails owns the subscription again and sends its own notice.
  assert.equal((await release(team)).status, "released");
  assert.notDeepEqual(await liveImported(team), []);
  // Make the reopened imported chain a valid owner chain (this fixture's memberships
  // carry no Rails id), so only the released record can make it nobody.
  await pool.query(
    "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.legacyRailsUserId', ?) WHERE id = ?",
    [team.railsIdOf.get(team.owner) ?? null, `eh_orgmem_${team.owner}`],
  );
  assert.equal(
    (await recipient())?.userId ?? null,
    null,
    "a released team never resolves through its old handover",
  );
  // Control: the same rows without the handover record resolve to the owner.
  await pool.query(
    "UPDATE egghead_Subscription SET fields = JSON_REMOVE(fields, '$.handover') WHERE id = ?",
    [subscriptionId],
  );
  assert.equal((await recipient())?.userId, team.owner, "control: a valid chain resolves");
});

await test("PR 189 M9: the CLI's pool closers end the site pool and the writers', and are safe twice", async () => {
  const { closeEggheadDatabase } = await import("../apps/web/src/db/adapter");
  const { closeSubscriptionPools } = await import("../apps/web/src/subscriptions/database");
  const { getEggheadMysqlPool } = await import("../apps/web/src/db/local-docker");
  const shared = getEggheadMysqlPool();
  const { getHandoverStore } = await import("../apps/web/src/subscriptions/handover-store");
  await getHandoverStore().currentUser();
  await Promise.all([closeEggheadDatabase(), closeSubscriptionPools()]);
  await Promise.all([closeEggheadDatabase(), closeSubscriptionPools()]);
  await assert.rejects(shared.query("SELECT 1"), "the pool it opened is ended");
  // A later open starts fresh, and closes again.
  assert.notEqual(getEggheadMysqlPool(), shared);
  assert.ok((await readConnectionUser()).length > 0);
  await Promise.all([closeEggheadDatabase(), closeSubscriptionPools()]);
});

// The suite's pool is the shared one: the closers end whichever is open, once (M9).
{
  const { closeEggheadDatabase } = await import("../apps/web/src/db/adapter");
  const { closeSubscriptionPools } = await import("../apps/web/src/subscriptions/database");
  await Promise.all([closeEggheadDatabase(), closeSubscriptionPools()]);
}
