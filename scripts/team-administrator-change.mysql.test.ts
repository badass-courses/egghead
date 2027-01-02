// A change of team administrator on real MySQL 8, with a fake Stripe that can
// fail before, during and after its writes. The billing writer, the billing
// page's reads and builder's portal are the real ones. Creates and drops its own
// loopback *_test schema from the live-schema fixture.
// TEAM_ADMINISTRATOR_MYSQL_URL=mysql://root@127.0.0.1:3306/ pnpm team:administrator-change:mysql-test
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before as beforeAll, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  membershipCustomerMetadata,
  membershipDestination,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import mysql from "mysql2/promise";
import { z } from "zod";
import { runPayment } from "../apps/builder-egghead/src/server/membership/stripe";
import { bridgeHash } from "../apps/web/src/access/access-bridge-model";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import type { SubscriptionSnapshot } from "../apps/web/src/subscriptions/lifecycle";
import { billingOverlap, membershipPortal } from "../apps/web/src/subscriptions/pilot";
import { renewalRecipient } from "../apps/web/src/subscriptions/renewal/recipient";
import { teamInviteKey } from "../apps/web/src/subscriptions/team-contracts";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import type { ChangeDeps } from "./member-email-change";
import { privateScratchRoot } from "./private-scratch";
import {
  APPROVAL,
  printTeamAdministratorChange,
  runTeamAdministratorChange,
} from "./team-administrator-change";
import {
  AdministratorChangeRefused,
  administratorReceiptSchema,
  planText,
  type AdministratorRefusal,
} from "./team-administrator-change-model";

const raw = process.env["TEAM_ADMINISTRATOR_MYSQL_URL"];
if (!raw) throw new Error("TEAM_ADMINISTRATOR_MYSQL_URL must name a disposable loopback MySQL");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("The team administrator suite refuses nonlocal MySQL");
const schema = `team_administrator_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = schemaUrl.href;
process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";

const { getMembershipDatabase } = await import("../apps/web/src/subscriptions/database");
const { createSubscriptionStore } = await import("../apps/web/src/subscriptions/store");
const { getBillingSubscriptionForUser, getCurrentSubscriptionForUser } =
  await import("../apps/web/src/subscriptions/status");
const { getOwnedTeamSubscription } = await import("../apps/web/src/subscriptions/team");
const { getEggheadMysqlPool } = await import("../apps/web/src/db/local-docker");

const KEY = "synthetic-suppression-key-not-a-real-secret";
const hash = (email: string) => suppressionHmac(email, KEY);
const admin = await mysql.createConnection({ uri: server.href, timezone: "Z" });
await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const db = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
const root = await mkdtemp(join(await privateScratchRoot(), "team-administrator-"));
after(async () => {
  await db.end();
  await getEggheadMysqlPool().end();
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.end();
  await rm(root, { recursive: true });
});
beforeAll(async () => {
  const fixture = await readFile(
    new URL("../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
    "utf8",
  );
  await mapInOrder(fixtureStatements(fixture), (statement) => db.query(statement));
});

/** Everything the script prints, and every refusal it throws, is checked. */
const PERSONAL = /@|Synthetic|cus_|sub_|pm_|person-\d/;
const printed: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const)
  console[method] = (...values: unknown[]) => {
    printed.push(values.map(String).join(" "));
  };
const namesNobody = (text: string) => assert.doesNotMatch(text, PERSONAL);

// --- Fake Stripe -----------------------------------------------------------

type FakeCustomer = {
  id: string;
  email: string | null;
  metadata: Record<string, string>;
  livemode: boolean;
  invoice_settings?: { default_payment_method: string | { id: string } | null };
  default_source?: string | null;
};
type FakePlan = {
  id: string;
  customer: string;
  status: string;
  ended_at: number | null;
  metadata: Record<string, string>;
  livemode: boolean;
  cancel_at_period_end: boolean;
  default_payment_method?: string | null;
  default_source?: string | null;
};
/** `before`: nothing is written. `lost`: written, but the reply never comes.
 * `ignored`: Stripe says yes and keeps the old value. */
type Failure = "before" | "lost" | "ignored" | null;
const outage = () => new Error("synthetic Stripe outage quoting person@example.invalid");
const DESTINATION = membershipDestination("https://egghead.io");
assert.ok(DESTINATION);
const destination = DESTINATION;
const PORTAL_ENV = { SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION: "bpc_fixture" };

const page = <T>(data: T[]) => ({ data: structuredClone(data), has_more: false });

function fakeStripe() {
  const customers = new Map<string, FakeCustomer>();
  const plans = new Map<string, FakePlan>();
  /** Payment methods by customer, and invoices with the plan each is for. */
  const cards = new Map<string, string[]>();
  const invoices: { id: string; customer: string; subscription: string | null }[] = [];
  const state: {
    customer: Failure;
    plan: Failure;
    unread: "customer" | "invoices" | null;
    writes: string[];
  } = { customer: null, plan: null, unread: null, writes: [] };
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  const write = (
    failure: Failure,
    row: { id: string; email?: string | null; metadata: Record<string, string> } | undefined,
    input: { email?: string; metadata?: Record<string, string> },
  ) => {
    if (failure === "before") throw outage();
    assert.ok(row);
    if (failure !== "ignored") {
      if (input.email) row.email = input.email;
      Object.assign(row.metadata, input.metadata);
      state.writes.push(row.id);
    }
    if (failure === "lost") throw outage();
    return structuredClone(row);
  };
  Object.assign(stripe.customers, {
    retrieve: async (id: string) => {
      if (state.unread === "customer") throw outage();
      const found = customers.get(id);
      return found
        ? {
            invoice_settings: { default_payment_method: null },
            default_source: null,
            ...structuredClone(found),
          }
        : { id, deleted: true };
    },
    listPaymentMethods: async (id: string) =>
      page((cards.get(id) ?? []).map((card) => ({ id: card }))),
    list: async ({ email }: { email: string }) =>
      page([...customers.values()].filter((row) => row.email === email)),
    search: async ({ query }: { query: string }) => {
      const email = z.string().parse(JSON.parse(/^email:(".*")$/.exec(query)?.[1] ?? "null"));
      return page([...customers.values()].filter((row) => row.email?.toLowerCase() === email));
    },
    update: async (id: string, input: { email?: string; metadata?: Record<string, string> }) =>
      write(state.customer, customers.get(id), input),
  });
  const items = {
    has_more: false,
    data: [{ price: { id: "price_x", product: EGGHEAD_STRIPE_CATALOGUE.products[0] } }],
  };
  Object.assign(stripe.subscriptions, {
    retrieve: async (id: string) => ({ ...structuredClone(plans.get(id)), items }),
    list: async ({ customer, status }: { customer: string; status: string }) => {
      // Anything narrower would hide an ended or past-due plan.
      assert.equal(status, "all");
      return page(
        [...plans.values()]
          .filter((row) => row.customer === customer)
          .map((row) =>
            Object.assign(
              { default_payment_method: null, default_source: null },
              structuredClone(row),
              { items },
            ),
          ),
      );
    },
    update: async (id: string, input: { metadata: Record<string, string> }) =>
      write(state.plan, plans.get(id), input),
  });
  Object.assign(stripe.invoices, {
    list: ({ customer }: { customer: string }) => ({
      autoPagingToArray: async ({ limit }: { limit: number }) => {
        if (state.unread === "invoices") throw outage();
        return structuredClone(invoices.filter((row) => row.customer === customer).slice(0, limit));
      },
    }),
  });
  Object.assign(stripe.billingPortal.configurations, {
    retrieve: async (id: string) => ({
      id,
      livemode: true,
      active: true,
      is_default: false,
      metadata: { egghead_portal: destination.portalLabel },
      default_return_url: destination.profile,
      features: {
        customer_update: { enabled: false },
        invoice_history: { enabled: destination.portalInvoices },
        payment_method_update: { enabled: true },
        subscription_cancel: {
          enabled: true,
          mode: "at_period_end",
          proration_behavior: "none",
          cancellation_reason: { enabled: false },
        },
        subscription_update: { enabled: false },
      },
    }),
  });
  Object.assign(stripe.billingPortal.sessions, {
    create: async (input: { customer: string; configuration: string }) => ({
      ...input,
      livemode: true,
      flow: null,
      url: "https://billing.stripe.com/p/session/fixture",
    }),
  });
  return { stripe, customers, plans, cards, invoices, state };
}
type Fake = ReturnType<typeof fakeStripe>;

// --- Teams -----------------------------------------------------------------

const DAY = 24 * 60 * 60;
const nowSeconds = Math.floor(Date.now() / 1000);
const PERIOD_END = nowSeconds + 30 * DAY;
const store = createSubscriptionStore(getMembershipDatabase(), Date.now, async () => true);
const readRows = async (sql: string, values: unknown[] = []) =>
  z.array(z.record(z.string(), z.unknown())).parse((await db.query(sql, values))[0]);

let sequence = 0;
async function person(options: { role?: string; fields?: object } = {}) {
  const n = ++sequence;
  const userId = `person-${n}`;
  const email = `person-${n}@example.invalid`;
  await db.query(
    "INSERT INTO egghead_User (id, email, name, role, fields, emailVerified) VALUES (?, ?, 'Synthetic', ?, ?, UTC_TIMESTAMP(3))",
    [userId, email, options.role ?? "user", JSON.stringify(options.fields ?? {})],
  );
  return { userId, email };
}
type Person = Awaited<ReturnType<typeof person>>;

/** `signed`: bought here while signed in, so Stripe names the buyer. `guest`:
 * bought here while signed out. `moved`: moved over from Rails, with an owner
 * flag on its members. */
type Origin = "signed" | "guest" | "moved";

async function teamOf(
  fake: Fake,
  origin: Origin,
  options: { status?: string; state?: object; fields?: object; seatForOld?: boolean } = {},
) {
  const old = await person();
  const next = await person();
  const mate = await person();
  const n = ++sequence;
  const customerId = `cus_team${n}`;
  const stripeId = `sub_team${n}`;
  const subscriptionId = `plan-${n}`;
  const organizationId = `team-${n}`;
  const intentId = randomUUID();
  const sourceId = String(n);
  const status = options.status ?? "active";
  const stamps = {
    site: "egghead.io",
    productId: "egghead-pro",
    priceId: "egghead-pro-annual",
    egghead_owner: "cb",
    egghead_checkout: "membership-v1",
    egghead_team: "team-volume-v1",
    bulk: "true",
  };
  const tags = {
    signed: {
      customer: membershipCustomerMetadata(old.userId),
      plan: { ...stamps, userId: old.userId, organizationId, egghead_checkout_id: randomUUID() },
    },
    guest: {
      customer: signupGuestCustomerMetadata(intentId),
      plan: {
        ...stamps,
        signup: "native",
        signup_intent_id: intentId,
        egghead_checkout_id: intentId,
      },
    },
    moved: {
      customer: {
        egghead_owner: "cb",
        egghead_owner_generation: "2",
        egghead_owner_timeline: "rails@0;cb@1700000000",
      },
      plan: { site: "egghead.io" },
    },
  }[origin];
  fake.customers.set(customerId, {
    id: customerId,
    email: old.email,
    metadata: { ...tags.customer },
    livemode: true,
  });
  fake.plans.set(stripeId, {
    id: stripeId,
    customer: customerId,
    status,
    ended_at: null,
    metadata: { ...tags.plan },
    livemode: true,
    cancel_at_period_end: false,
  });
  fake.cards.set(customerId, [`pm_${n}`]);
  fake.invoices.push({ id: `in_${n}`, customer: customerId, subscription: stripeId });
  await db.query("INSERT INTO egghead_Organization (id, name) VALUES (?, ?)", [
    organizationId,
    `egghead-personal:${old.userId}`,
  ]);
  await mapInOrder([old, next, mate], (who) =>
    db.query(
      "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId, fields) VALUES (?, ?, ?, ?, ?)",
      [
        `${organizationId}-${who.userId}`,
        organizationId,
        old.userId,
        who.userId,
        origin === "moved" ? JSON.stringify({ hasAccountOwnerRole: who === old }) : "{}",
      ],
    ),
  );
  await db.query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'account', ?, 1)",
    [`row-${customerId}`, old.userId, customerId],
  );
  await db.query(
    "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId, status) VALUES (?, 'account', ?, ?, 'product', 1)",
    [`row-${stripeId}`, stripeId, `row-${customerId}`],
  );
  if (origin === "moved")
    await db.query(
      "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
      [stripeId, sourceId],
    );
  const seated = options.seatForOld === false ? [next, mate] : [old, next, mate];
  const state = {
    ownerId: old.userId,
    kind: "team",
    seats: 5,
    status,
    currentPeriodEnd: PERIOD_END,
    assignments: seated.map((who) => ({ userId: who.userId, assignedAt: 1000 })),
    revision: null,
    reduction: null,
    ...options.state,
  };
  await db.query(
    "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES (?, ?, 'egghead-pro', ?, ?, ?)",
    [
      subscriptionId,
      organizationId,
      `row-${stripeId}`,
      status,
      JSON.stringify({
        ownerId: old.userId,
        seats: 5,
        membershipKind: "team",
        membershipState: state,
        ...(origin === "moved"
          ? {
              handover: {
                state: "adopted",
                source: "rails_account_subscription",
                sourceId,
                organizationId,
                adoptedAt: 1000,
                releasedAt: null,
                closedGrants: [{ id: `grant-${n}`, userId: null }],
                clearedMemberships: [],
              },
            }
          : {}),
        ...options.fields,
      }),
    ],
  );
  return {
    origin,
    old,
    next,
    mate,
    customerId,
    stripeId,
    subscriptionId,
    organizationId,
    intentId,
  };
}
type Team = Awaited<ReturnType<typeof teamOf>>;

/** Everyone who counts as the team's administrator, in every place that says so. */
async function administrators(team: Team) {
  const [plan] = await readRows("SELECT fields FROM egghead_Subscription WHERE id = ?", [
    team.subscriptionId,
  ]);
  const fields = z
    .looseObject({ ownerId: z.string(), membershipState: z.looseObject({ ownerId: z.string() }) })
    .parse(plan?.["fields"]);
  const [customer] = await readRows(
    "SELECT userId FROM egghead_MerchantCustomer WHERE identifier = ?",
    [team.customerId],
  );
  const flagged = await readRows(
    "SELECT userId FROM egghead_OrganizationMembership WHERE organizationId = ? AND JSON_EXTRACT(fields, '$.hasAccountOwnerRole') = TRUE",
    [team.organizationId],
  );
  return [
    fields.ownerId,
    fields.membershipState.ownerId,
    customer?.["userId"],
    ...flagged.map((row) => row["userId"]),
  ];
}
async function inviteKey(team: Team) {
  const [row] = await readRows("SELECT fields FROM egghead_Subscription WHERE id = ?", [
    team.subscriptionId,
  ]);
  return teamInviteKey(row?.["fields"]);
}
const everywhere = (team: Team, who: Person) =>
  Array.from({ length: team.origin === "moved" ? 4 : 3 }, () => who.userId);
async function storedState(team: Team) {
  const [row] = await readRows("SELECT status, fields FROM egghead_Subscription WHERE id = ?", [
    team.subscriptionId,
  ]);
  const { membershipState } = z
    .looseObject({ membershipState: z.record(z.string(), z.unknown()) })
    .parse(row?.["fields"]);
  return { rowStatus: row?.["status"], ...membershipState };
}
const inStripe = (fake: Fake, team: Team) => ({
  email: fake.customers.get(team.customerId)?.email,
  customer: fake.customers.get(team.customerId)?.metadata["userId"],
  plan: fake.plans.get(team.stripeId)?.metadata["userId"],
});
const stripeNames = (team: Team, who: Person) => ({
  email: who.email,
  customer: team.origin === "signed" ? who.userId : undefined,
  plan: team.origin === "signed" ? who.userId : undefined,
});

/** An event about this plan, as the billing writer takes it. */
const billingEvent = (team: Team, id: string, billing: Partial<SubscriptionSnapshot> = {}) =>
  store.reconcile(
    {
      stripeSubscriptionId: team.stripeId,
      status: "active",
      seats: 5,
      seatsReported: true,
      currentPeriodEnd: PERIOD_END,
      event: {
        id,
        createdAt: nowSeconds,
        observedAt: Date.now(),
        kind: billing.status === "canceled" ? "subscription_deleted" : "subscription_update",
      },
      ...billing,
    },
    { owner: "cb", stripeCustomerId: team.customerId },
  );

/** Ask builder for the billing page directly, as a signed request would. */
const billingPage = async (fake: Fake, team: Team, userId: string) => {
  const common = { userId, customerId: team.customerId, subscriptionId: team.stripeId };
  const input = {
    signed: { action: "portal" as const, ...common },
    guest: { action: "guest-portal" as const, ...common, signupIntentId: team.intentId },
    moved: { action: "adopted-portal" as const, ...common },
  }[team.origin];
  return runPayment(fake.stripe, input, randomUUID(), PORTAL_ENV, destination);
};

// --- Running the script ----------------------------------------------------

/** Runs before each statement. "skip": the statement quietly does nothing. */
type Hook = (sql: string) => Promise<unknown> | "skip" | undefined;
const connectTo =
  (fake: Fake, hook: Hook = () => undefined, target = "f".repeat(64)) =>
  async (): Promise<ChangeDeps> => {
    const connection = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
    const query = connection.query.bind(connection);
    const execute = connection.execute.bind(connection);
    Object.assign(connection, {
      execute: async (sql: string, values: string[]) => {
        await hook(sql);
        return execute(sql, values);
      },
      query: async (sql: string, values?: unknown[]) => {
        return (await hook(sql)) === "skip" ? [[]] : query(sql, values);
      },
    });
    return { db: connection, stripe: fake.stripe, target, live: true, hash };
  };
const outcome = z.looseObject({
  mode: z.string(),
  refusals: z.array(z.string()).optional(),
  planSha256: z.string().nullish(),
  state: z.string().optional(),
  stripeChanged: z.array(z.string()).optional(),
  foundSince: z.array(z.string()).optional(),
});

async function change(
  fake: Fake,
  team: Team,
  options: { undo?: string; to?: string; from?: string } = {},
) {
  const folder = await mkdtemp(join(root, "run-"));
  const request = join(folder, "request.json");
  const plan = join(folder, "plan.json");
  const receipt = join(folder, "receipt.json");
  await writeFile(
    request,
    JSON.stringify({
      version: 1,
      subscriptionId: team.subscriptionId,
      fromUserId: options.from ?? team.old.userId,
      toUserId: options.to ?? team.next.userId,
      supportReference: "case-1",
      reviewer: "Synthetic Reviewer",
    }),
    { mode: 0o600 },
  );
  const base = [
    ...(options.undo ? ["--undo", options.undo] : ["--request", request]),
    "--plan",
    plan,
    "--database",
    schema,
    "--branch",
    "local",
  ];
  const run = async (argv: string[], connect = connectTo(fake)) => {
    const result = outcome.parse(await runTeamAdministratorChange(argv, connect));
    namesNobody(JSON.stringify(result));
    printed.forEach(namesNobody);
    return result;
  };
  const dry = await run(base);
  const argv = [
    ...base,
    "--apply",
    "--expect-plan",
    dry.planSha256 ?? "0".repeat(64),
    ...(options.undo ? [] : ["--receipt", receipt]),
  ];
  return {
    dry,
    base,
    argv,
    plan,
    receipt,
    apply: (connect = connectTo(fake)) => run(argv, connect),
  };
}
/** What somebody compares with the request before they approve a plan. */
async function reviewed(path: string) {
  const plan = z
    .looseObject({
      subscriptionId: z.string(),
      organizationId: z.string(),
      from: z.unknown(),
      to: z.unknown(),
      seats: z.unknown(),
      customer: z.looseObject({ email: z.unknown(), emailIsTheirs: z.boolean() }),
    })
    .parse(JSON.parse(await readFile(path, "utf8")));
  const { subscriptionId, organizationId, from, to, seats, customer } = plan;
  const { email, emailIsTheirs } = customer;
  return { subscriptionId, organizationId, from, to, seats, email, emailIsTheirs };
}
const refuses = (work: Promise<unknown>, ...codes: AdministratorRefusal[]) =>
  assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof AdministratorChangeRefused, String(error));
    assert.deepEqual(error.codes, codes);
    namesNobody(`${error.message} ${JSON.stringify(error)}`);
    assert.equal(error.cause, undefined);
    return true;
  });
/** The database part done, and Stripe not answering. */
async function halfway(fake: Fake, team: Team) {
  const run = await change(fake, team);
  fake.state.customer = "before";
  await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.customer = null;
  assert.deepEqual(await administrators(team), everywhere(team, team.next));
  assert.deepEqual(inStripe(fake, team), stripeNames(team, team.old));
  return run;
}
const seats = (state: Awaited<ReturnType<typeof storedState>>) =>
  z
    .array(z.object({ userId: z.string() }))
    .parse(Reflect.get(state, "assignments"))
    .map((seat) => seat.userId);

// --- The change ------------------------------------------------------------

for (const origin of ["signed", "guest", "moved"] as const)
  void test(`${origin}: the new administrator gets the team and its billing, the old one keeps a seat`, async () => {
    const fake = fakeStripe();
    const team = await teamOf(fake, origin);
    const { old, next, mate } = team;
    const run = await change(fake, team);
    assert.deepEqual(run.dry.refusals, []);
    assert.equal(run.dry["oldKeepsSeat"], true);
    assert.equal(run.dry["movesOwnerFlag"], origin === "moved");
    assert.equal(run.dry["stripeAddressMoves"], true);
    // Someone who had no id in Stripe doesn't get one.
    assert.equal(run.dry["stripeIdMoves"], origin === "signed");
    assert.deepEqual(await administrators(team), everywhere(team, old), "a dry run writes nothing");
    assert.equal(await inviteKey(team), null);
    assert.deepEqual(fake.state.writes, []);
    // The private plan shows both sides, for the person who approves it.
    const { customer, subscription } = z
      .looseObject({ customer: z.looseObject({}), subscription: z.looseObject({}) })
      .parse(JSON.parse(await readFile(run.plan, "utf8")));
    const id = origin === "signed" ? [old.userId, next.userId] : [null, null];
    assert.deepEqual(customer, {
      id: team.customerId,
      email: { before: old.email, after: next.email },
      emailIsTheirs: true,
      userId: { before: id[0], after: id[1] },
    });
    assert.deepEqual(subscription, {
      id: team.stripeId,
      userId: { before: id[0], after: id[1] },
    });

    const applied = await run.apply();
    assert.equal(applied.state, "done");
    assert.deepEqual(
      applied.stripeChanged,
      origin === "signed" ? ["customer", "plan"] : ["customer"],
    );
    assert.deepEqual(await administrators(team), everywhere(team, next));
    assert.deepEqual(inStripe(fake, team), stripeNames(team, next));
    assert.deepEqual(seats(await storedState(team)), [old.userId, next.userId, mate.userId]);

    // The team page, the billing page and the notices.
    assert.equal((await getOwnedTeamSubscription(next.userId))?.id, team.subscriptionId);
    assert.equal(await getOwnedTeamSubscription(old.userId), null);
    assert.equal((await getBillingSubscriptionForUser(next.userId))?.id, team.subscriptionId);
    assert.equal(await getBillingSubscriptionForUser(old.userId), null);
    const recipient = await renewalRecipient(db, team.stripeId, team.customerId);
    assert.equal(recipient?.userId, next.userId);
    assert.equal(recipient.email, next.email);
    const { url } = z.object({ url: z.string() }).parse(await billingPage(fake, team, next.userId));
    assert.ok(url.startsWith("https://billing.stripe.com/"));

    // A new dry run says there is nothing left to hand over.
    const again = await change(fake, team);
    assert.deepEqual([again.dry.refusals, again.dry["alreadyMoved"]], [[], true]);
    assert.equal(run.dry["alreadyMoved"], false);

    // Running it again changes nothing.
    const writes = fake.state.writes.length;
    const made = await inviteKey(team);
    assert.deepEqual((await run.apply()).stripeChanged, []);
    assert.equal(fake.state.writes.length, writes);
    assert.equal(await inviteKey(team), made);

    // The old administrator's invite link is no longer the team's, and a second run left it.
    const key = await inviteKey(team);
    assert.ok(key);
    assert.equal((await getOwnedTeamSubscription(next.userId))?.inviteKey, key);

    // The new administrator can take the old one's seat.
    const gone = await store.removeSeat({
      subscriptionId: team.subscriptionId,
      ownerId: next.userId,
      userId: old.userId,
    });
    assert.equal(gone.status, "removed");
    assert.deepEqual(seats(await storedState(team)), [next.userId, mate.userId]);
  });

void test("the old administrator gets no billing page, also between the two steps", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const { old, next } = team;
  // An address that isn't configured is as far as the right person gets here.
  const asked = (userId: string) =>
    membershipPortal(fake.stripe, team.customerId, team.stripeId, userId);
  await assert.rejects(asked(old.userId), /Membership portal is not configured/);
  await billingPage(fake, team, old.userId);

  const run = await halfway(fake, team);
  // The profile, its button and an old tab all start here, with the session's user.
  assert.equal(await getBillingSubscriptionForUser(old.userId), null);
  await run.apply();
  assert.equal(await getBillingSubscriptionForUser(old.userId), null);
  assert.equal(await asked(old.userId), null);
  await assert.rejects(asked(next.userId), /Membership portal is not configured/);
  // Even a signed request in their name.
  await assert.rejects(billingPage(fake, team, old.userId), /unavailable/);
  // Nor can they manage the team.
  const removed = await store.removeSeat({
    subscriptionId: team.subscriptionId,
    ownerId: old.userId,
    userId: next.userId,
  });
  assert.equal(removed.status, "not-found");
});

void test("the old administrator can buy a plan of their own once their seat is gone", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  // The writer gives each seat its grant.
  await billingEvent(team, "evt_seats");
  assert.equal(await billingOverlap(fake.stripe, team.old.email), "overlap");
  await (await change(fake, team)).apply();
  assert.equal(await billingOverlap(fake.stripe, team.old.email), "none");
  // With the seat they are covered, like any member.
  assert.equal((await getCurrentSubscriptionForUser(team.old.userId))?.id, team.subscriptionId);
  await store.removeSeat({
    subscriptionId: team.subscriptionId,
    ownerId: team.next.userId,
    userId: team.old.userId,
  });
  assert.equal(await getCurrentSubscriptionForUser(team.old.userId), null);
});

// --- Stripe's events around the change --------------------------------------

for (const origin of ["signed", "guest", "moved"] as const)
  void test(`${origin}: an event between the two steps is applied and keeps the new administrator`, async () => {
    const fake = fakeStripe();
    const team = await teamOf(fake, origin);
    const run = await halfway(fake, team);
    const renewed = PERIOD_END + 30 * DAY;
    // A renewal: the paid period moves on, for everyone on the team.
    assert.equal(
      (await billingEvent(team, "evt_renewed", { currentPeriodEnd: renewed })).status,
      "applied",
    );
    assert.equal(Reflect.get(await storedState(team), "currentPeriodEnd"), renewed);
    // A payment that failed.
    await billingEvent(team, "evt_failed", { status: "past_due", currentPeriodEnd: renewed });
    assert.equal((await storedState(team)).rowStatus, "past_due");
    assert.deepEqual(await administrators(team), everywhere(team, team.next));
    const grants = await readRows(
      "SELECT userId FROM egghead_Entitlement WHERE sourceId = ? AND deletedAt IS NULL AND expiresAt = FROM_UNIXTIME(?)",
      [team.subscriptionId, renewed],
    );
    assert.equal(grants.length, 3);

    const plan = fake.plans.get(team.stripeId);
    assert.ok(plan);
    plan.status = "past_due";
    assert.equal((await run.apply()).state, "done");
    assert.deepEqual(inStripe(fake, team), stripeNames(team, team.next));

    // Our own two writes make Stripe send events about the same plan. And it can
    // send an old event again, from before the change.
    const before = await storedState(team);
    await billingEvent(team, "evt_ours", { status: "past_due", currentPeriodEnd: renewed });
    assert.deepEqual(
      { ...(await storedState(team)), revision: null },
      { ...before, revision: null },
    );
    assert.equal(
      (await billingEvent(team, "evt_ours", { status: "past_due", currentPeriodEnd: renewed }))
        .status,
      "unchanged",
    );
    assert.deepEqual(await administrators(team), everywhere(team, team.next));
    assert.equal(
      (await renewalRecipient(db, team.stripeId, team.customerId))?.userId,
      team.next.userId,
    );
  });

void test("a plan canceled between the two steps still finishes, and frees the old address", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const run = await halfway(fake, team);
  const plan = fake.plans.get(team.stripeId);
  assert.ok(plan);
  Object.assign(plan, { status: "canceled", ended_at: nowSeconds });
  assert.equal((await billingEvent(team, "evt_ended", { status: "canceled" })).status, "applied");
  assert.equal((await run.apply()).state, "done");
  assert.deepEqual(await administrators(team), everywhere(team, team.next));
  assert.deepEqual(inStripe(fake, team), stripeNames(team, team.next));
  assert.equal((await storedState(team)).rowStatus, "canceled");
});

async function untilBlocked(deadline = Date.now() + 10_000): Promise<void> {
  // MySQL refreshes this table only when nobody has read it for 100 ms. Without the
  // pause, the first look can still show the wait of the test before.
  await delay(200);
  const waiting = await readRows(
    `SELECT 1 FROM information_schema.innodb_trx t JOIN information_schema.processlist p
       ON p.ID = t.trx_mysql_thread_id WHERE t.trx_state = 'LOCK WAIT' AND p.DB = ?`,
    [schema],
  );
  if (waiting.length) return;
  if (Date.now() > deadline) throw new Error("Nobody waited for the lock");
  return untilBlocked(deadline);
}

void test("an event that waits for the change writes its billing and keeps the new administrator", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const run = await change(fake, team);
  const waiting: ReturnType<typeof billingEvent>[] = [];
  await run.apply(
    connectTo(fake, async (sql) => {
      if (!sql.startsWith("UPDATE egghead_MerchantCustomer")) return;
      // The writer read the row before the change, and now waits for it.
      waiting.push(billingEvent(team, "evt_crossing", { currentPeriodEnd: PERIOD_END + DAY }));
      await untilBlocked();
    }),
  );
  assert.equal((await waiting[0])?.status, "applied");
  assert.equal(Reflect.get(await storedState(team), "currentPeriodEnd"), PERIOD_END + DAY);
  assert.deepEqual(await administrators(team), everywhere(team, team.next));
});

/** Start the change while someone else has the plan row, then let them write. */
async function behind(fake: Fake, team: Team, sql: string, values: unknown[]) {
  const run = await change(fake, team);
  const held = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
  let applying;
  try {
    await held.beginTransaction();
    await held.query("SELECT id FROM egghead_Subscription WHERE id = ? FOR UPDATE", [
      team.subscriptionId,
    ]);
    applying = Promise.allSettled([run.apply()]);
    await untilBlocked();
    // It waits for the plan and holds nothing else yet. With the customer already
    // locked, someone who has the plan and needs the customer would deadlock with it.
    await held.query(
      "SELECT id FROM egghead_MerchantCustomer WHERE identifier = ? FOR UPDATE NOWAIT",
      [team.customerId],
    );
    await held.query(sql, [...values, team.subscriptionId]);
    await held.commit();
  } finally {
    // An open connection would keep the change waiting, and the test run with it.
    await held.end();
  }
  const [result] = await applying;
  return result;
}

void test("the change waits for whoever got there first, and judges what they wrote", async () => {
  const fake = fakeStripe();
  // An event: its billing stays.
  const renewed = await teamOf(fake, "signed");
  const applied = await behind(
    fake,
    renewed,
    "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.membershipState.currentPeriodEnd', ?) WHERE id = ?",
    [PERIOD_END + DAY],
  );
  assert.equal(applied.status, "fulfilled");
  assert.equal(Reflect.get(await storedState(renewed), "currentPeriodEnd"), PERIOD_END + DAY);
  assert.deepEqual(await administrators(renewed), everywhere(renewed, renewed.next));
  // The new administrator's seat was taken away.
  const seatless = await teamOf(fake, "signed");
  const refused = await behind(
    fake,
    seatless,
    "UPDATE egghead_Subscription SET fields = JSON_REMOVE(fields, '$.membershipState.assignments[1]') WHERE id = ?",
    [],
  );
  await refuses(
    refused.status === "rejected" ? Promise.reject(refused.reason) : Promise.resolve(),
    "NEW_ADMINISTRATOR_NOT_ON_TEAM",
  );
  assert.deepEqual(await administrators(seatless), everywhere(seatless, seatless.old));
  assert.deepEqual(inStripe(fake, seatless), stripeNames(seatless, seatless.old));
});

void test("a write that did nothing is seen before the commit", async () => {
  const fake = fakeStripe();
  await mapInOrder(
    [
      "UPDATE egghead_Subscription",
      "UPDATE egghead_MerchantCustomer",
      "UPDATE egghead_OrganizationMembership",
    ],
    async (statement) => {
      const team = await teamOf(fake, "moved");
      const run = await change(fake, team);
      await refuses(
        run.apply(connectTo(fake, (sql) => (sql.startsWith(statement) ? "skip" : undefined))),
        "TEAM_RECORDS_DISAGREE",
      );
      assert.deepEqual(await administrators(team), everywhere(team, team.old));
      assert.deepEqual(inStripe(fake, team), stripeNames(team, team.old));
    },
  );
});

// --- A customer of their own -------------------------------------------------

/** A Stripe customer in this person's own name, with one plan on it. */
async function ownCustomer(fake: Fake, who: Person, status: string, mapped = true) {
  const n = ++sequence;
  const id = `cus_own${n}`;
  fake.customers.set(id, {
    id,
    email: who.email,
    metadata: membershipCustomerMetadata(who.userId),
    livemode: true,
  });
  fake.plans.set(`sub_own${n}`, {
    id: `sub_own${n}`,
    customer: id,
    status,
    ended_at: status === "canceled" ? nowSeconds : null,
    metadata: { site: "egghead.io" },
    livemode: true,
    cancel_at_period_end: false,
  });
  if (!mapped) return id;
  await db.query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'account', ?, 1)",
    [`row-${id}`, who.userId, id],
  );
  await db.query(
    "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId) VALUES (?, 'account', ?, ?, 'product')",
    [`row-sub_own${n}`, `sub_own${n}`, `row-${id}`],
  );
  // Newer than the team, so nothing passes by picking the latest row.
  await db.query(
    "INSERT INTO egghead_Subscription (id, productId, merchantSubscriptionId, status, fields, createdAt) VALUES (?, 'egghead-pro', ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)",
    [`own-${n}`, `row-sub_own${n}`, status, JSON.stringify({ ownerId: who.userId, seats: 1 })],
  );
  return id;
}

void test("an ended plan of their own is no obstacle, and the team's billing still opens", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const { next } = team;
  const own = await ownCustomer(fake, next, "canceled");
  await (await change(fake, team)).apply();
  // Two Stripe customers at one address now, both theirs.
  assert.equal(fake.customers.get(own)?.email, next.email);
  assert.equal(fake.customers.get(team.customerId)?.email, next.email);
  // The billing page takes the running plan, not the newest row.
  assert.equal((await getBillingSubscriptionForUser(next.userId))?.id, team.subscriptionId);
  await billingPage(fake, team, next.userId);
  // Receipts and notices go by plan and customer, never by address.
  assert.equal((await renewalRecipient(db, team.stripeId, team.customerId))?.userId, next.userId);
  // Checkout already refuses anyone with a running plan.
  assert.equal((await getCurrentSubscriptionForUser(next.userId))?.id, team.subscriptionId);
  assert.equal(await billingOverlap(fake.stripe, next.email), "overlap");
});

void test("a running plan of their own refuses, wherever it is known", async () => {
  const fake = fakeStripe();
  const here = await teamOf(fake, "signed");
  await ownCustomer(fake, here.next, "past_due");
  assert.deepEqual((await change(fake, here)).dry.refusals, ["NEW_ADMINISTRATOR_HAS_A_PLAN"]);
  // Only we know it: in Stripe that customer has another address.
  const oursOnly = await teamOf(fake, "signed");
  const elsewhere = fake.customers.get(await ownCustomer(fake, oursOnly.next, "active"));
  assert.ok(elsewhere);
  elsewhere.email = "accounts@example.invalid";
  assert.deepEqual((await change(fake, oursOnly)).dry.refusals, ["NEW_ADMINISTRATOR_HAS_A_PLAN"]);
  // Only Stripe knows it.
  const stripeOnly = await teamOf(fake, "signed");
  await ownCustomer(fake, stripeOnly.next, "active", false);
  assert.deepEqual((await change(fake, stripeOnly)).dry.refusals, ["NEW_ADMINISTRATOR_HAS_A_PLAN"]);
  // The old site bills them for one of their own.
  const imported = await teamOf(fake, "signed");
  const grant = (id: string, userId: string | null, organizationId: string | null) =>
    db.query(
      "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, sourceType, sourceId) VALUES (?, 'egghead_all_access_subscription', ?, ?, 'rails_account_subscription', ?)",
      [id, userId, organizationId, id],
    );
  await grant("own-import", imported.next.userId, null);
  assert.deepEqual((await change(fake, imported)).dry.refusals, ["NEW_ADMINISTRATOR_HAS_A_PLAN"]);
  // Or for a team they run there.
  const runsAnother = await teamOf(fake, "signed");
  await grant("team-import", null, "old-team");
  await db.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId, fields) VALUES ('old-owner', 'old-team', 'x', ?, ?)",
    [runsAnother.next.userId, JSON.stringify({ hasAccountOwnerRole: true })],
  );
  assert.deepEqual((await change(fake, runsAnother)).dry.refusals, [
    "NEW_ADMINISTRATOR_HAS_A_PLAN",
  ]);
});

/** An imported grant for a whole team, as the old site's import leaves it. */
const teamGrant = (id: string, organizationId: string) =>
  db.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, organizationId, sourceType, sourceId) VALUES (?, 'egghead_all_access_subscription', ?, 'rails_account_subscription', ?)",
    [id, organizationId, id],
  );

void test("the team's own imported grant is no other plan, for a change or an undo", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "moved");
  await teamGrant(`own-${team.organizationId}`, team.organizationId);
  const run = await change(fake, team);
  assert.deepEqual(run.dry.refusals, []);
  const applied = await run.apply();
  assert.deepEqual([applied.state, applied.foundSince], ["done", []]);
  assert.deepEqual(inStripe(fake, team), stripeNames(team, team.next));
  const undo = await change(fake, team, { undo: run.receipt });
  assert.deepEqual(undo.dry.refusals, []);
  const undone = await undo.apply();
  assert.deepEqual([undone.state, undone.foundSince], ["undone", []]);
  assert.deepEqual(inStripe(fake, team), stripeNames(team, team.old));
  // Another team they run there still is one.
  await teamGrant("another-import", "another-team");
  await db.query(
    "INSERT INTO egghead_OrganizationMembership (id, organizationId, invitedById, userId, fields) VALUES ('another-owner', 'another-team', 'x', ?, ?)",
    [team.next.userId, JSON.stringify({ hasAccountOwnerRole: true })],
  );
  assert.deepEqual((await change(fake, team)).dry.refusals, ["NEW_ADMINISTRATOR_HAS_A_PLAN"]);
});

// --- Refusals ----------------------------------------------------------------

void test("the people have to fit the team", async () => {
  const fake = fakeStripe();
  const dry = async (team: Team, options = {}) => (await change(fake, team, options)).dry.refusals;
  const team = await teamOf(fake, "signed");
  const outsider = await person();
  assert.deepEqual(await dry(team, { to: outsider.userId }), ["NEW_ADMINISTRATOR_NOT_ON_TEAM"]);
  // Neither person is the one Stripe names, either.
  assert.deepEqual(await dry(team, { from: team.mate.userId }), [
    "NOT_THE_ADMINISTRATOR",
    "STRIPE_CUSTOMER_UNCLEAR",
  ]);
  assert.deepEqual(await dry(team, { to: "nobody" }), [
    "NEW_ADMINISTRATOR_NOT_ON_TEAM",
    "NEW_ADMINISTRATOR_UNAVAILABLE",
  ]);
  // The team is about to lose their seat, unless they joined after that was saved.
  const reduction = (assignedAt: number) => ({
    reduction: { seats: 2, retainedUserIds: ["someone"], savedAt: 2000, periodEnd: PERIOD_END },
    assignments: ["old", "next"].map((userId) => ({ userId, assignedAt })),
  });
  const seated = async (assignedAt: number) => {
    const reduced = await teamOf(fake, "signed");
    const smaller = reduction(assignedAt);
    await db.query(
      "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.membershipState.reduction', CAST(? AS JSON), '$.membershipState.assignments', CAST(? AS JSON)) WHERE id = ?",
      [
        JSON.stringify(smaller.reduction),
        JSON.stringify([
          { userId: reduced.old.userId, assignedAt: 1 },
          { userId: reduced.next.userId, assignedAt },
        ]),
        reduced.subscriptionId,
      ],
    );
    return dry(reduced);
  };
  assert.deepEqual(await seated(2000), ["NEW_ADMINISTRATOR_LEAVING"]);
  assert.deepEqual(await seated(2001), []);
  // Banned, or an erasure has begun.
  const unavailable = async (
    spoil: (who: Person) => Promise<unknown>,
  ): Promise<string[] | undefined> => {
    const spoiled = await teamOf(fake, "signed");
    await spoil(spoiled.next);
    return dry(spoiled);
  };
  const refusal = ["NEW_ADMINISTRATOR_UNAVAILABLE"];
  assert.deepEqual(
    await unavailable((who) =>
      db.query("UPDATE egghead_User SET role = 'banned' WHERE id = ?", [who.userId]),
    ),
    refusal,
  );
  assert.deepEqual(
    await unavailable((who) =>
      db.query("UPDATE egghead_User SET fields = ? WHERE id = ?", [
        JSON.stringify({ isBanned: true }),
        who.userId,
      ]),
    ),
    refusal,
  );
  assert.deepEqual(
    await unavailable(async (who) =>
      db.query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
        await hash(who.email),
      ]),
    ),
    refusal,
  );
});

void test("the team has to be a running one that is billed here", async () => {
  const fake = fakeStripe();
  const dry = async (team: Team) => (await change(fake, team)).dry.refusals;
  const missing = await teamOf(fake, "signed");
  assert.deepEqual(await dry({ ...missing, subscriptionId: "no-such-plan" }), ["TEAM_NOT_FOUND"]);
  assert.deepEqual(await dry(await teamOf(fake, "signed", { status: "unpaid" })), [
    "NOT_A_RUNNING_TEAM",
  ]);
  assert.deepEqual(
    await dry(await teamOf(fake, "signed", { state: { currentPeriodEnd: nowSeconds - 60 } })),
    ["NOT_A_RUNNING_TEAM"],
  );
  assert.deepEqual(
    await dry(
      await teamOf(fake, "signed", {
        fields: { membershipKind: "individual" },
        state: { kind: "individual" },
      }),
    ),
    ["NOT_A_RUNNING_TEAM"],
  );
  // Rails bills it: handed back, or only ever imported.
  const handed = await teamOf(fake, "moved");
  await db.query(
    "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.handover.state', 'released', '$.handover.releasedAt', 2000) WHERE id = ?",
    [handed.subscriptionId],
  );
  assert.deepEqual(await dry(handed), ["RAILS_OWNS_BILLING"]);
  const importedOnly = await teamOf(fake, "moved");
  await db.query("UPDATE egghead_Subscription SET fields = ? WHERE id = ?", [
    JSON.stringify({ source: "rails_account_subscription" }),
    importedOnly.subscriptionId,
  ]);
  assert.deepEqual(await dry(importedOnly), ["RAILS_OWNS_BILLING"]);
  // Stripe says Rails: until a planned switch, after one, or unreadably.
  await mapInOrder(
    [
      [`rails@0;cb@${nowSeconds + DAY}`, "cb"],
      [`rails@0;cb@1700000000;rails@${nowSeconds + DAY}`, "rails"],
      ["rails@0;cb@1700000000", "rails"],
      ["sometime", "cb"],
    ] as const,
    async ([timeline, owner]) => {
      const marked = await teamOf(fake, "moved");
      const customer = fake.customers.get(marked.customerId);
      assert.ok(customer);
      customer.metadata["egghead_owner_timeline"] = timeline;
      customer.metadata["egghead_owner"] = owner;
      assert.deepEqual(await dry(marked), ["RAILS_OWNS_BILLING"], timeline);
    },
  );
});

void test("records that disagree about the administrator stop it", async () => {
  const fake = fakeStripe();
  const spoil = async (origin: Origin, sql: string, values: (team: Team) => string[]) => {
    const team = await teamOf(fake, origin);
    await db.query(sql, values(team));
    return (await change(fake, team)).dry.refusals;
  };
  const disagree = ["TEAM_RECORDS_DISAGREE"];
  const plan = "UPDATE egghead_Subscription SET fields = JSON_SET(fields, ";
  assert.deepEqual(
    await spoil("signed", `${plan}'$.ownerId', ?) WHERE id = ?`, (team) => [
      team.next.userId,
      team.subscriptionId,
    ]),
    disagree,
  );
  assert.deepEqual(
    await spoil("signed", `${plan}'$.membershipState.ownerId', ?) WHERE id = ?`, (team) => [
      team.next.userId,
      team.subscriptionId,
    ]),
    disagree,
  );
  assert.deepEqual(
    await spoil(
      "signed",
      "UPDATE egghead_MerchantCustomer SET userId = ? WHERE identifier = ?",
      (team) => [team.next.userId, team.customerId],
    ),
    disagree,
  );
  // Two members with the owner flag.
  assert.deepEqual(
    await spoil(
      "moved",
      "UPDATE egghead_OrganizationMembership SET fields = JSON_OBJECT('hasAccountOwnerRole', TRUE) WHERE id = CONCAT(?, '-', ?)",
      (team) => [team.organizationId, team.mate.userId],
    ),
    disagree,
  );
  // Two plan rows for one Stripe plan.
  assert.deepEqual(
    await spoil(
      "signed",
      "INSERT INTO egghead_Subscription (id, productId, merchantSubscriptionId, status, fields) VALUES (?, 'egghead-pro', ?, 'canceled', '{}')",
      (team) => [`second-${team.subscriptionId}`, `row-${team.stripeId}`],
    ),
    disagree,
  );
  // A state nobody can read.
  assert.deepEqual(
    await spoil("signed", `${plan}'$.membershipState.seats', ?) WHERE id = ?`, (team) => [
      "many",
      team.subscriptionId,
    ]),
    disagree,
  );
});

void test("Stripe has to be clear about the customer and the plan", async () => {
  const fake = fakeStripe();
  const spoil = async (
    origin: Origin,
    act: (customer: FakeCustomer, plan: FakePlan, team: Team) => void,
  ) => {
    const team = await teamOf(fake, origin);
    const customer = fake.customers.get(team.customerId);
    const plan = fake.plans.get(team.stripeId);
    assert.ok(customer && plan);
    act(customer, plan, team);
    return (await change(fake, team)).dry.refusals;
  };
  const unclear = ["STRIPE_CUSTOMER_UNCLEAR"];
  assert.deepEqual(await spoil("signed", (row) => (row.metadata["userId"] = "other")), unclear);
  assert.deepEqual(await spoil("signed", (_, row) => (row.metadata["userId"] = "other")), unclear);
  // Only one of the two names a person.
  assert.deepEqual(
    await spoil("guest", (_, row, t) => (row.metadata["userId"] = t.old.userId)),
    unclear,
  );
  assert.deepEqual(await spoil("signed", (row) => (row.livemode = false)), unclear);
  assert.deepEqual(await spoil("signed", (row) => (row.email = null)), unclear);
  assert.deepEqual(await spoil("signed", (row) => void fake.customers.delete(row.id)), unclear);
  assert.deepEqual(await spoil("signed", (_, row) => void fake.plans.delete(row.id)), unclear);
  assert.deepEqual(await spoil("signed", (_, row) => (row.status = "canceled")), [
    "NOT_A_RUNNING_TEAM",
  ]);
  // Another plan on the customer, even an ended one: its invoices would show.
  const another = (status: string) => (customer: FakeCustomer, plan: FakePlan) =>
    void fake.plans.set(`${plan.id}b`, {
      ...plan,
      id: `${plan.id}b`,
      customer: customer.id,
      status,
    });
  const other = ["OTHER_PLAN_ON_CUSTOMER"];
  assert.deepEqual(await spoil("signed", another("canceled")), other);
  assert.deepEqual(await spoil("moved", another("canceled")), other);
  // A first payment that never went through has no paid invoice. It only matters
  // where billing checks the id on every plan.
  assert.deepEqual(await spoil("signed", another("incomplete_expired")), other);
  assert.deepEqual(await spoil("guest", another("incomplete_expired")), []);
  // So would the invoice for something else the team bought.
  const invoice = (subscription: string | null) => (customer: FakeCustomer) =>
    void fake.invoices.push({ id: `in_more_${++sequence}`, customer: customer.id, subscription });
  assert.deepEqual(await spoil("signed", invoice(null)), ["OTHER_PURCHASE_ON_CUSTOMER"]);
  assert.deepEqual(await spoil("moved", invoice("sub_elsewhere")), ["OTHER_PURCHASE_ON_CUSTOMER"]);
  // One for an attempt that never went through is that attempt's.
  assert.deepEqual(
    await spoil("guest", (customer, plan) => {
      another("incomplete_expired")(customer, plan);
      invoice(`${plan.id}b`)(customer);
    }),
    [],
  );
  // More than anybody reads.
  assert.deepEqual(
    await spoil("signed", (customer, plan) =>
      Array.from({ length: 1000 }, () => invoice(plan.id)(customer)),
    ),
    ["STRIPE_READ_INCOMPLETE"],
  );
});

void test("a billing address of the team's own stays", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const customer = fake.customers.get(team.customerId);
  assert.ok(customer);
  customer.email = "accounts@example.invalid";
  const run = await change(fake, team);
  assert.equal(run.dry["stripeAddressMoves"], false);
  // Stripe's address is no help here, so the plan names both people itself. The
  // helper checks that nothing printed has an address or an id.
  assert.deepEqual(await reviewed(run.plan), {
    subscriptionId: team.subscriptionId,
    organizationId: team.organizationId,
    from: team.old,
    to: team.next,
    seats: { paid: 5, taken: 3 },
    email: { before: "accounts@example.invalid", after: "accounts@example.invalid" },
    emailIsTheirs: false,
  });
  // Another member's id in the request is refused by nothing. It shows here.
  const mistaken = await change(fake, team, { to: team.mate.userId });
  assert.deepEqual(mistaken.dry.refusals, []);
  assert.deepEqual((await reviewed(mistaken.plan)).to, team.mate);
  await run.apply();
  assert.deepEqual(inStripe(fake, team), {
    ...stripeNames(team, team.next),
    email: "accounts@example.invalid",
  });
  // Written with capitals, it is still the old administrator's.
  const capitals = await teamOf(fake, "guest");
  const second = fake.customers.get(capitals.customerId);
  assert.ok(second);
  second.email = capitals.old.email.toUpperCase();
  await (await change(fake, capitals)).apply();
  assert.equal(second.email, capitals.next.email);
});

const somebodyJoins = async (team: Team) =>
  db.query(
    "UPDATE egghead_Subscription SET fields = JSON_ARRAY_APPEND(fields, '$.membershipState.assignments', CAST(? AS JSON)) WHERE id = ?",
    [JSON.stringify({ userId: (await person()).userId, assignedAt: 2000 }), team.subscriptionId],
  );

void test("an address or a seat count that changed since the dry run stops the change", async () => {
  const fake = fakeStripe();
  const setEmail = (who: Person) =>
    db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [`new-${who.email}`, who.userId]);
  await mapInOrder(
    [
      (team: Team) => setEmail(team.old),
      (team: Team) => setEmail(team.next),
      somebodyJoins,
      (team: Team) =>
        db.query(
          "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.membershipState.seats', 6) WHERE id = ?",
          [team.subscriptionId],
        ),
    ],
    async (since) => {
      const team = await teamOf(fake, "signed");
      const customer = fake.customers.get(team.customerId);
      assert.ok(customer);
      customer.email = "accounts@example.invalid";
      const run = await change(fake, team);
      await since(team);
      await refuses(run.apply(), "PLAN_MISMATCH");
      assert.deepEqual(await administrators(team), everywhere(team, team.old));
      // A new dry run has the new facts, and an undo doesn't mind that they changed again.
      const again = await change(fake, team);
      assert.equal((await again.apply()).state, "done");
      await since(team);
      const undo = await change(fake, team, { undo: again.receipt });
      assert.deepEqual(undo.dry.refusals, []);
      assert.equal((await undo.apply()).state, "undone");
    },
  );
});

const older = (text: string) => text.replace('/v2"', '/v1"');
void test("a plan or a receipt of the first version is refused", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const run = await change(fake, team);
  const plan = await readFile(run.plan, "utf8");
  const first = older(plan);
  assert.notEqual(first, plan);
  await writeFile(run.plan, first);
  const argv = run.argv.map((entry) => (entry === run.dry.planSha256 ? bridgeHash(first) : entry));
  await refuses(runTeamAdministratorChange(argv, connectTo(fake)), "PLAN_MISMATCH");
  assert.deepEqual(await administrators(team), everywhere(team, team.old));

  await writeFile(run.plan, plan);
  await run.apply();
  const receipt = await readFile(run.receipt, "utf8");
  await writeFile(run.receipt, older(receipt));
  await refuses(change(fake, team, { undo: run.receipt }), "INPUT_INVALID");
  await writeFile(run.receipt, receipt);
  assert.deepEqual((await change(fake, team, { undo: run.receipt })).dry.refusals, []);
});

// --- Stops and reruns ----------------------------------------------------------

void test("a stop anywhere is finished by running it again", async () => {
  const fake = fakeStripe();
  const check = async (team: Team, run: Awaited<ReturnType<typeof change>>) => {
    fake.state.customer = null;
    fake.state.plan = null;
    assert.equal((await run.apply()).state, "done");
    assert.deepEqual(await administrators(team), everywhere(team, team.next));
    assert.deepEqual(inStripe(fake, team), stripeNames(team, team.next));
  };
  await mapInOrder(
    [
      { customer: "before" },
      { customer: "lost" },
      { customer: "ignored" },
      { plan: "before" },
      { plan: "lost" },
      { plan: "ignored" },
    ] as const,
    async (failure) => {
      const team = await teamOf(fake, "signed");
      const run = await change(fake, team);
      Object.assign(fake.state, failure);
      await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
      await check(team, run);
    },
  );
  // Before the commit: nothing has changed anywhere.
  await mapInOrder(
    [
      "UPDATE egghead_Subscription",
      "UPDATE egghead_MerchantCustomer",
      "UPDATE egghead_OrganizationMembership",
    ],
    async (statement) => {
      const team = await teamOf(fake, "moved");
      const run = await change(fake, team);
      const { length } = fake.state.writes;
      await assert.rejects(
        run.apply(
          connectTo(fake, (sql) =>
            sql.startsWith(statement) ? Promise.reject(outage()) : undefined,
          ),
        ),
        /synthetic/,
      );
      assert.deepEqual(await administrators(team), everywhere(team, team.old));
      assert.equal(fake.state.writes.length, length);
      await check(team, run);
    },
  );
  // A deadlock says so.
  const team = await teamOf(fake, "signed");
  const run = await change(fake, team);
  await refuses(
    run.apply(
      connectTo(fake, (sql) =>
        sql.startsWith("UPDATE egghead_MerchantCustomer")
          ? Promise.reject(Object.assign(outage(), { errno: 1213 }))
          : undefined,
      ),
    ),
    "TRY_AGAIN",
  );
  await check(team, run);
});

void test("a change that stopped still finishes when somebody joins in between", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const run = await halfway(fake, team);
  await somebodyJoins(team);
  assert.equal((await run.apply()).state, "done");
  assert.deepEqual(await administrators(team), everywhere(team, team.next));
  assert.deepEqual(inStripe(fake, team), stripeNames(team, team.next));
  assert.equal(seats(await storedState(team)).length, 4);
});

void test("an unfinished change writes nothing more once the team or the person has changed", async () => {
  const fake = fakeStripe();
  const erased = await teamOf(fake, "signed");
  const first = await halfway(fake, erased);
  await db.query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
    await hash(erased.next.email),
  ]);
  await refuses(first.apply(), "NEW_ADMINISTRATOR_UNAVAILABLE", "CHANGE_PENDING");
  assert.deepEqual(inStripe(fake, erased), stripeNames(erased, erased.old));
  // It can still go back.
  await (await change(fake, erased, { undo: first.receipt })).apply();
  assert.deepEqual(await administrators(erased), everywhere(erased, erased.old));
  // Someone set another address in Stripe meanwhile.
  const touched = await teamOf(fake, "signed");
  const second = await halfway(fake, touched);
  const customer = fake.customers.get(touched.customerId);
  assert.ok(customer);
  customer.email = "accounts@example.invalid";
  await refuses(second.apply(), "CHANGED_SINCE", "CHANGE_PENDING");
  assert.equal(customer.email, "accounts@example.invalid");
});

/** Finish or undo, with something new in Stripe since the team moved. */
async function interrupted(undo: boolean) {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  let run = await change(fake, team);
  if (undo) {
    await run.apply();
    run = await change(fake, team, { undo: run.receipt });
  }
  fake.state.customer = "before";
  await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.customer = null;
  const customer = fake.customers.get(team.customerId);
  assert.ok(customer);
  const [from, to] = undo ? [team.next, team.old] : [team.old, team.next];
  assert.deepEqual(await administrators(team), everywhere(team, to));
  assert.deepEqual(inStripe(fake, team), stripeNames(team, from));
  return { fake, team, run, customer, from, to };
}

for (const undo of [false, true])
  void test(`${undo ? "an undo" : "a change"} that stopped writes nothing once Stripe has something new`, async () => {
    const cases: [
      (at: Awaited<ReturnType<typeof interrupted>>) => Promise<() => unknown> | (() => unknown),
      AdministratorRefusal,
    ][] = [
      [
        ({ fake, team }) => {
          const plan = fake.plans.get(team.stripeId);
          assert.ok(plan);
          fake.plans.set("sub_second", { ...plan, id: "sub_second" });
          return () => fake.plans.delete("sub_second");
        },
        "OTHER_PLAN_ON_CUSTOMER",
      ],
      [
        ({ fake, team }) => {
          fake.invoices.push({ id: "in_extra", customer: team.customerId, subscription: null });
          return () => fake.invoices.pop();
        },
        "OTHER_PURCHASE_ON_CUSTOMER",
      ],
      [
        async ({ fake, to }) => {
          const own = await ownCustomer(fake, to, "active", false);
          return () => fake.customers.delete(own);
        },
        "NEW_ADMINISTRATOR_HAS_A_PLAN",
      ],
    ];
    await mapInOrder(cases, async ([spoil, code]) => {
      const at = await interrupted(undo);
      const { length } = at.fake.state.writes;
      const putBack = await spoil(at);
      await refuses(at.run.apply(), code, "CHANGE_PENDING");
      assert.equal(at.fake.state.writes.length, length);
      assert.deepEqual(inStripe(at.fake, at.team), stripeNames(at.team, at.from));
      // Once a person has sorted it out, the same command finishes.
      putBack();
      const finished = await at.run.apply();
      assert.deepEqual([finished.state, finished.foundSince], [undo ? "undone" : "done", []]);
      assert.deepEqual(inStripe(at.fake, at.team), stripeNames(at.team, at.to));
      // Finished is finished, whatever comes up in Stripe later. It does say so.
      await spoil(at);
      const later = await at.run.apply();
      assert.deepEqual([later.stripeChanged, later.foundSince], [[], [code]]);
    });
  });

void test("an address the person has left since the plan is written nowhere", async () => {
  await mapInOrder([false, true], async (undo) => {
    const { fake, team, run, from, to } = await interrupted(undo);
    const now = `new-${to.email}`;
    await db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [now, to.userId]);
    await refuses(run.apply(), "CHANGED_SINCE", "CHANGE_PENDING");
    assert.deepEqual(inStripe(fake, team), stripeNames(team, from));
    if (undo) return;
    // Only an undo gets out of it.
    await (await change(fake, team, { undo: run.receipt })).apply();
    assert.deepEqual(inStripe(fake, team), stripeNames(team, team.old));
  });
  // The same address in capitals is the same address.
  const { run, to } = await interrupted(false);
  await db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [
    to.email.toUpperCase(),
    to.userId,
  ]);
  assert.equal((await run.apply()).state, "done");
  // An address of the team's own isn't anybody's to leave.
  const fake = fakeStripe();
  const shared = await teamOf(fake, "signed");
  const customer = fake.customers.get(shared.customerId);
  assert.ok(customer);
  customer.email = "accounts@example.invalid";
  const kept = await change(fake, shared);
  fake.state.customer = "before";
  await refuses(kept.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
  fake.state.customer = null;
  await db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [
    `new-${shared.next.email}`,
    shared.next.userId,
  ]);
  assert.equal((await kept.apply()).state, "done");
  assert.equal(customer.email, "accounts@example.invalid");
});

void test("after the team has moved, every failure says the change is unfinished", async () => {
  const fake = fakeStripe();
  // The first read of the second try.
  await mapInOrder(["customer", "invoices"] as const, async (unread) => {
    const { team, run, fake: own } = await interrupted(false);
    own.state.unread = unread;
    await refuses(run.apply(), "STRIPE_FAILED", "CHANGE_PENDING");
    own.state.unread = null;
    assert.equal((await run.apply()).state, "done");
    assert.deepEqual(inStripe(own, team), stripeNames(team, team.next));
  });
  // The database, while it proves who gets the notices.
  const team = await teamOf(fake, "signed");
  const run = await change(fake, team);
  await refuses(
    run.apply(
      connectTo(fake, (sql) =>
        sql.includes("GrantSubscriptionMap") ? Promise.reject(outage()) : undefined,
      ),
    ),
    "STRIPE_FAILED",
    "CHANGE_PENDING",
  );
  assert.equal((await run.apply()).state, "done");
});

void test("a commit nobody confirmed is named, and the same command finds out", async () => {
  const fake = fakeStripe();
  await mapInOrder([true, false], async (committed) => {
    const team = await teamOf(fake, "signed");
    const run = await change(fake, team);
    await refuses(
      run.apply(async () => {
        const deps = await connectTo(fake)();
        const commit = deps.db.commit.bind(deps.db);
        Object.assign(deps.db, {
          commit: async () => {
            if (committed) await commit();
            deps.db.destroy();
            throw outage();
          },
          // Also when it stops before the commit: an open connection never lets the suite end.
          end: async () => {
            deps.db.destroy();
            throw outage();
          },
        });
        return deps;
      }),
      "COMMIT_UNKNOWN",
    );
    assert.deepEqual(
      await administrators(team),
      everywhere(team, committed ? team.next : team.old),
    );
    assert.deepEqual(inStripe(fake, team), stripeNames(team, team.old));
    const finished = await run.apply();
    assert.deepEqual([finished.state, finished["resumed"]], ["done", committed]);
    assert.deepEqual(inStripe(fake, team), stripeNames(team, team.next));
  });
});

void test("only the approved plan runs, for a day, on the database it was made for", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const run = await change(fake, team);
  assert.equal((await stat(run.plan)).mode & 0o077, 0);
  const swapped = (flag: string, value: string) =>
    run.argv.map((entry, n) => (run.argv[n - 1] === flag ? value : entry));
  await refuses(
    runTeamAdministratorChange(swapped("--expect-plan", "0".repeat(64)), connectTo(fake)),
    "PLAN_MISMATCH",
  );
  await refuses(run.apply(connectTo(fake, undefined, "e".repeat(64))), "PLAN_MISMATCH");
  const elsewhere = await change(fake, await teamOf(fake, "signed"));
  await refuses(
    runTeamAdministratorChange(swapped("--request", elsewhere.base[1] ?? ""), connectTo(fake)),
    "PLAN_MISMATCH",
  );
  await refuses(
    runTeamAdministratorChange([...run.base, "--undo", run.receipt], connectTo(fake)),
    "INPUT_INVALID",
  );
  await refuses(
    runTeamAdministratorChange(run.argv.slice(0, -2), connectTo(fake)),
    "INPUT_INVALID",
  );
  // The team changed after the dry run: the old administrator lost their seat.
  await db.query(
    "UPDATE egghead_Subscription SET fields = JSON_REMOVE(fields, '$.membershipState.assignments[0]') WHERE id = ?",
    [team.subscriptionId],
  );
  await refuses(run.apply(), "PLAN_MISMATCH");
  assert.deepEqual(await administrators(team), everywhere(team, team.old));

  // Stripe changed after the dry run: they bought a plan of their own.
  const bought = await teamOf(fake, "signed");
  const overtaken = await change(fake, bought);
  await ownCustomer(fake, bought.next, "active", false);
  await refuses(overtaken.apply(), "NEW_ADMINISTRATOR_HAS_A_PLAN");
  assert.deepEqual(await administrators(bought), everywhere(bought, bought.old));

  // Finishing one that stopped needs the same approval, too.
  const paused = await teamOf(fake, "signed");
  const resumed = await halfway(fake, paused);
  await refuses(resumed.apply(connectTo(fake, undefined, "e".repeat(64))), "PLAN_MISMATCH");
  const approved = await readFile(resumed.base[1] ?? "", "utf8");
  await writeFile(resumed.base[1] ?? "", approved.replace("case-1", "case-2"));
  await refuses(resumed.apply(), "PLAN_MISMATCH");
  assert.deepEqual(inStripe(fake, paused), stripeNames(paused, paused.old));
  await writeFile(resumed.base[1] ?? "", approved);
  assert.equal((await resumed.apply()).state, "done");

  const late = await teamOf(fake, "signed");
  const old = await change(fake, late);
  const clock = Date.now;
  try {
    Date.now = () => clock() + 25 * 60 * 60 * 1000;
    await refuses(old.apply(), "PLAN_EXPIRED");
  } finally {
    Date.now = clock;
  }
  // One that has started finishes whenever it is run.
  const started = await teamOf(fake, "signed");
  const half = await halfway(fake, started);
  try {
    Date.now = () => clock() + 25 * 60 * 60 * 1000;
    assert.equal((await half.apply()).state, "done");
  } finally {
    Date.now = clock;
  }
});

// --- Undo ------------------------------------------------------------------------

for (const origin of ["signed", "guest", "moved"] as const)
  void test(`${origin}: an undo puts back the administrator, the address and the id`, async () => {
    const fake = fakeStripe();
    const team = await teamOf(fake, origin);
    const run = await change(fake, team);
    await run.apply();
    administratorReceiptSchema.parse(JSON.parse(await readFile(run.receipt, "utf8")));
    assert.equal((await stat(run.receipt)).mode & 0o077, 0);
    const undo = await change(fake, team, { undo: run.receipt });
    assert.deepEqual(undo.dry.refusals, []);
    assert.equal(undo.dry["undo"], true);
    const changedKey = await inviteKey(team);
    assert.deepEqual(await administrators(team), everywhere(team, team.next));
    assert.equal((await undo.apply()).state, "undone");
    assert.deepEqual(await administrators(team), everywhere(team, team.old));
    assert.deepEqual(inStripe(fake, team), stripeNames(team, team.old));
    assert.equal(
      (await renewalRecipient(db, team.stripeId, team.customerId))?.userId,
      team.old.userId,
    );
    const key = await inviteKey(team);
    assert.ok(key);
    assert.notEqual(key, changedKey);
    assert.deepEqual((await undo.apply()).stripeChanged, []);
    assert.equal(await inviteKey(team), key);
  });

void test("an undo runs for a change that stopped, and for someone who never had a seat", async () => {
  const fake = fakeStripe();
  const stopped = await teamOf(fake, "signed");
  const half = await halfway(fake, stopped);
  await (await change(fake, stopped, { undo: half.receipt })).apply();
  assert.deepEqual(await administrators(stopped), everywhere(stopped, stopped.old));
  assert.deepEqual(inStripe(fake, stopped), stripeNames(stopped, stopped.old));

  const seatless = await teamOf(fake, "signed", { seatForOld: false });
  const run = await change(fake, seatless);
  assert.equal(run.dry["oldKeepsSeat"], false);
  await run.apply();
  await (await change(fake, seatless, { undo: run.receipt })).apply();
  assert.deepEqual(await administrators(seatless), everywhere(seatless, seatless.old));
});

void test("an undo refuses once somebody has changed the team, the address or the id", async () => {
  const fake = fakeStripe();
  const undone = async (spoil: (team: Team) => Promise<unknown> | void) => {
    const team = await teamOf(fake, "signed");
    const run = await change(fake, team);
    await run.apply();
    await spoil(team);
    return (await change(fake, team, { undo: run.receipt })).dry.refusals;
  };
  const customerOf = (team: Team) => {
    const customer = fake.customers.get(team.customerId);
    assert.ok(customer);
    return customer;
  };
  assert.deepEqual(
    await undone((team) => {
      customerOf(team).email = "accounts@example.invalid";
    }),
    ["CHANGED_SINCE"],
  );
  assert.deepEqual(
    await undone(async (team) =>
      (await change(fake, team, { from: team.next.userId, to: team.mate.userId })).apply(),
    ),
    // Stripe names a third person now, so it isn't read any further.
    ["CHANGED_SINCE", "STRIPE_CUSTOMER_UNCLEAR"],
  );
  assert.deepEqual(
    await undone((team) =>
      store.removeSeat({
        subscriptionId: team.subscriptionId,
        ownerId: team.next.userId,
        userId: team.old.userId,
      }),
    ),
    ["NEW_ADMINISTRATOR_NOT_ON_TEAM"],
  );
  // They bought a plan of their own meanwhile.
  assert.deepEqual(await undone((team) => ownCustomer(fake, team.old, "active")), [
    "NEW_ADMINISTRATOR_HAS_A_PLAN",
  ]);
});

void test("an undo never hands over a card that was added since", async () => {
  const added: ((fake: Fake, customer: FakeCustomer, plan: FakePlan) => void)[] = [
    (fake, customer) => void fake.cards.get(customer.id)?.push("pm_theirs"),
    (_, customer) => (customer.invoice_settings = { default_payment_method: "pm_theirs" }),
    (_, customer) => (customer.invoice_settings = { default_payment_method: { id: "pm_theirs" } }),
    (_, customer) => (customer.default_source = "card_theirs"),
    (_, __, plan) => (plan.default_payment_method = "pm_theirs"),
    (_, __, plan) => (plan.default_source = "card_theirs"),
  ];
  await mapInOrder(added, async (add) => {
    const fake = fakeStripe();
    const team = await teamOf(fake, "signed");
    const run = await change(fake, team);
    await run.apply();
    const undo = await change(fake, team, { undo: run.receipt });
    const customer = fake.customers.get(team.customerId);
    const plan = fake.plans.get(team.stripeId);
    assert.ok(customer && plan);
    const before = structuredClone({ customer, plan });
    add(fake, customer, plan);
    assert.deepEqual((await change(fake, team, { undo: run.receipt })).dry.refusals, [
      "CARD_ADDED_SINCE",
    ]);
    // Also when it was added after the undo's dry run.
    await refuses(undo.apply(), "CARD_ADDED_SINCE");
    assert.deepEqual(await administrators(team), everywhere(team, team.next));
    // Once it is off the customer, the undo runs. A card that went is no reason.
    fake.cards.set(customer.id, []);
    Object.assign(customer, {
      invoice_settings: { default_payment_method: null },
      default_source: null,
    });
    Object.assign(plan, { default_payment_method: null, default_source: null });
    assert.deepEqual(inStripe(fake, team), {
      email: before.customer.email,
      customer: before.customer.metadata["userId"],
      plan: before.plan.metadata["userId"],
    });
    assert.equal((await (await change(fake, team, { undo: run.receipt })).apply()).state, "undone");
  });
  // Added while an undo was stopped partway: the address stays the new one's.
  const { fake, team, run } = await interrupted(true);
  fake.cards.get(team.customerId)?.push("pm_theirs");
  await refuses(run.apply(), "CARD_ADDED_SINCE", "CHANGE_PENDING");
  assert.deepEqual(inStripe(fake, team), stripeNames(team, team.next));
});

void test("a card added when Stripe has nothing left to undo is still reported", async () => {
  const fake = fakeStripe();
  // No ids, and an address of the team's own: the undo writes nothing to Stripe.
  const team = await teamOf(fake, "guest");
  const customer = fake.customers.get(team.customerId);
  assert.ok(customer);
  customer.email = "accounts@example.invalid";
  const run = await change(fake, team);
  await run.apply();
  const undo = await change(fake, team, { undo: run.receipt });
  // Through a billing page that was open already, just after the undo's last check.
  const undone = await undo.apply(
    connectTo(fake, (sql) => {
      if (sql.startsWith("UPDATE egghead_Subscription"))
        fake.cards.get(team.customerId)?.push("pm_theirs");
      return undefined;
    }),
  );
  assert.deepEqual(
    [undone.state, undone.stripeChanged, undone.foundSince],
    ["undone", [], ["CARD_ADDED_SINCE"]],
  );
  assert.deepEqual(await administrators(team), everywhere(team, team.old));
  // Until it is off the customer, a rerun says it again.
  assert.deepEqual((await undo.apply()).foundSince, ["CARD_ADDED_SINCE"]);
  fake.cards.get(team.customerId)?.pop();
  assert.deepEqual((await undo.apply()).foundSince, []);
});

void test("an undo gives a person the address they have today, and a team its own back", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const run = await change(fake, team);
  await run.apply();
  const today = `today-${team.old.email}`;
  await db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [today, team.old.userId]);
  const undo = await change(fake, team, { undo: run.receipt });
  assert.deepEqual(undo.dry.refusals, []);
  await undo.apply();
  assert.deepEqual(inStripe(fake, team), { ...stripeNames(team, team.old), email: today });

  // A new address of the person who hands it back is no obstacle. One the old
  // administrator gets after the undo's dry run stops it before the first write.
  const moved = await teamOf(fake, "signed");
  const second = await change(fake, moved);
  await second.apply();
  const leave = async (who: Person, email: string) =>
    db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [email, who.userId]);
  await leave(moved.next, `today-${moved.next.email}`);
  const early = await change(fake, moved, { undo: second.receipt });
  assert.deepEqual(early.dry.refusals, []);
  const latest = `latest-${moved.old.email}`;
  await leave(moved.old, latest);
  await refuses(early.apply(), "PLAN_MISMATCH");
  assert.deepEqual(await administrators(moved), everywhere(moved, moved.next));
  assert.deepEqual(inStripe(fake, moved), stripeNames(moved, moved.next));
  const again = await change(fake, moved, { undo: second.receipt });
  assert.equal((await again.apply()).state, "undone");
  assert.deepEqual(inStripe(fake, moved), { ...stripeNames(moved, moved.old), email: latest });

  const shared = await teamOf(fake, "signed");
  const customer = fake.customers.get(shared.customerId);
  assert.ok(customer);
  customer.email = "accounts@example.invalid";
  const kept = await change(fake, shared);
  await kept.apply();
  await (await change(fake, shared, { undo: kept.receipt })).apply();
  assert.deepEqual(inStripe(fake, shared), {
    ...stripeNames(shared, shared.old),
    email: "accounts@example.invalid",
  });
});

void test("a change that was undone never runs again with the same receipt", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const run = await change(fake, team);
  await run.apply();
  const undo = await change(fake, team, { undo: run.receipt });
  // A dry run of the undo leaves the change as it was.
  assert.equal((await run.apply()).state, "done");
  await undo.apply();
  assert.equal((await stat(`${run.receipt}.undone`)).mode & 0o077, 0);
  await refuses(run.apply(), "ALREADY_UNDONE");
  assert.deepEqual(await administrators(team), everywhere(team, team.old));
  assert.deepEqual(inStripe(fake, team), stripeNames(team, team.old));
  // The undo itself can still be repeated, and a new change can be made.
  assert.deepEqual((await undo.apply()).stripeChanged, []);
  assert.equal((await (await change(fake, team)).apply()).state, "done");

  // The mark is there before the undo's first write.
  const second = await teamOf(fake, "signed");
  const forward = await change(fake, second);
  await forward.apply();
  const stopped = await change(fake, second, { undo: forward.receipt });
  await assert.rejects(
    stopped.apply(
      connectTo(fake, (sql) =>
        sql.startsWith("UPDATE egghead_Subscription") ? Promise.reject(outage()) : undefined,
      ),
    ),
    /synthetic/,
  );
  await refuses(forward.apply(), "ALREADY_UNDONE");
  assert.equal((await stopped.apply()).state, "undone");

  // Also when the change never got to the database, so the undo finds the team back.
  const third = await teamOf(fake, "signed");
  const early = await change(fake, third);
  await assert.rejects(
    early.apply(
      connectTo(fake, (sql) =>
        sql.startsWith("UPDATE egghead_Subscription") ? Promise.reject(outage()) : undefined,
      ),
    ),
    /synthetic/,
  );
  const back = await change(fake, third, { undo: early.receipt });
  assert.deepEqual([back.dry.refusals, back.dry["alreadyMoved"]], [[], true]);
  const found = await back.apply();
  assert.deepEqual([found.state, found["resumed"]], ["undone", true]);
  await refuses(early.apply(), "ALREADY_UNDONE");
  assert.deepEqual(await administrators(third), everywhere(third, third.old));
  assert.deepEqual(inStripe(fake, third), stripeNames(third, third.old));
});

void test("the command prints codes only", async () => {
  const fake = fakeStripe();
  const team = await teamOf(fake, "signed");
  const run = await change(fake, team);
  assert.match(APPROVAL, /^EGGHEAD_[A-Z_]+_APPROVED$/);
  const from = printed.length;
  assert.equal(await printTeamAdministratorChange(run.argv, () => Promise.reject(outage())), 1);
  fake.state.customer = "before";
  assert.equal(await printTeamAdministratorChange(run.argv, connectTo(fake)), 1);
  assert.deepEqual(
    printed
      .slice(from)
      .map((line) => z.object({ codes: z.array(z.string()) }).parse(JSON.parse(line)).codes),
    [["UNEXPECTED_FAILURE"], ["STRIPE_FAILED", "CHANGE_PENDING"]],
  );
  printed.forEach(namesNobody);
  // The plan an approval names is byte for byte the one that runs.
  const { plan } = administratorReceiptSchema.parse(
    JSON.parse(await readFile(run.receipt, "utf8")),
  );
  assert.equal(planText(plan), await readFile(run.plan, "utf8"));
});
