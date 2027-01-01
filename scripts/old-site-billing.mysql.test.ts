// Opt-in physical MySQL proof. Creates and drops its own loopback *_test schema.
// OLD_SITE_BILLING_MYSQL_URL=mysql://root:root@127.0.0.1:3306/ pnpm billing:old-site:mysql-test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { MEMBERSHIP_ORIGIN, membershipDestination } from "@egghead/core/membership-offer";
import { serializeTimeline } from "@egghead/core/owner-timeline";
import mysql from "mysql2/promise";
import { z } from "zod";
import { railsPortal } from "../apps/builder-egghead/src/server/membership/rails-portal";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import {
  importedPlanIds,
  importedPortal,
  othersOnAccount,
  isGiftPlan,
  isStandInPlan,
  paysForImportedPlan,
  type CustomerPlan,
  type StripePlan,
} from "../apps/web/src/subscriptions/imported-portal";
import { renewalRecipient } from "../apps/web/src/subscriptions/renewal/recipient";
import { countOldSiteBilling, type RunningPlan } from "./old-site-billing-count";

const raw = process.env["OLD_SITE_BILLING_MYSQL_URL"];
if (!raw) throw new Error("OLD_SITE_BILLING_MYSQL_URL must name a disposable loopback server");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("Old-site billing suite refuses nonlocal MySQL");
const schema = `old_site_billing_${process.pid}_${Date.now()}_test`;
const db = await mysql.createConnection({ uri: server.href, timezone: "Z" });

const NOW = Math.floor(Date.UTC(2026, 11, 25) / 1000);
const DAY = 86_400;
// Whether access still runs is the database's own clock, not NOW.
const STILL_RUNNING = new Date(Date.now() + 20 * DAY * 1000);
const product = EGGHEAD_STRIPE_CATALOGUE.products[0];
if (!product) throw new Error("catalogue has no product");
const SOURCE = "rails_account_subscription";
const ACCESS = "egghead_all_access_subscription";

function liveTable(name: string) {
  const ddl = readFileSync("apps/builder-egghead/test/fixtures/live-schema.sql", "utf8");
  const match = new RegExp(`CREATE TABLE \`${name}\` \\([\\s\\S]*?\\) ENGINE=[^;]*;`).exec(ddl);
  if (!match) throw new Error(`live schema lacks ${name}`);
  return match[0].replace(/;$/, "");
}
before(async () => {
  await db.query(`CREATE DATABASE \`${schema}\``);
  await db.query(`USE \`${schema}\``);
  await mapInOrder(
    [
      "GrantSubscriptionMap",
      "egghead_Entitlement",
      "egghead_MerchantCustomer",
      "egghead_MerchantSubscription",
      "egghead_OrganizationMembership",
      "egghead_Subscription",
      "egghead_User",
    ],
    (table) => db.query(liveTable(table)),
  );
  // Production has this one too: scripts/sql/erasure-read-indexes.sql.
  await db.query("ALTER TABLE egghead_OrganizationMembership ADD INDEX erasure_user_idx (userId)");
});
after(async () => {
  await db.query(`DROP SCHEMA \`${schema}\``);
  await db.end();
});

let next = 0;
/** A fresh Rails id, so no two cases share a row. */
const railsId = () => String(1000 + ++next);

type Person = { id: string; railsId: string };
async function person(
  change: { email?: string; role?: string; banned?: boolean; id?: string } = {},
): Promise<Person> {
  const rails = railsId();
  const id = change.id ?? `user_${rails}`;
  await db.execute("INSERT INTO egghead_User (id, email, role, fields) VALUES (?, ?, ?, ?)", [
    id,
    change.email ?? `${id}@example.invalid`,
    change.role ?? "user",
    JSON.stringify({
      legacyRailsUserId: rails,
      ...(change.banned ? { isBanned: true } : {}),
    }),
  ]);
  return { id, railsId: rails };
}

async function grant(row: {
  sourceId: string;
  userId?: string;
  organizationId?: string;
  membershipId?: string;
  deleted?: boolean;
  expiresAt?: Date;
}) {
  await db.execute(
    `INSERT INTO egghead_Entitlement
       (id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, expiresAt, deletedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      `grant_${++next}`,
      ACCESS,
      row.userId ?? null,
      row.organizationId ?? null,
      row.membershipId ?? null,
      SOURCE,
      row.sourceId,
      row.expiresAt ?? STILL_RUNNING,
      row.deleted ? new Date(NOW * 1000) : null,
    ],
  );
}

async function member(organizationId: string, who: Person, owner: boolean) {
  const id = `membership_${++next}`;
  await db.execute(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId, fields) VALUES (?, ?, ?, ?, ?)",
    [
      id,
      organizationId,
      who.id,
      who.id,
      JSON.stringify({ hasAccountOwnerRole: owner, legacyRailsUserId: who.railsId }),
    ],
  );
  return id;
}

/** What the import writes for one Rails account plan, owned by `owners`. */
async function account(
  owners: Person[],
  options: {
    seat?: boolean;
    mapped?: boolean;
    closed?: boolean;
    expired?: boolean;
    /** False leaves only the owner's own seat, as an early import once did. */
    team?: boolean;
    /** The start of the plan's id. */
    named?: string;
  } = {},
) {
  const sourceId = railsId();
  const organizationId = `org_${sourceId}`;
  const plan = `${options.named ?? "sub_"}${sourceId}`;
  if (options.mapped !== false)
    await db.execute(
      "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
      [plan, sourceId],
    );
  const ends = {
    ...(options.closed ? { deleted: true } : {}),
    ...(options.expired ? { expiresAt: new Date((NOW - DAY) * 1000) } : {}),
  };
  if (options.team !== false) await grant({ sourceId, organizationId, ...ends });
  await mapInOrder(owners, async (owner) => {
    const membershipId = await member(organizationId, owner, true);
    if (options.seat !== false)
      await grant({ sourceId, organizationId, userId: owner.id, membershipId, ...ends });
  });
  return { plan, sourceId, organizationId };
}

function stripePlan(
  id: string,
  change: {
    customer?: string;
    customerFacts?: Record<string, unknown>;
    status?: RunningPlan["status"];
    seats?: number;
    ending?: boolean;
    renewsIn?: number;
    product?: string;
    metadata?: Record<string, string>;
  } = {},
): RunningPlan {
  const customer = change.customer ?? id.replace("sub_", "cus_");
  return {
    id,
    livemode: true,
    status: change.status ?? "active",
    customer: {
      id: customer,
      livemode: true,
      email: "payer@example.invalid",
      metadata: {},
      ...change.customerFacts,
    },
    metadata: change.metadata ?? {},
    cancel_at_period_end: change.ending ?? false,
    cancel_at: null,
    current_period_end: NOW + (change.renewsIn ?? 60) * DAY,
    items: {
      data: [
        {
          quantity: change.seats ?? 1,
          price: { id: "price_synthetic", product: change.product ?? product ?? "" },
        },
      ],
    },
  };
}
const asStripe = (plan: RunningPlan): StripePlan => ({
  id: plan.id,
  customerId: plan.customer.id,
  customer: plan.customer,
  plan,
});
/** Every plan on a customer: the running ones, and `ended` by customer. */
const plansOn = (plans: RunningPlan[], ended: Record<string, string[]> = {}) => {
  return async (customerId: string): Promise<CustomerPlan[]> => [
    ...plans
      .filter((plan) => plan.customer.id === customerId)
      .map((plan) => ({ id: plan.id, userId: plan.metadata["userId"] ?? null })),
    ...(ended[customerId] ?? []).map((id) => ({ id, userId: null })),
  ];
};
function button(userId: string, plans: RunningPlan[], ended?: Record<string, string[]>) {
  const running = new Map(plans.map((plan) => [plan.id, asStripe(plan)]));
  return importedPortal(
    db,
    {
      runningPlan: async (id) => running.get(id) ?? null,
      customerPlans: plansOn(plans, ended),
    },
    userId,
    NOW,
  );
}
async function count(
  plans: RunningPlan[],
  blocked: string[] | null = null,
  ended?: Record<string, string[]>,
  unknown: string[] = [],
) {
  const result = await countOldSiteBilling({
    db,
    plans,
    customerPlans: plansOn(plans, ended),
    known: async (id) => !unknown.includes(id),
    now: NOW,
    blocked: blocked && (async (email) => blocked.includes(email)),
  });
  return {
    ...result,
    outcomes: Object.fromEntries(
      result.ids.plans.map((plan) => [plan.subscriptionId, plan.outcome]),
    ),
  };
}

void test("the owner of an individual plan gets the button, and the count says so", async () => {
  const owner = await person();
  const { plan } = await account([owner]);
  const running = stripePlan(plan);
  assert.deepEqual(await button(owner.id, [running]), {
    state: "open",
    customerId: running.customer.id,
    plans: [asStripe(running)],
  });
  assert.equal((await count([running])).outcomes[plan], "button_individual");
});

void test("a team's owner gets the button with or without a seat; a teammate never does", async () => {
  const [seated, unseated, teammate] = [await person(), await person(), await person()];
  const first = await account([seated]);
  const second = await account([unseated], { seat: false });
  const membershipId = await member(first.organizationId, teammate, false);
  await grant({
    sourceId: first.sourceId,
    organizationId: first.organizationId,
    userId: teammate.id,
    membershipId,
  });
  const plans = [stripePlan(first.plan, { seats: 5 }), stripePlan(second.plan, { seats: 3 })];
  assert.equal((await button(teammate.id, plans)).state, "none");
  assert.equal((await button(unseated.id, plans)).state, "open");
  const counted = await count(plans);
  assert.equal(counted.outcomes[first.plan], "button_team_with_seat");
  assert.equal(counted.outcomes[second.plan], "button_team_without_seat");
});

void test("others on the account count, with an open seat, a closed one or none", async () => {
  const [alone, open, closed, none, moved] = await mapInOrder([1, 2, 3, 4, 5], () => person());
  assert.ok(alone && open && closed && none && moved);
  const made = await mapInOrder([alone, open, closed, none], (owner) => account([owner]));
  const [first, second, third, fourth] = made;
  assert.ok(first && second && third && fourth);
  await mapInOrder([second, third, fourth], async ({ sourceId, organizationId }) => {
    const teammate = await person();
    const membershipId = await member(organizationId, teammate, false);
    if (organizationId !== fourth.organizationId)
      await grant({
        sourceId,
        organizationId,
        userId: teammate.id,
        membershipId,
        deleted: organizationId === third.organizationId,
      });
  });
  assert.deepEqual(
    await mapInOrder(
      [
        { owner: alone, plan: first.plan },
        { owner: open, plan: second.plan },
        { owner: closed, plan: third.plan },
        { owner: none, plan: fourth.plan },
        // A payment that failed long ago can have closed the team's own grant too.
        { owner: moved, plan: (await account([moved, open], { closed: true })).plan },
        { owner: alone, plan: "sub_never_mapped" },
      ],
      ({ owner, plan }) => othersOnAccount(db, owner.id, plan),
    ),
    [false, true, true, true, true, false],
  );
});

void test("an ended grant keeps the button, because a failed payment is when it's needed", async () => {
  const owner = await person();
  const { plan } = await account([owner], { expired: true });
  assert.equal((await button(owner.id, [stripePlan(plan, { status: "past_due" })])).state, "open");
});

void test("a grant made straight to a member works without an organization", async () => {
  const owner = await person();
  const sourceId = railsId();
  await grant({ sourceId, userId: owner.id });
  await db.execute(
    "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
    [`sub_${sourceId}`, sourceId],
  );
  assert.equal((await button(owner.id, [stripePlan(`sub_${sourceId}`)])).state, "open");
});

void test("several plans open together on one customer, and never across two", async () => {
  const [one, two] = [await person(), await person()];
  const [a, b] = [await account([one]), await account([one])];
  const [c, d] = [await account([two]), await account([two])];
  const same = [
    stripePlan(a.plan, { customer: "cus_shared" }),
    stripePlan(b.plan, { customer: "cus_shared" }),
  ];
  const apart = [stripePlan(c.plan), stripePlan(d.plan)];
  const opened = await button(one.id, same);
  assert.equal(opened.state === "open" && opened.plans.length, 2);
  assert.deepEqual(await button(two.id, apart), {
    state: "refused",
    reason: "several_customers",
    subscriptionId: null,
  });
  const counted = await count([...same, ...apart]);
  assert.equal(counted.report.button.plans, 2);
  assert.equal(counted.report.button.members, 1);
  assert.equal(counted.report.button.membersWithSeveralPlans, 1);
  assert.equal(counted.outcomes[c.plan], "several_customers");
  assert.equal(counted.outcomes[d.plan], "several_customers");
});

void test("builder takes any plan the lookup opens with, the past-due one of several too", async () => {
  const owner = await person();
  const [first, second] = [await account([owner]), await account([owner])];
  const plans = [
    stripePlan(first.plan, { customer: "cus_two_plans" }),
    stripePlan(second.plan, { customer: "cus_two_plans", status: "past_due" }),
  ];
  const opened = await button(owner.id, plans);
  assert.ok(opened.state === "open");
  assert.deepEqual(
    opened.plans.map((plan) => plan.id),
    [first.plan, second.plan],
  );
  const destination = membershipDestination(MEMBERSHIP_ORIGIN);
  assert.ok(destination);
  const other = stripePlan("sub_other", { customer: "cus_two_plans", product: "prod_other" });
  // Builder's own function, up to where it picks the page: that is past all its checks.
  const asked = (plan: RunningPlan) => {
    const stripe = Object.assign(Object.create(null), {
      customers: { retrieve: async () => plan.customer },
      subscriptions: { retrieve: async () => plan },
    });
    return railsPortal(
      stripe,
      {
        action: "rails-portal",
        userId: owner.id,
        customerId: opened.customerId,
        subscriptionId: plan.id,
      },
      "request",
      async (chosen) => {
        throw new Error(`accepted ${chosen.status}`);
      },
      destination,
      NOW,
    );
  };
  const answers = await mapInOrder([...plans, other], (plan) =>
    asked(plan).then(
      () => "opened",
      (error: unknown) => (error instanceof Error ? error.message : "unknown"),
    ),
  );
  assert.deepEqual(answers, [
    "accepted active",
    "accepted past_due",
    "Membership portal unavailable",
  ]);
});

void test("a plan that ended on Stripe is left out, so it can't spoil the live one", async () => {
  const owner = await person();
  const [live] = [await account([owner]), await account([owner])];
  assert.equal((await button(owner.id, [stripePlan(live.plan)])).state, "open");
});

void test("a running plan with closed grants isn't hidden behind the member's other plan", async () => {
  const owner = await person();
  const [closed, fine] = [await account([owner], { closed: true }), await account([owner])];
  const plans = [stripePlan(closed.plan), stripePlan(fine.plan)];
  assert.deepEqual(await button(owner.id, plans), {
    state: "refused",
    reason: "grants_closed",
    subscriptionId: closed.plan,
  });
  assert.equal((await count(plans)).outcomes[fine.plan], "other_plan_refused");
});

/** A plan as the new site stores it, on one customer. */
async function storedPlan(row: {
  owner: Person;
  plan: string;
  customer: string;
  status: string;
  handover?: Record<string, unknown>;
}) {
  const id = `stored_${++next}`;
  await db.execute(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier) VALUES (?, ?, 'ma', ?)",
    [id, row.owner.id, row.customer],
  );
  await db.execute(
    "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId) VALUES (?, 'ma', ?, ?, 'mp')",
    [id, row.plan, id],
  );
  await db.execute(
    "INSERT INTO egghead_Subscription (id, productId, merchantSubscriptionId, status, fields) VALUES (?, 'p', ?, ?, ?)",
    [
      id,
      id,
      row.status,
      JSON.stringify({
        ownerId: row.owner.id,
        ...(row.handover ? { handover: row.handover } : {}),
      }),
    ],
  );
  return id;
}

void test("a running plan from the new site takes the button away", async () => {
  const owner = await person();
  const { plan } = await account([owner]);
  const stored = await storedPlan({
    owner,
    plan: `sub_new_${owner.id}`,
    customer: `cus_new_${owner.id}`,
    status: "canceled",
  });
  const running = stripePlan(plan);
  assert.equal((await button(owner.id, [running])).state, "open");
  await db.execute("UPDATE egghead_Subscription SET status = 'active' WHERE id = ?", [stored]);
  assert.equal((await count([running])).outcomes[plan], "new_site_plan");
});

const SHARED = { state: "refused", reason: "shared_customer", subscriptionId: null };

void test("another member's plan on the customer, even an ended one, takes the button away", async () => {
  const [owner, other] = [await person(), await person()];
  const { plan } = await account([owner]);
  const running = stripePlan(plan);
  const customer = running.customer.id;
  const direct = railsId();
  await grant({ sourceId: direct, userId: other.id, deleted: true });
  await db.execute(
    "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
    [`sub_${direct}`, direct],
  );
  const theirs = [
    (await account([other], { closed: true })).plan,
    (await account([other], { team: false, closed: true })).plan,
    `sub_${direct}`,
  ];
  await mapInOrder(theirs, async (ended) => {
    assert.deepEqual(await button(owner.id, [running], { [customer]: [ended] }), SHARED, ended);
  });
  assert.equal(
    (await count([running], null, { [customer]: theirs })).outcomes[plan],
    "shared_customer",
  );
  // Both still running: neither may see the other's.
  const second = await account([other]);
  const both = [running, stripePlan(second.plan, { customer })];
  assert.deepEqual(await button(owner.id, both), SHARED);
  assert.deepEqual(await button(other.id, both), SHARED);
});

void test("the member's own ended plans keep the button, and an unknown one is listed for Rails", async () => {
  const owner = await person();
  const [live, ended] = [await account([owner]), await account([owner], { closed: true })];
  const running = stripePlan(live.plan);
  // In the map, but nothing says who paid.
  const nameless = await account([], { closed: true });
  const others = {
    [running.customer.id]: [ended.plan, "sub_before_the_import", nameless.plan],
  };
  assert.equal((await button(owner.id, [running], others)).state, "open");
  const counted = await count([running], null, others);
  assert.equal(counted.report.button.customersWithUnknownPlans, 1);
  assert.deepEqual(counted.ids.unknownPlans, [
    { customerId: running.customer.id, subscriptionId: "sub_before_the_import" },
    { customerId: running.customer.id, subscriptionId: nameless.plan },
  ]);
  // Without a button, nobody can open that customer's page.
  await storedPlan({
    owner,
    plan: `sub_beside_${owner.id}`,
    customer: `cus_beside_${owner.id}`,
    status: "active",
  });
  const refused = await count([running], null, others);
  assert.equal(refused.outcomes[live.plan], "new_site_plan");
  assert.equal(refused.report.button.customersWithUnknownPlans, 0);
  assert.deepEqual(refused.ids.unknownPlans, []);
});

void test("a plan that names another member in Stripe takes the button away, mapped or not", async () => {
  const owner = await person();
  const { plan } = await account([owner]);
  const running = stripePlan(plan);
  const open = (userId: string | null) =>
    importedPortal(
      db,
      {
        runningPlan: async (id) => (id === plan ? asStripe(running) : null),
        customerPlans: async () => [
          { id: plan, userId: null },
          { id: "sub_nobody_mapped", userId },
        ],
      },
      owner.id,
      NOW,
    );
  assert.deepEqual(await open("someone_else"), SHARED);
  assert.equal((await open(owner.id)).state, "open");
  assert.equal((await open(null)).state, "open");
});

void test("the count says who else could be missed", async () => {
  const [plain, teammate, seatless] = [await person(), await person(), await person()];
  const plans = [
    await account([plain]),
    await account([teammate]),
    await account([seatless], { seat: false }),
  ].map((made, n) =>
    stripePlan(made.plan, {
      customerFacts: {
        // Capitals and spaces make no other address.
        email: n === 0 ? ` ${plain.id.toUpperCase()}@example.invalid` : "accounts@example.invalid",
      },
    }),
  );
  const boss = await person();
  const stored = await storedPlan({
    owner: boss,
    plan: `sub_boss_${boss.id}`,
    customer: `cus_boss_${boss.id}`,
    status: "active",
  });
  const onTeam = (fields: object) =>
    db.execute("UPDATE egghead_Subscription SET fields = ? WHERE id = ?", [
      JSON.stringify(fields),
      stored,
    ]);
  await db.execute(
    `INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId)
     VALUES (?, ?, ?, 'stripe_subscription', ?)`,
    [`seat_${++next}`, ACCESS, teammate.id, stored],
  );
  const facts = async () => {
    const { button: found } = (await count(plans)).report;
    return [
      found.members,
      found.membersOnAnothersTeam,
      found.membersWithAnotherStripeAddress,
      found.andWithoutLibraryAccess,
    ];
  };
  const team = { ownerId: boss.id, membershipKind: "team", seats: 5 };
  await onTeam(team);
  assert.deepEqual(await facts(), [3, 1, 2, 1]);
  await onTeam({ ...team, ownerId: teammate.id });
  assert.deepEqual(await facts(), [3, 0, 2, 1]);
  // Somebody else's plan for one person is no team.
  await onTeam({ ownerId: boss.id });
  assert.deepEqual(await facts(), [3, 0, 2, 1]);
});

void test("an owner whose plan has only seat grants is told to ask, never that there is no plan", async () => {
  const owner = await person();
  const teammate = await person();
  const { plan, organizationId } = await account([owner], { team: false });
  const running = stripePlan(plan);
  await member(organizationId, teammate, false);
  const refused = { state: "refused", reason: "only_seat_grants", subscriptionId: plan };
  assert.deepEqual(await button(owner.id, [running]), refused);
  assert.equal((await button(teammate.id, [running])).state, "none");
  // Nor is it hidden behind a plan of theirs that is in order.
  const fine = stripePlan((await account([owner])).plan, { customer: running.customer.id });
  assert.deepEqual(await button(owner.id, [running, fine]), refused);
  assert.equal((await button(owner.id, [fine])).state, "open");
});

void test("a customer the new site has on record for someone else takes the button away", async () => {
  const [owner, other] = [await person(), await person()];
  const { plan } = await account([owner]);
  const running = stripePlan(plan);
  const store = (who: Person, identifier: string) =>
    db.execute(
      "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier) VALUES (?, ?, 'ma', ?)",
      [`customer_${++next}`, who.id, identifier],
    );
  await store(other, running.customer.id);
  assert.deepEqual(await button(owner.id, [running]), SHARED);
  const own = await account([owner]);
  const mine = stripePlan(own.plan);
  await store(owner, mine.customer.id);
  assert.equal((await button(owner.id, [mine])).state, "open");
});

void test("a plan whose owner changed at a handover isn't the old owner's to open", async () => {
  const [former, current] = [await person(), await person()];
  const made = await account([former], { closed: true });
  const running = stripePlan(made.plan);
  await storedPlan({
    owner: current,
    plan: made.plan,
    customer: running.customer.id,
    status: "active",
    handover: {
      state: "adopted",
      source: SOURCE,
      sourceId: made.sourceId,
      organizationId: made.organizationId,
      adoptedAt: NOW - DAY,
      releasedAt: null,
      closedGrants: [{ id: "grant_team", userId: null }],
      clearedMemberships: [],
    },
  });
  assert.deepEqual(await button(former.id, [running]), {
    state: "refused",
    reason: "other_member",
    subscriptionId: made.plan,
  });
  assert.equal((await button(current.id, [running])).state, "none");
});

void test("each owner problem has its own reason", async () => {
  const good = await person();
  const cases: [string, string][] = [
    [(await account([await person()], { mapped: false })).plan, "no_map_row"],
    [(await account([await person()], { closed: true })).plan, "grants_closed"],
    [(await account([await person()], { team: false })).plan, "only_seat_grants"],
    [(await account([await person()], { team: false, closed: true })).plan, "grants_closed"],
    [(await account([])).plan, "no_owner"],
    [(await account([good, await person()])).plan, "several_owners"],
    [(await account([{ id: "user_not_imported", railsId: railsId() }])).plan, "owner_no_account"],
    [(await account([await person({ role: "banned" })])).plan, "owner_banned"],
    [(await account([await person({ banned: true })])).plan, "owner_banned"],
    [(await account([await person({ email: "not an address" })])).plan, "owner_no_address"],
    [
      (await account([await person({ id: "erased", email: "erased@users.invalid" })])).plan,
      "owner_erased",
    ],
    [(await account([{ ...good, railsId: "999999999" }])).plan, "owner_mismatch"],
  ];
  const counted = await count(cases.map(([plan]) => stripePlan(plan)));
  assert.deepEqual(counted.outcomes, Object.fromEntries(cases));
  assert.equal(counted.report.button.plans, 0);
});

/** A customer whose billing moves from Rails at `since`. */
const flip = (since: number, owner: "cb" | "rails" = "cb") => ({
  metadata: {
    egghead_owner: owner,
    egghead_owner_timeline: serializeTimeline([
      { owner: "rails", since: 0 },
      { owner, since },
    ]),
    egghead_owner_generation: "1",
  },
});

void test("each Stripe problem has its own reason", async () => {
  const facts: [Record<string, unknown>, string][] = [
    [{ deleted: true }, "customer_deleted"],
    [{ email: null }, "customer_no_address"],
    [{ email: "erased@users.invalid" }, "customer_erased"],
    [{ metadata: { userId: "someone_else" } }, "tagged_other_member"],
    [{ metadata: { egghead_checkout: "membership-v1" } }, "new_site_checkout"],
    [{ metadata: { egghead_owner_timeline: "nonsense" } }, "marker_unreadable"],
    [flip(NOW + DAY), "handover_scheduled"],
  ];
  const cases = await mapInOrder(facts, async ([customerFacts, reason]) => {
    const { plan } = await account([await person()]);
    return { plan: stripePlan(plan, { customerFacts }), reason };
  });
  const counted = await count(cases.map((entry) => entry.plan));
  assert.deepEqual(
    counted.outcomes,
    Object.fromEntries(cases.map((entry) => [entry.plan.id, entry.reason])),
  );
});

void test("a plan the new site bills is counted by name, and only our own record clears it", async () => {
  const owner = await person();
  const [moved, unrecorded] = [await account([owner], { closed: true }), await account([owner])];
  const customerFacts = flip(NOW - DAY);
  const plans = [
    stripePlan(moved.plan, { customerFacts }),
    stripePlan("sub_bought_here", { customerFacts }),
    stripePlan(unrecorded.plan, { customerFacts }),
    // An old plan the import missed, on a customer that carries the marker.
    stripePlan("sub_never_stored", { customerFacts }),
    stripePlan("sub_import_row_only", { customerFacts }),
    stripePlan("sub_row_ended", { customerFacts }),
    stripePlan("sub_row_elsewhere", { customerFacts }),
  ];
  await storedPlan({
    owner,
    plan: moved.plan,
    customer: plans[0]?.customer.id ?? "",
    status: "active",
    handover: {
      state: "adopted",
      source: SOURCE,
      sourceId: moved.sourceId,
      organizationId: moved.organizationId,
      adoptedAt: NOW - DAY,
      releasedAt: null,
      closedGrants: [{ id: "grant_team", userId: null }],
      clearedMemberships: [],
    },
  });
  // A row for it that doesn't say it moved is no record either.
  await storedPlan({
    owner,
    plan: unrecorded.plan,
    customer: plans[2]?.customer.id ?? "",
    status: "active",
  });
  await storedPlan({
    owner,
    plan: "sub_bought_here",
    customer: plans[1]?.customer.id ?? "",
    status: "active",
  });
  const importRow = await storedPlan({
    owner,
    plan: "sub_import_row_only",
    customer: plans[4]?.customer.id ?? "",
    status: "active",
  });
  await db.execute("UPDATE egghead_Subscription SET fields = ? WHERE id = ?", [
    JSON.stringify({ source: SOURCE }),
    importRow,
  ]);
  // An old row of ours that says the plan ended, or names another customer.
  await storedPlan({
    owner,
    plan: "sub_row_ended",
    customer: plans[5]?.customer.id ?? "",
    status: "canceled",
  });
  await storedPlan({
    owner,
    plan: "sub_row_elsewhere",
    customer: "cus_another",
    status: "active",
  });
  const counted = await count(plans);
  assert.deepEqual(counted.outcomes, {
    [unrecorded.plan]: "adoption_not_recorded",
    sub_never_stored: "new_site_not_recorded",
    sub_import_row_only: "new_site_not_recorded",
    sub_row_ended: "new_site_not_recorded",
    sub_row_elsewhere: "new_site_not_recorded",
  });
  const {
    importedButNotRunning: _,
    importedWithoutStripe: __,
    ownersNotPaying: ___,
    unknownToStripe: ____,
    ...running
  } = counted.report.running;
  assert.deepEqual(running, { onStripe: 7, newSite: 2, newSiteImported: 1, oldSite: 5 });
  assert.deepEqual(
    counted.ids.newSitePlans.map((row) => [row.subscriptionId, row.imported, row.recorded]),
    [
      [moved.plan, true, true],
      ["sub_bought_here", false, true],
      [unrecorded.plan, true, false],
      ["sub_never_stored", false, false],
      ["sub_import_row_only", false, false],
      ["sub_row_ended", false, false],
      ["sub_row_elsewhere", false, false],
    ],
  );
});

void test("an owner of a team whose plan somebody else pays for is named", async () => {
  const [payer, first, second, former, now] = [
    await person(),
    await person(),
    await person(),
    await person(),
    await person(),
  ];
  const fine = await account([payer]);
  // Two owners, so nobody is known to pay.
  const both = await account([first, second]);
  // A team that moved here: its old owner still has the role in the old records.
  const moved = await account([former], { closed: true });
  const plans = [fine, both, moved].map((made) =>
    stripePlan(made.plan, made === moved ? { customerFacts: flip(NOW - DAY) } : {}),
  );
  await storedPlan({
    owner: now,
    plan: moved.plan,
    customer: plans[2]?.customer.id ?? "",
    status: "active",
    handover: {
      state: "adopted",
      source: SOURCE,
      sourceId: moved.sourceId,
      organizationId: moved.organizationId,
      adoptedAt: NOW - DAY,
      releasedAt: null,
      closedGrants: [{ id: "grant_team", userId: null }],
      clearedMemberships: [],
    },
  });
  const { report, ids } = await count(plans);
  assert.equal(report.running.ownersNotPaying, 3);
  assert.deepEqual(
    ids.ownersNotPaying.toSorted((a, b) => a.userId.localeCompare(b.userId)),
    [
      { subscriptionId: both.plan, userId: first.id },
      { subscriptionId: both.plan, userId: second.id },
      { subscriptionId: moved.plan, userId: former.id },
    ].toSorted((a, b) => a.userId.localeCompare(b.userId)),
  );
  // What they'd be told is what the lookup says.
  assert.equal((await button(former.id, plans)).state, "refused");
  assert.equal((await count([stripePlan(fine.plan)])).report.running.ownersNotPaying, 0);
});

void test("an import that gives access for a plan Stripe doesn't have running is named", async () => {
  const [running, gone, ended, closed] = [
    await account([await person()]),
    await account([await person()]),
    await account([await person()], { expired: true }),
    await account([await person()], { closed: true }),
  ];
  const unmapped = await account([await person()], { mapped: false });
  const without = (await count([stripePlan(running.plan)])).report.running;
  // The old site's own ids: a gift, and customers it invoices. The last one owns a
  // team without a seat, so nothing gives them access.
  const unseated = await person();
  const standIns = [
    await account([await person()], { named: "sub_gift_not_in_stripe_" }),
    await account([await person()], { named: "sub_gift_not_in_stripe_", seat: false }),
    await account([await person()], { named: "sub_not_in_stripe_" }),
    await account([unseated], { named: "cus_not_in_stripe_", seat: false }),
  ];
  await account([await person()], { named: "cus_not_in_stripe_", seat: false, closed: true });
  // Two teams it invoices with nothing but a teammate's seat: the first has an owner
  // on record, without a seat, and the second has none.
  const seatOnlyOwner = await person();
  const seatOnly = await mapInOrder([[seatOnlyOwner], []], async (owners) => {
    const made = await account(owners, { named: "sub_not_in_stripe_", team: false, seat: false });
    const mate = await person();
    const membershipId = await member(made.organizationId, mate, false);
    await grant({ ...made, userId: mate.id, membershipId });
    return made;
  });
  const { report, ids } = await count([stripePlan(running.plan)]);
  assert.deepEqual(without.importedWithoutStripe, {
    gifts: 0,
    invoicedByHand: 0,
    invoicedPayersWithoutAccess: 0,
    invoicedWithoutPayer: 0,
  });
  assert.deepEqual(report.running.importedWithoutStripe, {
    gifts: 2,
    invoicedByHand: 4,
    invoicedPayersWithoutAccess: 2,
    invoicedWithoutPayer: 1,
  });
  assert.deepEqual(
    ids.invoicedPayersWithoutAccess.toSorted((a, b) => a.userId.localeCompare(b.userId)),
    [
      { subscriptionId: standIns[3]?.plan, userId: unseated.id },
      { subscriptionId: seatOnly[0]?.plan, userId: seatOnlyOwner.id },
    ].toSorted((a, b) => a.userId.localeCompare(b.userId)),
  );
  assert.deepEqual(ids.invoicedWithoutPayer, [seatOnly[1]?.plan]);
  assert.equal(report.running.importedButNotRunning, without.importedButNotRunning);
  // Other cases left theirs behind, so only these eleven are looked at.
  assert.deepEqual(
    [running, gone, ended, closed, unmapped, ...standIns, ...seatOnly].filter(({ plan }) =>
      ids.importedButNotRunning.includes(plan),
    ),
    [gone],
  );
  assert.equal(report.running.importedButNotRunning, ids.importedButNotRunning.length);
  assert.equal(new Set(ids.importedButNotRunning).size, ids.importedButNotRunning.length);
});

void test("a plan Stripe doesn't know costs its member the button, as on the page", async () => {
  const [payer, other] = [await person(), await person()];
  const [good, lost] = [await account([payer]), await account([payer], { closed: true })];
  const fine = await account([other]);
  const plans = [stripePlan(good.plan), stripePlan(fine.plan)];
  const counted = await count(plans, null, undefined, [lost.plan]);
  assert.deepEqual(counted.outcomes, {
    [good.plan]: "member_has_unknown_plan",
    [fine.plan]: "button_individual",
  });
  assert.equal(counted.report.running.unknownToStripe, 1);
  assert.deepEqual(counted.ids.unknownToStripe, [lost.plan]);
  // It has its own line, live or not, and only that one.
  const live = await count(plans, null, undefined, [lost.plan, good.plan, fine.plan]);
  assert.equal(live.report.running.unknownToStripe, 1);
  const stopped = await count([stripePlan(fine.plan)], null, undefined, [lost.plan, good.plan]);
  assert.deepEqual(stopped.ids.unknownToStripe.toSorted(), [good.plan, lost.plan].toSorted());
  assert.ok(!stopped.ids.importedButNotRunning.includes(good.plan));
  assert.ok((await count([stripePlan(fine.plan)])).ids.importedButNotRunning.includes(good.plan));
  assert.equal((await count(plans)).report.running.unknownToStripe, 0);
  assert.equal((await count(plans)).outcomes[good.plan], "button_individual");
});

void test("a failed look at an ended plan ends the count", async () => {
  await account([await person()]);
  await assert.rejects(
    countOldSiteBilling({
      db,
      plans: [],
      customerPlans: async () => [],
      known: async () => Promise.reject(new Error("stripe_read_failed_500")),
      now: NOW,
      blocked: null,
    }),
    /stripe_read_failed_500/,
  );
});

void test("a gift's made-up id never reaches Stripe, and doesn't hide a plan they pay for", async () => {
  const [both, giftOnly] = [await person(), await person()];
  const paid = await account([both]);
  await account([both], { named: "sub_gift_not_in_stripe_" });
  await account([both], { named: "cus_not_in_stripe_" });
  await account([giftOnly], { named: "sub_gift_not_in_stripe_" });
  // Ends the way a real gift does, or was given long ago.
  await account([giftOnly], { named: "sub_gift_not_in_stripe_", closed: true });
  const asked: string[] = [];
  const running = stripePlan(paid.plan);
  const stripe = {
    runningPlan: async (id: string) => {
      asked.push(id);
      return id === paid.plan ? asStripe(running) : null;
    },
    customerPlans: plansOn([running]),
  };
  assert.equal((await importedPortal(db, stripe, both.id, NOW)).state, "open");
  assert.deepEqual(await importedPortal(db, stripe, giftOnly.id, NOW), { state: "none" });
  assert.deepEqual(asked, [paid.plan]);
});

void test("only the old site's own made-up ids are left out", () => {
  assert.deepEqual(
    [
      "sub_gift_not_in_stripe",
      "sub_gift_not_in_stripe_0a1b",
      "sub_not_in_stripe_0a1b",
      "cus_not_in_stripe_0a1b",
      "sub_1AbCdEfGh",
      "sub_not_in_stripes",
      "xsub_gift_not_in_stripe_0a1b",
      "sub_gift_1",
    ].flatMap((id) => (isStandInPlan(id) ? [[id, isGiftPlan(id)]] : [])),
    [
      ["sub_gift_not_in_stripe", true],
      ["sub_gift_not_in_stripe_0a1b", true],
      ["sub_not_in_stripe_0a1b", false],
      ["cus_not_in_stripe_0a1b", false],
    ],
  );
});

void test("one refused plan takes the member's other plan with it, under its own name", async () => {
  const owner = await person();
  const [bad, fine] = [await account([owner]), await account([owner])];
  const counted = await count([
    stripePlan(bad.plan, { customerFacts: { email: null } }),
    stripePlan(fine.plan),
  ]);
  assert.equal(counted.outcomes[bad.plan], "customer_no_address");
  assert.equal(counted.outcomes[fine.plan], "other_plan_refused");
});

void test("a plan outside the catalogue is reported, mapped or not", async () => {
  const { plan } = await account([await person()]);
  const counted = await count([
    stripePlan("sub_elsewhere", { product: "prod_elsewhere" }),
    stripePlan(plan, { product: "prod_unlisted" }),
  ]);
  assert.deepEqual(counted.outcomes, { sub_elsewhere: "plan_unknown", [plan]: "not_in_catalogue" });
});

void test("renewals: earliest date, 7 and 30 days, and nothing for a plan set to end", async () => {
  const made = await mapInOrder([3, 7, 8, 30, 31], async (renewsIn) => {
    const { plan } = await account([await person()], { mapped: false });
    return stripePlan(plan, { renewsIn });
  });
  const ending = await account([await person()], { mapped: false });
  // Set to end only after its next renewal, and one Stripe gives no date for.
  const late = await account([await person()], { mapped: false });
  const undated = await account([await person()], { mapped: false });
  const empty = await account([await person()], { mapped: false });
  const { report } = await count([
    ...made,
    { ...stripePlan(late.plan, { renewsIn: 40 }), cancel_at: NOW + 50 * DAY },
    { ...stripePlan(undated.plan), current_period_end: null },
    // An old team without a seat left still renews, and has a date.
    stripePlan(empty.plan, { renewsIn: 45, seats: 0 }),
    stripePlan(ending.plan, { renewsIn: 1, ending: true, status: "past_due" }),
  ]);
  assert.deepEqual(report.noButton.reasons, {
    no_map_row: {
      plans: 9,
      earliestRenewal: "2026-12-28",
      renewingWithin7Days: 2,
      renewingWithin30Days: 4,
      renewalDateUnknown: 1,
      pastDue: 1,
      setToEnd: 1,
    },
  });
});

void test("the block list is counted per member, and says when nobody was checked", async () => {
  const [listed, free] = [await person(), await person()];
  const [a, b] = [await account([listed]), await account([free])];
  const plans = [stripePlan(a.plan), stripePlan(b.plan)];
  const checked = await count(plans, [`${listed.id}@example.invalid`]);
  assert.equal(checked.report.button.membersOnBlockList, 1);
  assert.equal((await count(plans)).report.button.membersOnBlockList, "not checked: no key");
});

void test("the printed report and the private file hold what they should, and no address", async () => {
  const owner = await person();
  const [ok, missing] = [
    await account([owner]),
    await account([await person()], { mapped: false }),
  ];
  const { report, ids } = await count([stripePlan(ok.plan), stripePlan(missing.plan)], []);
  assert.doesNotMatch(JSON.stringify(report), /sub_|cus_|user_|@/);
  assert.doesNotMatch(JSON.stringify(ids), /@/);
  assert.deepEqual(
    ids.plans.map((plan) => [plan.subscriptionId, plan.outcome]),
    [
      [ok.plan, "button_individual"],
      [missing.plan, "no_map_row"],
    ],
  );
});

void test("a failed database read ends the count instead of becoming an answer", async () => {
  const { plan } = await account([await person()]);
  // The owner's check, and one that only the button's lookup makes.
  await mapInOrder(["egghead_MerchantCustomer mc", "WHERE m.userId = ?"], async (part) => {
    let failed = 0;
    const broken = {
      execute: (sql: string, values: (string | number | null)[]) => {
        if (!sql.includes(part)) return db.execute(sql, values);
        failed += 1;
        return Promise.reject(Object.assign(new Error("gone"), { code: "ECONNRESET" }));
      },
    };
    await assert.rejects(
      countOldSiteBilling({
        db: broken,
        plans: [stripePlan(plan)],
        customerPlans: async () => [{ id: plan, userId: null }],
        known: async () => true,
        now: NOW,
        blocked: null,
      }),
      /gone/,
    );
    assert.ok(failed > 0);
  });
});

void test("all three reads of the grants and members use an index, whatever the table's size", async () => {
  const owner = await person();
  const { plan } = await account([owner]);
  // Enough other members' grants for a scan to lose.
  await db.query(
    `INSERT INTO egghead_Entitlement (id, entitlementType, organizationId, sourceType, sourceId)
     WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 900)
     SELECT CONCAT('filler_', i), ?, CONCAT('filler_org_', i), ?, CONCAT('5', LPAD(i, 6, '0')) FROM n`,
    [ACCESS, SOURCE],
  );
  await db.query(
    `INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId)
     WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 900)
     SELECT CONCAT('filler_', i), CONCAT('filler_org_', i), 'filler', CONCAT('filler_user_', i) FROM n`,
  );
  await db.query("ANALYZE TABLE egghead_Entitlement, egghead_OrganizationMembership");
  const seen: { sql: string; values: (string | number | null)[] }[] = [];
  const recording = {
    execute: (sql: string, values: (string | number | null)[]) => {
      seen.push({ sql, values });
      return db.execute(sql, values);
    },
  };
  assert.equal((await renewalRecipient(recording, plan, "cus_any"))?.userId, owner.id);
  assert.deepEqual(await importedPlanIds(recording, owner.id), [plan]);
  assert.equal(await othersOnAccount(recording, owner.id, plan), false);
  const explained = z.array(z.object({ table: z.string().nullable(), rows: z.coerce.number() }));
  const plans = await mapInOrder(
    seen.filter(({ sql }) => sql.includes("egghead_Entitlement")),
    async ({ sql, values }) => {
      const [result] = await db.query(`EXPLAIN ${sql}`, values);
      return explained.parse(result).filter((row) => row.table === "g" || row.table === "m");
    },
  );
  assert.equal(plans.length, 3);
  for (const row of plans.flat()) assert.ok(row.rows < 20, `read ${row.rows} rows of ${row.table}`);
});

/** What checkout asks before it sells someone a plan. */
function pays(userId: string, plans: RunningPlan[]) {
  const running = new Map(plans.map((plan) => [plan.id, asStripe(plan)]));
  const asked: string[] = [];
  const answer = paysForImportedPlan(
    db,
    async (id) => {
      asked.push(id);
      return running.get(id) ?? null;
    },
    userId,
  );
  return answer.then((result) => ({ pays: result, asked: asked.toSorted() }));
}

void test("checkout finds a running old plan by its owner, not by the address in Stripe", async () => {
  // No seat, so no library access, and Stripe has an address of the company's.
  const boss = await person();
  const { plan } = await account([boss], { seat: false });
  await mapInOrder(["active", "past_due", "trialing"] as const, async (status) => {
    assert.equal((await pays(boss.id, [stripePlan(plan, { status })])).pays, true);
  });
  // A failed payment has ended the grant already.
  const lapsed = await person();
  const expired = await account([lapsed], { expired: true });
  const pastDue = stripePlan(expired.plan, { status: "past_due" });
  assert.equal((await pays(lapsed.id, [pastDue])).pays, true);
});

void test("an ended old plan doesn't stop a purchase, and nobody else's does", async () => {
  const [boss, teammate, stranger] = [await person(), await person(), await person()];
  const made = await account([boss]);
  const membershipId = await member(made.organizationId, teammate, false);
  await grant({
    sourceId: made.sourceId,
    organizationId: made.organizationId,
    userId: teammate.id,
    membershipId,
  });
  assert.deepEqual(await pays(boss.id, []), { pays: false, asked: [made.plan] });
  const running = [stripePlan(made.plan)];
  // Neither has an old plan of their own, so Stripe isn't asked at all.
  assert.deepEqual(await pays(teammate.id, running), { pays: false, asked: [] });
  assert.deepEqual(await pays(stranger.id, running), { pays: false, asked: [] });
});

void test("someone with an old gift can buy, and Stripe isn't asked for its made-up id", async () => {
  const buyer = await person();
  await account([buyer], { named: "sub_gift_not_in_stripe_" });
  await account([buyer], { named: "sub_gift_not_in_stripe_", closed: true });
  const asked = async () => Promise.reject(new Error(`No such subscription for ${buyer.id}`));
  assert.equal(await paysForImportedPlan(db, asked, buyer.id), false);
});

void test("a plan somebody else took over is theirs; one without a clear owner still counts", async () => {
  const [old, now] = [await person(), await person()];
  const made = await account([now]);
  // The old owner's own grant, closed when the plan went to somebody else.
  await grant({ sourceId: made.sourceId, userId: old.id, deleted: true });
  const running = [stripePlan(made.plan)];
  assert.deepEqual(await pays(old.id, running), { pays: false, asked: [made.plan] });
  assert.equal((await pays(now.id, running)).pays, true);
  const unclear = await person();
  const closed = await account([unclear], { closed: true });
  assert.equal((await pays(unclear.id, [stripePlan(closed.plan)])).pays, true);
});

void test("one running plan among ended ones is enough, and a failed read is no answer", async () => {
  const owner = await person();
  const [ended, live] = [await account([owner]), await account([owner])];
  assert.deepEqual(await pays(owner.id, [stripePlan(live.plan)]), {
    pays: true,
    asked: [ended.plan, live.plan].toSorted(),
  });
  await assert.rejects(
    paysForImportedPlan(db, async () => Promise.reject(new Error("stripe is down")), owner.id),
    /stripe is down/,
  );
});
