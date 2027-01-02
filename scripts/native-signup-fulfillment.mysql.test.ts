// Physical MySQL proof for native signup fulfilment (CB signup slice 2, T3).
// Opt-in, never part of `pnpm check`: it needs a disposable local MySQL 8.
//   SUBSCRIPTION_MYSQL_URL=mysql://root@127.0.0.1:3307/x_subscription_test \
//     pnpm signup:fulfillment:mysql-test
// It pushes the Drizzle schema like the subscription suite, writes only through
// the membership writer (every statement is checked against its allowlist), and
// uses run-unique ids and addresses. It deletes nothing.
import { markerRow } from "../apps/web/src/marketing/marker";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { fileURLToPath } from "node:url";
import { after, mock, test } from "node:test";
import { z } from "zod";
import { seedDiscounts } from "./discounted-pro-rows";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";

const rawUrl = process.env["SUBSCRIPTION_MYSQL_URL"];
if (!rawUrl)
  throw new Error("Set SUBSCRIPTION_MYSQL_URL to a disposable local MySQL *_test database");
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = rawUrl;
process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";
process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = "synthetic-fulfilment-suppression-key";

const localDocker = await import("../apps/web/src/db/local-docker");
const target = localDocker.assertLocalDockerDatabaseUrl(rawUrl);
if (!target.database.endsWith("_test") || !/^[a-z0-9_]+$/.test(target.database))
  throw new Error("The fulfilment suite needs a database named *_test");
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

const pool = localDocker.getEggheadMysqlPool();
after(async () => {
  await pool.end();
});
// Drizzle excludes this manual table. A fresh fulfillment fixture needs it too.
const suppressionDDL = readFileSync(
  new URL("sql/erasure-suppression.sql", import.meta.url),
  "utf8",
);
await pool.query(suppressionDDL.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "));
// So does its later change, which a database from an earlier run already has.
const [liftColumns] = await pool.query(
  "SHOW COLUMNS FROM egghead_ErasureSuppression LIKE 'reErasedAt'",
);
if (Array.isArray(liftColumns) && liftColumns.length === 0) {
  const liftDDL = readFileSync(new URL("sql/returned-payer-lift.sql", import.meta.url), "utf8");
  await pool.query(liftDDL.slice(0, liftDDL.indexOf("CREATE TABLE")));
}
await pool.query(
  "INSERT IGNORE INTO egghead_MerchantAccount (id, label, identifier, status) VALUES ('it-preview', 'stripe', 'it-preview-stripe', 1)",
);
const { installProFixture, proFixturePrice, proFixtureProduct } =
  await import("./subscription-pro-fixture");
await installProFixture(pool);

const { getMembershipDatabase } = await import("../apps/web/src/subscriptions/database");
const store = await import("../apps/web/src/signup/native-signup-intent-store");
const { hasHeldPayment, signupIdentityHmac } =
  await import("../apps/web/src/signup/native-signup-runtime");
const fulfilment = await import("../apps/web/src/signup/native-signup-fulfillment");
const { SubscriptionDataError } = await import("../apps/web/src/subscriptions/alerts");
const { signupGuestCustomerMetadata, hostedSignupCheckout } =
  await import("../packages/core/src/membership-offer");
const { proSeatCents, PRO_PRODUCT } = await import("../apps/web/src/subscriptions/public-offer");
const { parseRailsUserId } = await import("../apps/web/src/signup/legacy-identity-index");
const { checkoutAnnouncer, handleCheckoutSessionCompleted } =
  await import("../apps/web/src/inngest/stripe-subscription");
const { linkCodeIn } = await import("../apps/web/src/signup/link-code");
const { welcomeAnnouncedSignup } = await import("../apps/web/src/signup/native-signup-welcome");
const { hasCheckoutReceipt, reportCheckoutFailure } =
  await import("../apps/web/src/subscriptions/checkout-receipts");
const { ERASURE_SENTINEL_USER_ID } = await import("../packages/core/src/erasure-sentinel");
type SignupRouteReaders = import("../apps/web/src/signup/signup-route").SignupRouteReaders;
type LegacyIdentityHit = import("../apps/web/src/signup/legacy-identity-index").LegacyIdentityHit;

const writer = getMembershipDatabase();
const RUN = `nsf${Date.now().toString(36)}`;
let sequence = 0;
/** Run-unique: the suite deletes nothing, and a reused id would already be linked. */
const railsId = () => String(Date.now() * 1000 + ++sequence);
const rowsSchema = z.array(z.record(z.string(), z.unknown()));
async function rows(sql: string, values: unknown[] = []) {
  const [result] = await pool.query(sql, values);
  return rowsSchema.parse(result);
}
/** A DATETIME the app wrote holds the UTC wall clock (Drizzle's rule). Select it
 * with `CAST(... AS CHAR)`: mysql2 would build its Date in this process's zone. */
const utcDatetime = (value: unknown) => new Date(`${z.string().parse(value).replace(" ", "T")}Z`);

/** One guest: a started intent with a recorded session, as the click leaves it. */
async function guest(label: string, address?: string, recorded = true) {
  const n = ++sequence;
  const email = address ?? `${RUN}-${label}-${n}@example.invalid`;
  const identityHmac = await signupIdentityHmac(email);
  const now = new Date();
  const issued = await store.issueSignupCheckoutLink(writer, {
    identityHmac,
    emailNormalized: email,
    now,
  });
  assert.equal(issued.kind, "issued");
  const claimed =
    issued.kind === "issued"
      ? await store.claimSignupCheckoutLink(writer, { linkToken: issued.linkToken, now })
      : null;
  assert.ok(claimed);
  const sessionId = `cs_test_${RUN}_${n}`;
  const sessionExpiresAt = new Date(now.getTime() + 3600_000);
  if (recorded)
    await store.recordSignupCheckoutSession(writer, { claimed, sessionId, sessionExpiresAt, now });
  else {
    // Reserved and pinned, as every create is: only its reply was lost.
    const deadline = Math.floor(sessionExpiresAt.getTime() / 1000);
    assert.equal(await store.reserveSignupSessionExpiry(writer, claimed, deadline), true);
    const order = {
      priceId: `${PRO_PRODUCT}-monthly`,
      stripePriceId: proFixturePrice("monthly").id,
      country: "US",
    };
    assert.equal(await store.pinSignupCheckoutOrder(writer, { claimed, order, now }), true);
  }
  return {
    email,
    identityHmac,
    intentId: claimed.intentId,
    sessionId,
    customerId: `cus_${RUN}_${n}`,
    subscriptionId: `sub_${RUN}_${n}`,
  };
}
type Guest = Awaited<ReturnType<typeof guest>>;

/** A second paid session for the same intent (another tab, before the first recorded). */
function secondSession(buyer: Guest): Guest {
  const n = ++sequence;
  return {
    ...buyer,
    sessionId: `cs_test_${RUN}_${n}`,
    customerId: `cus_${RUN}_${n}`,
    subscriptionId: `sub_${RUN}_${n}`,
  };
}

/** The buyer clicks a new link, and attempt 2 replaces their first. */
async function secondAttempt(buyer: Guest) {
  const now = new Date();
  const link = await store.issueSignupCheckoutLink(writer, {
    identityHmac: buyer.identityHmac,
    emailNormalized: buyer.email,
    now,
  });
  assert.equal(link.kind, "issued");
  const claimed = await store.claimSignupCheckoutLink(writer, { linkToken: link.linkToken, now });
  assert.ok(claimed);
  const next = await store.beginSignupCheckoutAttempt(writer, { claimed, now });
  assert.equal(next?.attempt, 2);
  return next;
}

/** The Stripe session the worker reads back, expanded like getCheckoutSession. */
function expanded(
  buyer: Guest,
  patch: { priceId?: string; metadata?: Record<string, string> } = {},
) {
  const price = proFixturePrice("monthly");
  const body = hostedSignupCheckout({
    signupIntentId: buyer.intentId,
    productId: PRO_PRODUCT,
    priceId: `${PRO_PRODUCT}-monthly`,
    country: "US",
    stripePriceId: price.id,
    customerId: buyer.customerId,
    origin: "https://egghead.example",
  });
  const metadata = { ...body.metadata, ...patch.metadata };
  return {
    id: buyer.sessionId,
    status: "complete",
    mode: "subscription",
    payment_status: "paid",
    livemode: false,
    currency: "usd",
    amount_subtotal: proSeatCents("monthly", 1),
    amount_total: proSeatCents("monthly", 1),
    payment_method_types: ["card"],
    client_reference_id: buyer.intentId,
    customer: {
      id: buyer.customerId,
      livemode: false,
      email: buyer.email,
      metadata: signupGuestCustomerMetadata(buyer.intentId),
    },
    metadata,
    subscription: {
      id: buyer.subscriptionId,
      livemode: false,
      customer: buyer.customerId,
      metadata,
      items: {
        has_more: false,
        data: [
          {
            quantity: 1,
            price: {
              id: patch.priceId ?? price.id,
              product: proFixtureProduct.id,
              currency: "usd",
              livemode: false,
              recurring: price.recurring,
            },
          },
        ],
      },
    },
  };
}
const signed = (buyer: Guest) => ({
  id: buyer.sessionId,
  customer: buyer.customerId,
  subscription: buyer.subscriptionId,
  livemode: false,
});
const snapshot = (buyer: Guest) => ({
  stripeSubscriptionId: buyer.subscriptionId,
  status: "active" as const,
  seats: 1,
  currentPeriodEnd: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
  stripeCustomerId: buyer.customerId,
  event: { id: `evt_${buyer.sessionId}`, createdAt: 1, observedAt: 1, kind: "checkout" as const },
});

/** Slice 1's real router over controllable index hits and the real CB user table. */
function deps(
  options: {
    hits?: readonly LegacyIdentityHit[];
    suppressed?: boolean;
    hasMembership?: boolean;
    /** When the newest legacy-index run completed; default now. */
    completedAt?: number;
  } = {},
): import("../apps/web/src/signup/native-signup-fulfillment").NativeFulfillmentDeps {
  const readers: SignupRouteReaders = {
    isSuppressed: async () => options.suppressed ?? false,
    isLifted: async () => false,
    isFormerAddress: async () => false,
    cbUserExists: async (email) =>
      (await rows("SELECT id FROM egghead_User WHERE email = ?", [email])).length > 0,
    railsIdHeldByOtherCbUser: async (railsUserId, email) =>
      (
        await rows("SELECT id FROM egghead_User WHERE legacyRailsUserId = ? AND email <> ?", [
          railsUserId,
          email,
        ])
      ).length > 0,
    legacyIndex: {
      lookup: async () => options.hits ?? [],
      newestCompletedRun: async () => ({
        seq: 1,
        completedAt: options.completedAt ?? Date.now(),
        keyFingerprint: "k",
      }),
      keyFingerprint: async () => "k",
    },
  };
  return {
    db: writer,
    routeReaders: readers,
    identityHmac: signupIdentityHmac,
    isSuppressed: async () => false,
    billingOverlap: async () => false,
    existingUserHasMembership: async () => options.hasMembership ?? false,
    live: false,
    env: process.env,
    now: () => new Date(),
    newUserId: () => `${RUN}-user-${randomUUID()}`,
  };
}
const fulfil = (buyer: Guest, d = deps(), session: unknown = expanded(buyer)) =>
  fulfilment.fulfillNativeSignupCheckout(signed(buyer), snapshot(buyer), session, d);

async function state(buyer: Pick<Guest, "identityHmac">) {
  const [row] = await rows(
    "SELECT state, userId, email, sessionId FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [buyer.identityHmac],
  );
  return row;
}
const usersFor = (email: string) =>
  rows("SELECT id, legacyRailsUserId FROM egghead_User WHERE email = ?", [email]);
const subscriptionsFor = async (userId: string) =>
  rows(
    "SELECT s.id FROM egghead_Subscription s JOIN egghead_OrganizationMembership m ON m.organizationId = s.organizationId COLLATE utf8mb4_unicode_ci WHERE m.userId = ?",
    [userId],
  );
async function rejectsWith(work: Promise<unknown>, code: string) {
  await assert.rejects(
    work,
    (error) => error instanceof SubscriptionDataError && error.code === code,
  );
}

void test("fresh buyer: one user, personal org, guest customer and subscription; the intent drops its email", async (t) => {
  const warnings = t.mock.method(console, "error", () => {});
  assert.deepEqual(await rows("SHOW TABLES LIKE 'egghead_MarketingOptOut'"), []);
  const buyer = await guest("fresh");
  const result = await fulfil(buyer);
  assert.equal(warnings.mock.callCount(), 0);
  const [user] = await usersFor(buyer.email);
  assert.equal(result.userId, user?.["id"]);
  assert.equal(result.signup, "native");
  assert.equal(user?.["legacyRailsUserId"], null);
  assert.equal((await subscriptionsFor(result.userId)).length, 1);
  const [customer] = await rows(
    "SELECT userId, status FROM egghead_MerchantCustomer WHERE identifier = ?",
    [buyer.customerId],
  );
  assert.deepEqual(customer, { userId: result.userId, status: 1 });
  assert.deepEqual(await state(buyer), {
    state: "fulfilled",
    userId: result.userId,
    email: null,
    sessionId: buyer.sessionId,
  });
});

/** The release's lookup, for tests that leave no unrecorded session. */
const find = async () => null;

void test("a session paid while its release is in flight stays fulfilled; a paid one still undelivered waits for delivery", async () => {
  const later = new Date(Date.now() + 2 * 3600_000);
  // The release picked this intent as expired; payment is delivered before its write.
  const racing = await guest("release-race");
  const paid = await store.releaseExpiredSignupSessions(writer, later, {
    find,
    status: async (sessionId) => {
      if (sessionId !== racing.sessionId) return null;
      await fulfil(racing);
      return "expired";
    },
  });
  assert.deepEqual([paid.released, paid.moved, paid.failed], [0, 1, 0]);
  const fulfilled = await state(racing);
  assert.equal(fulfilled?.["state"], "fulfilled");
  assert.equal(fulfilled?.["sessionId"], racing.sessionId);
  assert.ok(fulfilled?.["userId"]);
  // Paid, but the webhook is late: Stripe says complete, so nothing moves and delivery works.
  const late = await guest("release-late");
  const kept = await store.releaseExpiredSignupSessions(writer, later, {
    find,
    status: async (sessionId) => (sessionId === late.sessionId ? "complete" : null),
  });
  assert.deepEqual([kept.released, kept.paid], [0, 1]);
  assert.equal((await state(late))?.["state"], "session_open");
  await fulfil(late);
  assert.equal((await state(late))?.["state"], "fulfilled");
});

void test("a session paid before it was ever recorded still fulfils from opening", async () => {
  const buyer = await guest("unrecorded", undefined, false);
  const opening = await state(buyer);
  assert.deepEqual([opening?.["state"], opening?.["sessionId"]], ["opening", null]);
  await fulfil(buyer);
  const paid = await state(buyer);
  assert.deepEqual([paid?.["state"], paid?.["sessionId"]], ["fulfilled", buyer.sessionId]);
});

// The lookup can miss a session that landed. Its buyer must still get in.
for (const moved of ["released to started", "replaced by attempt 2"] as const)
  void test(`a paid first attempt still fulfils after its intent was ${moved}`, async () => {
    const buyer = await guest("moved", undefined, false);
    if (moved === "released to started") {
      const later = new Date(Date.now() + 2 * 3600_000);
      // Nothing found for this intent. Any other test's row stays where it is.
      await store.releaseExpiredSignupSessions(writer, later, {
        find: async ({ intentId }) =>
          intentId === buyer.intentId ? null : { id: "cs_test_other", paid: false },
        status: async () => null,
      });
    } else await secondAttempt(buyer);
    const waiting = await state(buyer);
    assert.equal(waiting?.["state"], moved === "released to started" ? "started" : "opening");
    const result = await fulfil(buyer);
    assert.equal((await usersFor(buyer.email)).length, 1);
    assert.equal((await subscriptionsFor(result.userId)).length, 1);
    const delivered = await state(buyer);
    assert.deepEqual(
      [delivered?.["state"], delivered?.["sessionId"]],
      ["fulfilled", buyer.sessionId],
    );
  });

for (const order of [
  [1, 2],
  [2, 1],
] as const)
  void test(`attempts 1 and 2 both paid, ${order[0]} delivered first: one user, one subscription, and the other payment alerts and parks`, async () => {
    const buyer = await guest("both-paid", undefined, false);
    const now = new Date();
    // Attempt 2's own session is the recorded one. Attempt 1's was never recorded.
    const second = secondSession(buyer);
    assert.equal(
      await store.recordSignupCheckoutSession(writer, {
        claimed: await secondAttempt(buyer),
        sessionId: second.sessionId,
        sessionExpiresAt: new Date(now.getTime() + 2_100_000),
        now,
      }),
      true,
    );
    const paidBy = { 1: buyer, 2: second };
    const pay = (attempt: 1 | 2) =>
      alertsDuring(() =>
        deliver(
          paidBy[attempt],
          expanded(paidBy[attempt], { metadata: { signup_attempt: String(attempt) } }),
          { realAlarm: true },
        ),
      );
    const winner = await pay(order[0]);
    assert.ok("subscriptionId" in winner.result.outcome);
    assert.deepEqual([winner.result.held, alertCodes(winner.lines)], [[], []]);
    const extra = await pay(order[1]);
    assert.deepEqual(extra.result.held, ["signup-park-overlap"]);
    assert.deepEqual(alertCodes(extra.lines), ["signup-parked", "paid-checkout-without-access"]);
    assert.match(extra.lines.join("\n"), /"reason":"signup-park-overlap"/);
    const users = await usersFor(buyer.email);
    assert.equal(users.length, 1);
    assert.equal((await subscriptionsFor(String(users[0]?.["id"]))).length, 1);
    const settled = await state(buyer);
    assert.deepEqual(
      [settled?.["state"], settled?.["sessionId"]],
      ["fulfilled", paidBy[order[0]].sessionId],
    );
  });

void test("one Rails hit: the new user is linked to that Rails id", async () => {
  const buyer = await guest("linked");
  const railsUserId = parseRailsUserId(railsId());
  assert.ok(railsUserId);
  const result = await fulfil(
    buyer,
    deps({ hits: [{ railsUserId, hasLiveRailsSubscription: false }] }),
  );
  const [user] = await usersFor(buyer.email);
  assert.equal(user?.["id"], result.userId);
  assert.equal(user?.["legacyRailsUserId"], railsUserId);
});

void test("existing CB user without a membership is attached, never duplicated", async () => {
  const buyer = await guest("attach");
  const existingId = `${RUN}-existing-${sequence}`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [existingId, buyer.email]);
  const result = await fulfil(buyer);
  assert.equal(result.userId, existingId);
  assert.equal((await usersFor(buyer.email)).length, 1);
  assert.equal((await subscriptionsFor(existingId)).length, 1);
});

void test("parks write no user or seat: Rails route, existing member, then a later delivery stays parked", async () => {
  const rails = await guest("rails");
  const railsUserId = parseRailsUserId(railsId());
  assert.ok(railsUserId);
  await rejectsWith(
    fulfil(rails, deps({ hits: [{ railsUserId, hasLiveRailsSubscription: true }] })),
    "signup-park-rails",
  );
  assert.equal((await usersFor(rails.email)).length, 0);
  assert.equal((await state(rails))?.["state"], "parked");
  // Sol r1 data-2: the park bounds the address. It expires 30 days after
  // parking, and retention then nulls the email and deletes the row.
  const [bound] = await rows(
    "SELECT TIMESTAMPDIFF(HOUR, UTC_TIMESTAMP(3), expiresAt) AS hours FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [rails.identityHmac],
  );
  assert.ok(Math.abs(Number(bound?.["hours"]) - 30 * 24) <= 1);
  await rejectsWith(fulfil(rails), "signup-park-overlap");
  assert.equal((await usersFor(rails.email)).length, 0);

  const member = await guest("member");
  const memberId = `${RUN}-member-${sequence}`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [memberId, member.email]);
  await rejectsWith(fulfil(member, deps({ hasMembership: true })), "signup-park-existing-billing");
  assert.equal((await subscriptionsFor(memberId)).length, 0);
  assert.equal((await state(member))?.["state"], "parked");
});

void test("a membership that lands after the pre-check parks the buyer once the user row is locked", async () => {
  const buyer = await guest("late-member");
  const memberId = `${RUN}-late-${sequence}`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [memberId, buyer.email]);
  // Before the lock nothing is there; by the in-lock re-check a membership is.
  const answers = [false, true];
  const checked: string[] = [];
  const d = {
    ...deps(),
    existingUserHasMembership: async (userId: string) => {
      checked.push(userId);
      return answers.shift() ?? true;
    },
  };
  await rejectsWith(fulfil(buyer, d), "signup-park-existing-billing");
  assert.deepEqual(checked, [memberId, memberId]);
  assert.equal((await subscriptionsFor(memberId)).length, 0);
  assert.equal(
    (await rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [buyer.customerId]))
      .length,
    0,
  );
  assert.equal((await state(buyer))?.["state"], "parked");
});

void test("p5 (Sol r2 pay): a payment whose address did not start the named intent is held, and that intent is untouched", async () => {
  const victim = await guest("p5-victim");
  const payer = await guest("p5-payer");
  // Stripe metadata names the victim's intent; the paid address is the payer's.
  const crossed: Guest = { ...victim, email: payer.email };
  const railsUserId = parseRailsUserId(railsId());
  assert.ok(railsUserId);
  const parking = [
    deps({ hits: [{ railsUserId, hasLiveRailsSubscription: true }] }),
    { ...deps(), billingOverlap: async () => true, live: false },
    deps(),
  ];
  await mapInOrder(parking, (d) => rejectsWith(fulfil(crossed, d), "checkout-buyer-unverified"));
  // An intent that does not exist at all is held the same way.
  const ghost: Guest = { ...payer, intentId: randomUUID() };
  await rejectsWith(fulfil(ghost), "checkout-buyer-unverified");
  assert.equal((await state(victim))?.["state"], "session_open");
  assert.equal((await state(payer))?.["state"], "session_open");
  assert.equal((await usersFor(payer.email)).length, 0);
  assert.equal((await usersFor(victim.email)).length, 0);
});

/** Deps whose route read ran before the account existed. */
const staleRoute = (d: ReturnType<typeof deps>) => ({
  ...d,
  // The route read ran before the account existed.
  routeReaders: { ...d.routeReaders, cbUserExists: async () => false },
});

void test("p6 (Sol r2 pay): an account that appears after the route read is attached, or parked if it has a membership", async () => {
  const free = await guest("p6-free");
  const freeId = `${RUN}-appeared-${sequence}`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [freeId, free.email]);
  const checked: string[] = [];
  const attached = await fulfil(free, {
    ...staleRoute(deps()),
    existingUserHasMembership: async (userId: string) => {
      checked.push(userId);
      return false;
    },
  });
  assert.equal(attached.userId, freeId);
  assert.deepEqual(checked, [freeId]);
  assert.equal((await usersFor(free.email)).length, 1);
  assert.equal((await subscriptionsFor(freeId)).length, 1);
  assert.equal((await state(free))?.["state"], "fulfilled");

  const member = await guest("p6-member");
  const memberId = `${RUN}-appeared-member-${sequence}`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [memberId, member.email]);
  await rejectsWith(
    fulfil(member, staleRoute(deps({ hasMembership: true }))),
    "signup-park-existing-billing",
  );
  assert.equal((await usersFor(member.email)).length, 1);
  assert.equal((await subscriptionsFor(memberId)).length, 0);
  assert.equal((await state(member))?.["state"], "parked");
});

// Sol r2 (pay, unverified): the production membership reads, against real
// competing writes committed on another connection after the pre-check.
const competingBilling = {
  "an imported Rails grant": async (userId: string) => {
    await pool.query(
      "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata) VALUES (?, 'egghead_all_access_subscription', ?, 'rails_account_subscription', ?, JSON_OBJECT('status', 'active'))",
      [`${RUN}-ent-${userId}`, userId, `${RUN}-rails-sub-${userId}`],
    );
  },
  // PR 172 H2: what storeMembershipCheckoutRows commits for a signed-in
  // checkout that is paid but not yet reconciled.
  "a signed-in checkout paid, not yet reconciled": async (userId: string) => {
    const mc = `${RUN}-mc-u-${userId}`;
    const ms = `${RUN}-ms-u-${userId}`;
    await pool.query(
      "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'it-preview', ?, 1)",
      [mc, userId, `cus_${RUN}_unreconciled_${sequence}`],
    );
    await pool.query(
      "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, merchantCustomerId, merchantProductId, identifier, status) VALUES (?, 'it-preview', ?, 'it-product', ?, 1)",
      [ms, mc, `sub_${RUN}_unreconciled_${sequence}`],
    );
    await pool.query(
      "INSERT INTO egghead_Subscription (id, productId, merchantSubscriptionId, status) VALUES (?, 'egghead-pro', ?, 'incomplete')",
      [`${RUN}-s-u-${userId}`, ms],
    );
  },
  "a Stripe subscription": async (userId: string) => {
    const mc = `${RUN}-mc-${userId}`;
    const ms = `${RUN}-ms-${userId}`;
    await pool.query(
      "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'it-preview', ?, 1)",
      [mc, userId, `cus_${RUN}_competing_${sequence}`],
    );
    await pool.query(
      "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, merchantCustomerId, merchantProductId, identifier, status) VALUES (?, 'it-preview', ?, 'it-product', ?, 1)",
      [ms, mc, `sub_${RUN}_competing_${sequence}`],
    );
    await pool.query(
      "INSERT INTO egghead_Subscription (id, productId, merchantSubscriptionId, status) VALUES (?, 'egghead-pro', ?, 'active')",
      [`${RUN}-s-${userId}`, ms],
    );
  },
} as const;

void test("the under-lock re-check runs the production reads and sees billing committed after the pre-check", async () => {
  const live = fulfilment.runtimeNativeFulfillmentDeps().existingUserHasMembership;
  await mapInOrder(Object.entries(competingBilling), async ([label, write]) => {
    const buyer = await guest(`fresh-read-${label.length}`);
    const userId = `${RUN}-fresh-read-${sequence}`;
    await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [userId, buyer.email]);
    const seen: boolean[] = [];
    const d = {
      ...deps(),
      existingUserHasMembership: async (id: string) => {
        const has = await live(id);
        seen.push(has);
        // Between the pre-check and the lock, another writer commits billing.
        if (seen.length === 1) await write(id);
        return has;
      },
    };
    await rejectsWith(fulfil(buyer, d), "signup-park-existing-billing");
    assert.deepEqual(seen, [false, true], label);
    assert.equal((await state(buyer))?.["state"], "parked", label);
    assert.equal(
      (
        await rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [
          buyer.customerId,
        ])
      ).length,
      0,
      label,
    );
  });
});

void test("rollback mid-transaction: an offer failure after the user insert leaves nothing behind", async () => {
  const buyer = await guest("rollback");
  await rejectsWith(
    fulfil(buyer, deps(), expanded(buyer, { priceId: "price_not_in_catalogue" })),
    "checkout-offer-mismatch",
  );
  assert.equal((await usersFor(buyer.email)).length, 0);
  assert.equal(
    (await rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [buyer.customerId]))
      .length,
    0,
  );
  assert.equal((await state(buyer))?.["state"], "session_open");
  // The same paid session then succeeds once the offer reads back.
  const result = await fulfil(buyer);
  assert.equal((await usersFor(buyer.email)).length, 1);
  assert.equal((await subscriptionsFor(result.userId)).length, 1);
});

void test("duplicate delivery, sequential and concurrent, returns the same rows once", async () => {
  const buyer = await guest("duplicate");
  const first = await fulfil(buyer);
  assert.deepEqual(await fulfil(buyer), first);
  const again = await Promise.all([fulfil(buyer), fulfil(buyer)]);
  assert.deepEqual(again, [first, first]);
  assert.equal((await usersFor(buyer.email)).length, 1);
  assert.equal((await subscriptionsFor(first.userId)).length, 1);
});

void test("two paid sessions for one email: one user and one seat; the other parks for a refund", async () => {
  const buyer = await guest("two-sessions");
  const other = secondSession(buyer);
  const outcomes = await Promise.allSettled([fulfil(buyer), fulfil(other)]);
  const won = outcomes.filter((outcome) => outcome.status === "fulfilled");
  const lost = outcomes.filter((outcome) => outcome.status === "rejected");
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.ok(
    lost[0]?.status === "rejected" &&
      lost[0].reason instanceof SubscriptionDataError &&
      lost[0].reason.code === "signup-park-overlap",
  );
  const users = await usersFor(buyer.email);
  assert.equal(users.length, 1);
  assert.equal((await subscriptionsFor(String(users[0]?.["id"]))).length, 1);
  // The first seat is untouched: the intent stays fulfilled.
  assert.equal((await state(buyer))?.["state"], "fulfilled");
});

void test("a paid session finishes after native signup and sales are switched off", async () => {
  const buyer = await guest("switched-off");
  const saved = {
    flag: process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"],
    sales: process.env["EGGHEAD_MEMBERSHIP_SALES"],
  };
  process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"] = "0";
  process.env["EGGHEAD_MEMBERSHIP_SALES"] = "0";
  try {
    const result = await fulfil(buyer);
    assert.equal((await subscriptionsFor(result.userId)).length, 1);
  } finally {
    for (const [name, value] of [
      ["EGGHEAD_NATIVE_SIGNUP_ENABLED", saved.flag],
      ["EGGHEAD_MEMBERSHIP_SALES", saved.sales],
    ] as const)
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
  }
});

void test("strict guest checks hold before anyone is created", async () => {
  const buyer = await guest("strict");
  const tampered = [
    expanded(buyer, { metadata: { userId: "someone" } }),
    expanded(buyer, { metadata: { signup_intent_id: randomUUID() } }),
    { ...expanded(buyer), amount_total: 1 },
    { ...expanded(buyer), payment_method_types: ["card", "link"] },
    {
      ...expanded(buyer),
      customer: { ...expanded(buyer).customer, email: "other@example.invalid" },
    },
  ];
  await mapInOrder(tampered, (session) =>
    rejectsWith(fulfil(buyer, deps(), session), "checkout-buyer-unverified"),
  );
  assert.equal((await usersFor(buyer.email)).length, 0);
  assert.equal((await state(buyer))?.["state"], "session_open");
  assert.equal(fulfilment.isNativeSignupCheckout(expanded(buyer)), true);
  assert.equal(fulfilment.isNativeSignupCheckout({ metadata: { userId: "u" } }), false);
});

/** The checkout.session.completed event Stripe sends for this guest. */
const checkoutEvent = (buyer: Guest, payment?: Wiring["payment"]) => ({
  id: `evt_${buyer.sessionId}`,
  object: "event",
  created: 700,
  type: "checkout.session.completed",
  data: {
    object: {
      id: buyer.sessionId,
      object: "checkout.session",
      amount_subtotal: proSeatCents("monthly", 1),
      amount_total: payment?.amount_total ?? proSeatCents("monthly", 1),
      created: 690,
      currency: "usd",
      custom_fields: [],
      customer: buyer.customerId,
      customer_details: { address: null, email: null, name: null },
      livemode: false,
      metadata: { egghead_owner: "cb", site: "egghead.io" },
      payment_method_collection: "always",
      payment_status: payment?.payment_status ?? "paid",
      phone_number_collection: { enabled: false },
      status: "complete",
      success_url: "",
      total_details: {
        amount_discount: payment?.total_details.amount_discount ?? 0,
        amount_shipping: 0,
        amount_tax: 0,
      },
      mode: "subscription",
      payment_intent: null,
      subscription: buyer.subscriptionId,
    },
  },
});

void test("a park reaches the existing hold path: only the hold receipt is reported", async () => {
  const buyer = await guest("hold");
  const railsUserId = parseRailsUserId(railsId());
  assert.ok(railsUserId);
  const held: string[] = [];
  const event = checkoutEvent(buyer);
  const outcome = await handleCheckoutSessionCompleted(event, async (_name, work) => work(), {
    writesAllowed: () => true,
    reportFailure: async (_event, reason) => {
      held.push(reason);
    },
    routeEvent: async () =>
      ({
        stamp: {
          eventId: event.id,
          owner: "cb",
          basis: "customer_timeline",
          markerGeneration: 1,
          decidedAt: 1,
        },
        eventCreated: 700,
        stripeCustomerId: buyer.customerId,
      }) as const,
    loadSnapshot: async () => snapshot(buyer),
    createRows: (session, observed) =>
      fulfilment.fulfillNativeSignupCheckout(
        session,
        observed,
        expanded(buyer),
        deps({ hits: [{ railsUserId, hasLiveRailsSubscription: true }] }),
      ),
    announce: async () => {
      throw new Error("A park must not announce");
    },
    reconcile: async () => {
      throw new Error("A park must not reconcile");
    },
  });
  assert.deepEqual(outcome, { status: "skipped", reason: "signup-park-rails" });
  assert.deepEqual(held, ["signup-park-rails"]);
  assert.equal((await usersFor(buyer.email)).length, 0);
});

const { getSubscriptionStore } = await import("../apps/web/src/subscriptions/store");

/** The real worker handler with native fulfilment and the real store's
 * reconcile. Only the announcement is recorded: its receipt claim has its own
 * tests. Returns the outcome, the hold reasons and the announcements.
 */
type Wiring = {
  readonly run?: (name: string, work: () => Promise<unknown>) => Promise<unknown>;
  readonly announce?: ReturnType<typeof checkoutAnnouncer>;
  readonly deps?: ReturnType<typeof deps>;
  /** The production access alarm and its receipt, instead of a recorder. */
  readonly realAlarm?: boolean;
  readonly payment?: {
    amount_total: number;
    payment_status: string;
    total_details: { amount_discount: number };
  };
};
async function deliver(buyer: Guest, session: unknown = expanded(buyer), wiring?: Wiring) {
  const event = checkoutEvent(buyer, wiring?.payment);
  const held: string[] = [];
  const outcome = await handleCheckoutSessionCompleted(
    event,
    wiring?.run ?? (async (_name, work) => work()),
    {
      writesAllowed: () => true,
      reportFailure: async (failed, reason, _claim, heldSubscriptionId) => {
        held.push(reason);
        if (wiring?.realAlarm)
          await reportCheckoutFailure(failed, reason, undefined, heldSubscriptionId);
      },
      routeEvent: async () =>
        ({
          stamp: {
            eventId: event.id,
            owner: "cb",
            basis: "customer_timeline",
            markerGeneration: 1,
            decidedAt: 1,
          },
          eventCreated: 700,
          stripeCustomerId: buyer.customerId,
        }) as const,
      loadSnapshot: async () => snapshot(buyer),
      createRows: (signedSession, observed) =>
        fulfilment.fulfillNativeSignupCheckout(
          signedSession,
          observed,
          session,
          wiring?.deps ?? deps(),
        ),
      announce:
        wiring?.announce ??
        (async (sessionId) => {
          const first = !announced.has(sessionId);
          announced.add(sessionId);
          return first ? "announced" : "already-announced";
        }),
      reconcile: (current, ownership) => getSubscriptionStore().reconcile(current, ownership),
    },
  );
  return { outcome, held };
}
const announced = new Set<string>();

void test("worker path (Sol r1 pay): every paid native session ends in access or a hold receipt", async () => {
  // 1. During a sales and native-signup pause: access, announced once.
  const paused = await guest("worker-paused");
  const saved = {
    flag: process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"],
    sales: process.env["EGGHEAD_MEMBERSHIP_SALES"],
  };
  process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"] = "0";
  process.env["EGGHEAD_MEMBERSHIP_SALES"] = "0";
  try {
    const first = await deliver(paused);
    assert.deepEqual(first.held, []);
    assert.ok("subscriptionId" in first.outcome);
    assert.equal(announced.has(paused.sessionId), true);
    const users = await usersFor(paused.email);
    assert.equal(users.length, 1);
    assert.equal((await subscriptionsFor(String(users[0]?.["id"]))).length, 1);
    assert.equal((await state(paused))?.["state"], "fulfilled");

    // 2. A replay after commit: the same rows, no second user or seat, no hold.
    // The real reconcile sees the same billing and stops before announcing.
    const replay = await deliver(paused);
    assert.deepEqual(replay.held, []);
    assert.ok("subscriptionId" in first.outcome && "subscriptionId" in replay.outcome);
    assert.deepEqual(replay.outcome, {
      status: "unchanged",
      subscriptionId: "subscriptionId" in first.outcome ? first.outcome.subscriptionId : "",
    });
    assert.equal((await usersFor(paused.email)).length, 1);
    assert.equal((await subscriptionsFor(String(users[0]?.["id"]))).length, 1);
  } finally {
    for (const [name, value] of [
      ["EGGHEAD_NATIVE_SIGNUP_ENABLED", saved.flag],
      ["EGGHEAD_MEMBERSHIP_SALES", saved.sales],
    ] as const)
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
  }

  // 3. A failed verification: a durable hold receipt, nobody created.
  const tampered = await guest("worker-unverified");
  const failed = await deliver(tampered, { ...expanded(tampered), amount_total: 1 });
  assert.deepEqual(failed.outcome, { status: "skipped", reason: "checkout-buyer-unverified" });
  assert.deepEqual(failed.held, ["checkout-buyer-unverified"]);
  assert.equal(announced.has(tampered.sessionId), false);
  assert.equal((await usersFor(tampered.email)).length, 0);
});

/** Inngest within one run: a finished step returns its recorded result on retry. */
function memoisedSteps() {
  const done = new Map<string, unknown>();
  const announcements: string[] = [];
  return {
    announcements,
    steps: {
      run: async (name: string, work: () => Promise<unknown>) => {
        if (done.has(name)) return done.get(name);
        const result = await work();
        done.set(name, result);
        return result;
      },
      sendAnnouncement: async ({ sessionId }: { sessionId: string }) => {
        if (done.has("announce new subscription")) return;
        announcements.push(sessionId);
        done.set("announce new subscription", true);
      },
    },
  };
}

void test("worker (Sol r2 pay, unverified): delivery interrupted after the announcement receipt still sends the welcome on retry, once", async () => {
  const buyer = await guest("welcome-retry");
  const sends: string[] = [];
  let failNext = true;
  const flakyWelcome: typeof welcomeAnnouncedSignup = (delivered, step) =>
    welcomeAnnouncedSignup(delivered, step, async (userId) => {
      sends.push(userId);
      if (failNext) {
        failNext = false;
        throw new Error("Postmark timed out");
      }
      return "sent";
    });
  const attempt = (run: ReturnType<typeof memoisedSteps>, runId: string) =>
    deliver(buyer, expanded(buyer), {
      run: run.steps.run,
      announce: checkoutAnnouncer(run.steps, runId, flakyWelcome),
    });
  const run = memoisedSteps();
  // Attempt 1: rows, reconcile and the announcement receipt commit, then the welcome step fails.
  await assert.rejects(attempt(run, `run-${buyer.sessionId}`), /Postmark/);
  assert.equal(await hasCheckoutReceipt("announcement", buyer.sessionId), true);
  // Attempt 2 (Inngest's retry of the same run): only the welcome runs again.
  const retried = await attempt(run, `run-${buyer.sessionId}`);
  assert.deepEqual(retried.held, []);
  assert.ok("subscriptionId" in retried.outcome);
  const [user] = await usersFor(buyer.email);
  const userId = String(user?.["id"]);
  assert.deepEqual(sends, [userId, userId]);
  assert.deepEqual(run.announcements, [buyer.sessionId]);
  // A later run for the same session (a replayed webhook) announces and welcomes nothing.
  const later = memoisedSteps();
  const replay = await attempt(later, `run-later-${buyer.sessionId}`);
  assert.deepEqual(replay.held, []);
  assert.deepEqual(sends, [userId, userId]);
  assert.deepEqual(later.announcements, []);
  assert.equal((await usersFor(buyer.email)).length, 1);
});

/** Every console.error line while `work` runs: alerts are fixed `alert=` lines. */
async function alertsDuring<T>(work: () => Promise<T>) {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  try {
    return { result: await work(), lines };
  } finally {
    console.error = original;
  }
}
const alertCodes = (lines: readonly string[]) =>
  lines.flatMap((line) => /^\[egghead-subscriptions\] alert=([a-z-]+) /.exec(line)?.[1] ?? []);

void test("r3 p4: a redelivery of the fulfilling session returns the same rows: no park, alarm or receipt", async () => {
  const buyer = await guest("r3-redelivery");
  const live = {
    ...deps(),
    existingUserHasMembership: fulfilment.runtimeNativeFulfillmentDeps().existingUserHasMembership,
  };
  const first = await deliver(buyer, expanded(buyer), { deps: live, realAlarm: true });
  assert.deepEqual(first.held, []);
  const [user] = await usersFor(buyer.email);
  const userId = String(user?.["id"]);
  // The pre-lock check would see this session's own seat now.
  assert.equal(await live.existingUserHasMembership(userId), true);
  const direct = await alertsDuring(() => fulfil(buyer, live));
  assert.equal(direct.result.userId, userId);
  const again = await alertsDuring(() =>
    deliver(buyer, expanded(buyer), { deps: live, realAlarm: true }),
  );
  assert.deepEqual(again.result.held, []);
  assert.ok("subscriptionId" in again.result.outcome);
  assert.deepEqual(alertCodes([...direct.lines, ...again.lines]), []);
  assert.equal(await hasCheckoutReceipt("access-alarm", buyer.sessionId), false);
  assert.equal(await hasCheckoutReceipt("held", buyer.subscriptionId), false);
  assert.equal((await state(buyer))?.["state"], "fulfilled");
  assert.equal((await usersFor(buyer.email)).length, 1);
  assert.equal((await subscriptionsFor(userId)).length, 1);
});

void test("r3 p6: suppression or the erasure sentinel found inside the transaction parks the bound intent", async () => {
  const suppressed = await guest("r3-suppressed-late");
  await rejectsWith(
    fulfil(suppressed, { ...deps(), isSuppressed: async () => true }),
    "signup-park-rails",
  );
  assert.equal((await state(suppressed))?.["state"], "parked");
  assert.equal((await usersFor(suppressed.email)).length, 0);
  const sentinel = await guest("r3-sentinel");
  await rejectsWith(
    fulfil(sentinel, { ...deps(), newUserId: () => ERASURE_SENTINEL_USER_ID }),
    "signup-park-rails",
  );
  assert.equal((await state(sentinel))?.["state"], "parked");
  assert.equal((await usersFor(sentinel.email)).length, 0);
});

void test("r3 p7: a redelivered park keeps the first park's 30-day expiry", async () => {
  const buyer = await guest("r3-park-expiry");
  const railsUserId = parseRailsUserId(railsId());
  assert.ok(railsUserId);
  const rails = (at: Date) => ({
    ...deps({ hits: [{ railsUserId, hasLiveRailsSubscription: true }] }),
    now: () => at,
  });
  const parkedAt = new Date("2026-12-15T12:00:00.000Z");
  await rejectsWith(fulfil(buyer, rails(parkedAt)), "signup-park-rails");
  const expiry = async () =>
    (
      await rows("SELECT expiresAt FROM egghead_NativeSignupIntent WHERE identityHmac = ?", [
        buyer.identityHmac,
      ])
    )[0]?.["expiresAt"];
  const first = await expiry();
  await rejectsWith(
    fulfil(buyer, rails(new Date("2026-12-17T12:00:00.000Z"))),
    "signup-park-rails",
  );
  assert.deepEqual(await expiry(), first);
  assert.equal((await state(buyer))?.["state"], "parked");
});

void test("r3 (unverified): a bound park and an unverified buyer each leave one access alarm and receipt, value-free", async () => {
  const railsUserId = parseRailsUserId(railsId());
  assert.ok(railsUserId);
  const parked = await guest("r3-alarm-park");
  const park = await alertsDuring(() =>
    deliver(parked, expanded(parked), {
      deps: deps({ hits: [{ railsUserId, hasLiveRailsSubscription: true }] }),
      realAlarm: true,
    }),
  );
  assert.deepEqual(park.result.outcome, { status: "skipped", reason: "signup-park-rails" });
  assert.deepEqual(alertCodes(park.lines), ["signup-parked", "paid-checkout-without-access"]);
  assert.equal(await hasCheckoutReceipt("access-alarm", parked.sessionId), true);
  // The park also holds its subscription, so its own billing events go quiet.
  assert.equal(await hasCheckoutReceipt("held", parked.subscriptionId), true);
  assert.equal((await state(parked))?.["state"], "parked");
  const unverified = await guest("r3-alarm-unverified");
  const held = await alertsDuring(() =>
    deliver(unverified, { ...expanded(unverified), amount_total: 1 }, { realAlarm: true }),
  );
  assert.deepEqual(held.result.outcome, {
    status: "skipped",
    reason: "checkout-buyer-unverified",
  });
  assert.deepEqual(alertCodes(held.lines), ["paid-checkout-without-access"]);
  assert.equal(await hasCheckoutReceipt("access-alarm", unverified.sessionId), true);
  // Every hold code holds the same way, not only a park.
  assert.equal(await hasCheckoutReceipt("held", unverified.subscriptionId), true);
  // An unverified buyer changes no intent.
  assert.notEqual((await state(unverified))?.["state"], "parked");
  // Value-free: no address or customer id on any line, and no session id on an
  // alarm line. (Main's existing skip log names the Stripe event, which this
  // fixture derives from the session id.)
  const lines = [...park.lines, ...held.lines];
  for (const line of lines)
    for (const value of [parked.email, unverified.email, parked.customerId, unverified.customerId])
      assert.equal(line.includes(value), false, "no buyer address or customer on any line");
  for (const line of lines.filter((entry) => alertCodes([entry]).length > 0))
    for (const value of [parked.sessionId, unverified.sessionId])
      assert.equal(line.includes(value), false, "alarm lines carry only the support reference");
  // A second delivery of each adds no second alarm.
  const repeat = await alertsDuring(() =>
    deliver(unverified, { ...expanded(unverified), amount_total: 1 }, { realAlarm: true }),
  );
  assert.deepEqual(alertCodes(repeat.lines), []);
});

void test("r3 (unverified): the worker path with Rails unreachable: fulfils on CB reads, parks on a missing index, and never calls out", async () => {
  const { mysqlSignupRouteReaders } = await import("../apps/web/src/signup/signup-route");
  const { getMembershipSqlClient } = await import("../apps/web/src/subscriptions/database");
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    calls.push(input instanceof Request ? input.url : String(input));
    throw new Error("Rails is unreachable in this test");
  };
  try {
    // The suite's CB-only readers: a paid guest gets access.
    const fresh = await guest("r3-rails-down");
    const done = await deliver(fresh, expanded(fresh), { realAlarm: true });
    assert.deepEqual(done.held, []);
    assert.ok("subscriptionId" in done.outcome);
    assert.equal((await state(fresh))?.["state"], "fulfilled");
    assert.equal(await hasCheckoutReceipt("held", fresh.subscriptionId), false);
    // The production readers, on a database with no legacy index: the route
    // degrades to Rails (index unavailable) and parks, without a network call.
    const degraded = await guest("r3-rails-down-index");
    const parked = await deliver(degraded, expanded(degraded), {
      deps: { ...deps(), routeReaders: mysqlSignupRouteReaders(getMembershipSqlClient()) },
      realAlarm: true,
    });
    assert.deepEqual(parked.outcome, { status: "skipped", reason: "signup-park-rails" });
    assert.equal((await state(degraded))?.["state"], "parked");
    assert.equal(await hasCheckoutReceipt("access-alarm", degraded.sessionId), true);
    assert.equal(await hasCheckoutReceipt("held", degraded.subscriptionId), true);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(calls, []);
});

void test("r4 p6: a redelivery after the buyer changed their email is still the same delivery", async () => {
  const buyer = await guest("r4-email-change");
  const first = await deliver(buyer, expanded(buyer), { realAlarm: true });
  assert.deepEqual(first.held, []);
  const [user] = await usersFor(buyer.email);
  const userId = String(user?.["id"]);
  await pool.query("UPDATE egghead_User SET email = ? WHERE id = ?", [
    `changed-${buyer.email}`,
    userId,
  ]);
  const again = await alertsDuring(() => deliver(buyer, expanded(buyer), { realAlarm: true }));
  assert.deepEqual(again.result.held, []);
  assert.ok("subscriptionId" in again.result.outcome);
  assert.deepEqual(alertCodes(again.lines), []);
  assert.equal(await hasCheckoutReceipt("access-alarm", buyer.sessionId), false);
  assert.equal((await usersFor(buyer.email)).length, 0);
  assert.equal((await subscriptionsFor(userId)).length, 1);
  assert.equal((await state(buyer))?.["state"], "fulfilled");
  // Directly too: the same rows, on the same user.
  assert.equal((await fulfil(buyer)).userId, userId);
});

void test("r4 (unverified): every Rails route parks the paid guest with no user, customer or seat", async () => {
  const one = parseRailsUserId(railsId());
  const two = parseRailsUserId(railsId());
  assert.ok(one && two);
  const base = deps();
  const routes: readonly [string, Partial<SignupRouteReaders>][] = [
    ["suppressed", { isSuppressed: async () => true }],
    ["former_address", { isFormerAddress: async () => true }],
    [
      "index_unavailable",
      { legacyIndex: { ...base.routeReaders.legacyIndex, newestCompletedRun: async () => null } },
    ],
    [
      "ambiguous_index",
      {
        legacyIndex: {
          ...base.routeReaders.legacyIndex,
          lookup: async () => [
            { railsUserId: one, hasLiveRailsSubscription: false },
            { railsUserId: two, hasLiveRailsSubscription: false },
          ],
        },
      },
    ],
    [
      "live_rails_subscription",
      {
        legacyIndex: {
          ...base.routeReaders.legacyIndex,
          lookup: async () => [{ railsUserId: one, hasLiveRailsSubscription: true }],
        },
      },
    ],
    [
      "rails_id_already_linked",
      {
        legacyIndex: {
          ...base.routeReaders.legacyIndex,
          lookup: async () => [{ railsUserId: one, hasLiveRailsSubscription: false }],
        },
        railsIdHeldByOtherCbUser: async () => true,
      },
    ],
    // The same, once the member who has that Rails id was moved off the address.
    [
      "former_address",
      {
        legacyIndex: {
          ...base.routeReaders.legacyIndex,
          lookup: async () => [{ railsUserId: one, hasLiveRailsSubscription: false }],
        },
        railsIdHeldByOtherCbUser: async () => true,
        isFormerAddress: async () => true,
      },
    ],
  ];
  await mapInOrder(routes, async ([reason, readers]) => {
    const buyer = await guest(`r4-route-${reason}`);
    const { result: routed, lines } = await alertsDuring(() =>
      fulfilment
        .fulfillNativeSignupCheckout(signed(buyer), snapshot(buyer), expanded(buyer), {
          ...base,
          routeReaders: { ...base.routeReaders, ...readers },
        })
        .then(
          () => "fulfilled",
          (error: unknown) =>
            error instanceof SubscriptionDataError ? error.code : "unexpected error",
        ),
    );
    assert.equal(routed, "signup-park-rails", reason);
    // The park's own alert names the route reason (and nothing about the buyer).
    assert.ok(
      lines.some(
        (line) => line.includes("alert=signup-parked") && line.includes(`"reason":"${reason}"`),
      ),
      reason,
    );
    assert.equal((await state(buyer))?.["state"], "parked", reason);
    assert.equal((await usersFor(buyer.email)).length, 0, reason);
    assert.equal(
      (
        await rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [
          buyer.customerId,
        ])
      ).length,
      0,
      reason,
    );
    assert.equal(
      (
        await rows("SELECT id FROM egghead_MerchantSubscription WHERE identifier = ?", [
          buyer.subscriptionId,
        ])
      ).length,
      0,
      reason,
    );
  });
});

// PR 172 H3: egghead_User.email compares under utf8mb4_0900_ai_ci, so each of
// these stored addresses is "equal" to the payer's in SQL, yet belongs to
// someone else.
const { mysqlSignupRouteReaders } = await import("../apps/web/src/signup/signup-route");
const { existingUserId } = await import("../apps/web/src/signup/signin-link");
const { getMembershipSqlClient } = await import("../apps/web/src/subscriptions/database");
const FOLDED = {
  accent: (email: string) => email.replace("jose", "jos\u00e9"),
  "sharp s": (email: string) => email.replace("strasse", "stra\u00dfe"),
  "full-width": (email: string) => email.replace("jose", "\uff4a\uff4f\uff53\uff45"),
  "IDN domain": (email: string) => email.replace("@example.invalid", "@ex\u00e4mple.invalid"),
} as const;
const exactUsers = (email: string) =>
  rows("SELECT id FROM egghead_User WHERE email = ? COLLATE utf8mb4_bin", [email]);
/** The production route reads, on the membership writer and its allowlist. */
function liveRouteDeps() {
  const base = deps();
  return {
    ...base,
    routeReaders: {
      ...mysqlSignupRouteReaders(getMembershipSqlClient()),
      isSuppressed: async () => false,
      legacyIndex: base.routeReaders.legacyIndex,
    },
  };
}

void test("PR 172 H3: an account whose address only folds onto the payer's is someone else: no sign-in link, no seat, a hold", async () => {
  await mapInOrder(Object.entries(FOLDED), async ([label, fold]) => {
    const buyer = await guest("jose-strasse");
    const stored = fold(buyer.email);
    assert.notEqual(stored, buyer.email, label);
    const otherId = `${RUN}-folded-${++sequence}`;
    const otherRailsId = railsId();
    await pool.query(
      "INSERT INTO egghead_User (id, email, fields) VALUES (?, ?, JSON_OBJECT('legacyRailsUserId', ?))",
      [otherId, stored, otherRailsId],
    );
    // The column's collation does fold it onto the payer's address.
    assert.deepEqual(
      (await rows("SELECT id FROM egghead_User WHERE email = ?", [buyer.email])).map(
        (row) => row["id"],
      ),
      [otherId],
      label,
    );
    const readers = liveRouteDeps().routeReaders;
    assert.equal(await readers.isFormerAddress(buyer.email), false, label);
    assert.equal(await readers.cbUserExists(buyer.email), false, label);
    assert.equal(
      await readers.railsIdHeldByOtherCbUser(parseRailsUserId(otherRailsId), buyer.email),
      true,
      label,
    );
    assert.equal(await existingUserId(pool, buyer.email), null, label);
    await rejectsWith(fulfil(buyer, liveRouteDeps()), "checkout-buyer-unverified");
    assert.equal((await exactUsers(buyer.email)).length, 0, label);
    assert.equal(
      (
        await rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [
          buyer.customerId,
        ])
      ).length,
      0,
      label,
    );
    assert.equal(
      (await rows("SELECT id FROM egghead_Entitlement WHERE userId = ?", [otherId])).length,
      0,
      label,
    );
    assert.equal((await state(buyer))?.["state"], "session_open", label);
  });
});

/** Until fulfilment's locking read of this intent is on the server and
 * blocked. A unique-key lock waits in the optimizer's statistics phase, before
 * InnoDB reports a lock wait, so the process list is the signal.
 */
async function untilIntentLockWait(
  intentId: string,
  deadline = Date.now() + 10_000,
): Promise<void> {
  const waiting = await rows(
    "SELECT id FROM information_schema.processlist WHERE info LIKE ? AND info LIKE '%for update'",
    [`%egghead_NativeSignupIntent%${intentId}%`],
  );
  if (waiting.length > 0) return;
  if (Date.now() > deadline) throw new Error("Fulfilment never reached the intent lock");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return untilIntentLockWait(intentId, deadline);
}

void test("PR 172 H3: a folded account created after the pre-lock reads is still refused under the lock", async () => {
  const buyer = await guest("jose-lock");
  const otherId = `${RUN}-folded-lock-${++sequence}`;
  const blocker = await pool.getConnection();
  try {
    await blocker.query("START TRANSACTION");
    await blocker.query(
      "SELECT intentId FROM egghead_NativeSignupIntent WHERE intentId = ? FOR UPDATE",
      [buyer.intentId],
    );
    const held = rejectsWith(fulfil(buyer, liveRouteDeps()), "checkout-buyer-unverified");
    // The pre-lock route and user reads have run and saw no account.
    await untilIntentLockWait(buyer.intentId);
    await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
      otherId,
      buyer.email.replace("jose", "jos\u00e9"),
    ]);
    await blocker.query("COMMIT");
    await held;
  } finally {
    blocker.release();
  }
  assert.equal((await exactUsers(buyer.email)).length, 0);
  assert.equal(
    (await rows("SELECT id FROM egghead_Entitlement WHERE userId = ?", [otherId])).length,
    0,
  );
  assert.equal(
    (await rows("SELECT id FROM egghead_OrganizationMembership WHERE userId = ?", [otherId]))
      .length,
    0,
  );
});

void test("PR 172 H3: a case-only difference is the same address, and that account gets the seat", async () => {
  const buyer = await guest("jose-case");
  const userId = `${RUN}-case-${++sequence}`;
  await pool.query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
    userId,
    buyer.email.toUpperCase(),
  ]);
  assert.equal(await liveRouteDeps().routeReaders.cbUserExists(buyer.email), true);
  assert.equal(await existingUserId(pool, buyer.email), userId);
  const result = await fulfil(buyer, liveRouteDeps());
  assert.equal(result.userId, userId);
  assert.equal((await subscriptionsFor(userId)).length, 1);
});

void test("PR 172 H3: a non-ASCII payer is held, even with an intent started for that very address", async () => {
  await mapInOrder(Object.entries(FOLDED), async ([label, fold]) => {
    const buyer = await guest(
      "jose-strasse",
      fold(`${RUN}-jose-strasse-${sequence + 1}@example.invalid`),
    );
    assert.equal(/^[\x21-\x7e]+$/.test(buyer.email), false, label);
    await rejectsWith(fulfil(buyer, liveRouteDeps()), "checkout-buyer-unverified");
    assert.equal((await exactUsers(buyer.email)).length, 0, label);
    assert.equal(
      (
        await rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [
          buyer.customerId,
        ])
      ).length,
      0,
      label,
    );
    assert.equal((await state(buyer))?.["state"], "session_open", label);
  });
});

void test("PR 172 fix r1: a payer whose Stripe address is non-ASCII only before lowercasing is held", async () => {
  await mapInOrder(
    [
      ["Kelvin sign", "\u212A"],
      ["dotted capital I", "\u0130"],
    ] as const,
    async ([label, letter]) => {
      // The intent was started for the lowercased address; Stripe reports the typed one.
      const n = ++sequence;
      const lower = `${letter === "\u212A" ? "k" : "i"}${RUN}-typed-${n}@example.invalid`;
      const buyer = await guest("typed", lower);
      const typed = `${letter}${lower.slice(1)}`;
      assert.notEqual(typed, buyer.email, label);
      const session = expanded(buyer);
      await rejectsWith(
        fulfil(buyer, liveRouteDeps(), {
          ...session,
          customer: { ...session.customer, email: typed },
        }),
        "checkout-buyer-unverified",
      );
      assert.equal((await exactUsers(buyer.email)).length, 0, label);
      assert.equal(
        (
          await rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [
            buyer.customerId,
          ])
        ).length,
        0,
        label,
      );
      assert.equal((await state(buyer))?.["state"], "session_open", label);
    },
  );
});

// M7: a start whose route read saw no account, racing a fulfilment that
// commits before the start takes the intent lock.
const { planSignupStartEmail } = await import("../apps/web/src/signup/native-signup-start");
const { continueSignupCheckout } = await import("../apps/web/src/signup/native-signup-checkout");

function racingStart(
  buyer: Pick<Guest, "email">,
  between: () => Promise<void>,
  readers: SignupRouteReaders = liveRouteDeps().routeReaders,
  team?: { interval: "annual"; quantity: number },
  /** What Stripe says about an open order's session. */
  sessionPaid: (sessionId: string) => Promise<boolean> = async () => false,
  /** False once this site is egghead.io. */
  classicSells = true,
) {
  const minted: string[] = [];
  const plan = planSignupStartEmail(
    {
      emailNormalized: buyer.email,
      plan: null,
      origin: "https://egghead.example",
      ...(team ? { team } : {}),
    },
    {
      route: async (email) => {
        const route = await resolvePaidSignupRouteForTest(email, readers);
        // The start has its route; fulfilment now runs and commits.
        await between();
        return route;
      },
      blockedReturn: async () => null,
      intentStoreReady: async () => true,
      identityHmac: signupIdentityHmac,
      hasHeldPayment: (identityHmac) =>
        hasHeldPayment(getMembershipSqlClient(), identityHmac, sessionPaid),
      classicSells: () => classicSells,
      reserveSend: async () => true,
      allowEmail: async () => true,
      emailSent: async () => {},
      giveBackEmail: async () => {},
      liftHold: async () => async () => {},
      firstRequest: async () => true,
      issueCheckoutLink: (input) => store.issueSignupCheckoutLink(writer, input),
      existingUserId: (email) => existingUserId(pool, email),
      issueSignInLink: async ({ userId }) => {
        minted.push(userId);
        return "s".repeat(43);
      },
      signInOrigin: async () => "https://egghead.example",
      now: () => new Date(),
    },
  );
  return { plan, minted };
}
const { resolvePaidSignupRoute } = await import("../apps/web/src/signup/signup-route");
const resolvePaidSignupRouteForTest = (email: string, readers: SignupRouteReaders) =>
  resolvePaidSignupRoute({ emailNormalized: email, now: Date.now() }, readers);
async function intentRow(buyer: Guest) {
  const [row] = await rows(
    "SELECT intentId, state, userId, sessionId FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
    [buyer.identityHmac],
  );
  return row;
}

void test("M7: a start that read no account before fulfilment committed leaves the paid intent bound; a redelivery replays", async () => {
  const buyer = await guest("m7");
  const first: { value?: Awaited<ReturnType<typeof fulfil>> } = {};
  const start = racingStart(buyer, async () => {
    first.value = await fulfil(buyer, liveRouteDeps());
  });
  const planned = await start.plan;
  const fulfilled = first.value;
  assert.ok(fulfilled);
  // The route the start read was "no account"; it still sends a sign-in link
  // to the account fulfilment just made, never a checkout link.
  assert.equal(planned?.kind, "sign_in");
  assert.deepEqual(start.minted, [fulfilled.userId]);
  // The intent keeps its id, state, account and paid session.
  assert.deepEqual(await intentRow(buyer), {
    intentId: buyer.intentId,
    state: "fulfilled",
    userId: fulfilled.userId,
    sessionId: buyer.sessionId,
  });
  assert.equal(
    (
      await rows(
        // The paid click leaves its two-minute mark; no new link beside it.
        "SELECT identifier FROM egghead_VerificationToken WHERE identifier = ? AND token NOT LIKE 'used:%'",
        [`signup-checkout:${buyer.identityHmac}`],
      )
    ).length,
    0,
  );
  // A redelivery of the original session replays: same rows, nothing new.
  assert.deepEqual(await fulfil(buyer, liveRouteDeps()), fulfilled);
  assert.equal((await exactUsers(buyer.email)).length, 1);
  assert.equal((await subscriptionsFor(fulfilled.userId)).length, 1);
});

void test("M7: the same race under the intent lock: the start waits behind fulfilment, then leaves its row alone", async () => {
  const buyer = await guest("m7-lock");
  const box: { start?: ReturnType<typeof racingStart> } = {};
  const d = {
    ...liveRouteDeps(),
    // Inside fulfilment's transaction, holding the intent lock with the new
    // account uncommitted: a start reads its route (no account) and queues
    // on the same intent row. Fulfilment then commits.
    isSuppressed: async () => {
      box.start = racingStart(buyer, async () => {});
      await untilIdentityLockWait(buyer.identityHmac);
      return false;
    },
  };
  const fulfilled = await fulfil(buyer, d);
  assert.ok(box.start);
  assert.equal((await box.start.plan)?.kind, "sign_in");
  assert.deepEqual(box.start.minted, [fulfilled.userId]);
  assert.deepEqual(await intentRow(buyer), {
    intentId: buyer.intentId,
    state: "fulfilled",
    userId: fulfilled.userId,
    sessionId: buyer.sessionId,
  });
  assert.deepEqual(await fulfil(buyer, liveRouteDeps()), fulfilled);
});

/** Until a start's issue is blocked on this identity's intent row. */
async function untilIdentityLockWait(
  identityHmac: string,
  deadline = Date.now() + 10_000,
): Promise<void> {
  const waiting = await rows(
    "SELECT id FROM information_schema.processlist WHERE info LIKE ? AND info LIKE '%for update'",
    [`%egghead_NativeSignupIntent%${identityHmac}%`],
  );
  if (waiting.length > 0) return;
  if (Date.now() > deadline) throw new Error("The start never reached the intent lock");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return untilIdentityLockWait(identityHmac, deadline);
}

void test("M7: a fulfilled intent whose account moved to another address is kept too; the start gets no link to buy", async () => {
  const buyer = await guest("m7-moved");
  const fulfilled = await fulfil(buyer, liveRouteDeps());
  await pool.query("UPDATE egghead_User SET email = ? WHERE id = ?", [
    `${RUN}-m7-moved-elsewhere-${++sequence}@example.invalid`,
    fulfilled.userId,
  ]);
  const start = racingStart(buyer, async () => {});
  assert.equal((await start.plan)?.kind, "checkout_help");
  assert.deepEqual(start.minted, []);
  assert.equal((await intentRow(buyer))?.["intentId"], buyer.intentId);
  assert.deepEqual(await fulfil(buyer, liveRouteDeps()), fulfilled);
});

void test("a buyer whose paid signup was parked for Rails is told it arrived, never sent to pay again", async () => {
  const buyer = await guest("held-rails");
  const railsUserId = parseRailsUserId(railsId());
  assert.ok(railsUserId);
  const live = deps({ hits: [{ railsUserId, hasLiveRailsSubscription: true }] });
  const start = (complete = false) =>
    racingStart(
      buyer,
      async () => {},
      live.routeReaders,
      undefined,
      async (sessionId) => {
        assert.equal(sessionId, buyer.sessionId);
        return complete;
      },
    ).plan.then((result) => result?.kind);
  assert.equal(await start(), "rails_checkout");
  // Paid, and not delivered yet.
  assert.equal(await start(true), "payment_received");
  await rejectsWith(fulfil(buyer, live), "signup-park-rails");
  assert.equal(await start(), "payment_received");
  // A parked team order is held too, though nothing in production parks one
  // yet. A finished or unpaid one isn't.
  const states = [
    ["pay_parked", "payment_received"],
    ["pay_open", "rails_checkout"],
    ["pay_expired", "rails_checkout"],
    ["session_open", "rails_checkout"],
  ] as const;
  await mapInOrder(states, async ([held, kind]) => {
    await pool.query("UPDATE egghead_NativeSignupIntent SET state = ? WHERE identityHmac = ?", [
      held,
      buyer.identityHmac,
    ]);
    assert.equal(await start(), kind, held);
  });
});

void test("a parked order closed after its refund frees the address, and a late delivery gives no access", async () => {
  const buyer = await guest("held-closed");
  const railsUserId = parseRailsUserId(railsId());
  assert.ok(railsUserId);
  const live = deps({ hits: [{ railsUserId, hasLiveRailsSubscription: true }] });
  await rejectsWith(fulfil(buyer, live), "signup-park-rails");
  assert.equal((await state(buyer))?.["state"], "parked");
  const connection = await pool.getConnection();
  try {
    const { metadata, amount_total: amount } = expanded(buyer);
    const closed = await closeAfterRefund(connection, signupIdentityHmac, {
      email: buyer.email,
      metadata,
      amount,
      sessionId: buyer.sessionId,
    });
    assert.equal(closed.alreadyClosed, false);
  } finally {
    connection.release();
  }
  assert.equal(await state(buyer), undefined);
  // Even once nothing else would stop it, the old session finds no order.
  await rejectsWith(fulfil(buyer), "checkout-buyer-unverified");
  assert.deepEqual(await usersFor(buyer.email), []);
  assert.equal(await state(buyer), undefined);
  const again = await store.issueSignupCheckoutLink(writer, {
    identityHmac: buyer.identityHmac,
    emailNormalized: buyer.email,
    now: new Date(),
  });
  assert.equal(again.kind, "issued");
  // Once they have started again, the old payment still can't lock the address.
  const started = await state(buyer);
  assert.ok(started);
  await rejectsWith(fulfil(buyer), "checkout-buyer-unverified");
  await rejectsWith(fulfil(buyer, live), "checkout-buyer-unverified");
  assert.deepEqual(await state(buyer), started);
  assert.deepEqual(await usersFor(buyer.email), []);
});

void test("a held payment wins over a former address, for an individual and a team", async () => {
  const buyer = await guest("held-former");
  const team = { interval: "annual", quantity: 5 } as const;
  const starts = async () => [
    (await racingStart(buyer, async () => {}).plan)?.kind,
    (await racingStart(buyer, async () => {}, undefined, team).plan)?.kind,
  ];
  // The member is moved off this address while its checkout is open.
  await pool.query(
    "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES (?, ?, ?, ?, 'done')",
    [randomUUID(), randomUUID(), buyer.identityHmac, "e".repeat(64)],
  );
  assert.deepEqual(await resolvePaidSignupRouteForTest(buyer.email, liveRouteDeps().routeReaders), {
    kind: "rails",
    reason: "former_address",
  });
  // Their membership is here, so they aren't sent to buy on the existing site.
  assert.deepEqual(await starts(), ["checkout_help", "team_support"]);
  // The payment lands, and is parked because of the move.
  await rejectsWith(fulfil(buyer, liveRouteDeps()), "signup-park-rails");
  assert.equal((await state(buyer))?.["state"], "parked");
  assert.deepEqual(await starts(), ["payment_received", "payment_received"]);
  // A parked team order wins too.
  await pool.query(
    "UPDATE egghead_NativeSignupIntent SET state = 'pay_parked' WHERE identityHmac = ?",
    [buyer.identityHmac],
  );
  assert.deepEqual(await starts(), ["payment_received", "payment_received"]);
});

/** Why native sign-up can't take an address, and the email it gets after the
 * switch when nothing has been paid. */
const HELD_ROUTES: readonly (readonly [string, Parameters<typeof deps>[0], string])[] = [
  ["ambiguous_index", { hits: twoRailsIds() }, "checkout_help"],
  ["live_rails_subscription", { hits: twoRailsIds(true).slice(0, 1) }, "checkout_help"],
  ["index_unavailable", { completedAt: 0 }, "checkout_unavailable"],
];
function twoRailsIds(hasLiveRailsSubscription = false) {
  return [railsId(), railsId()].map((id) => {
    const railsUserId = parseRailsUserId(id);
    assert.ok(railsUserId);
    return { railsUserId, hasLiveRailsSubscription };
  });
}
const setState = (buyer: Guest, value: string) =>
  pool.query("UPDATE egghead_NativeSignupIntent SET state = ? WHERE identityHmac = ?", [
    value,
    buyer.identityHmac,
  ]);

const unasked = async () => assert.fail("asked Stripe about an order with no open checkout");

void test("after the switch, neither checkout email goes to a buyer whose payment we know of, or can't rule out", async () => {
  await mapInOrder(HELD_ROUTES, async ([reason, options, email]) => {
    const buyer = await guest("held-email");
    const { routeReaders } = deps(options);
    assert.deepEqual(await resolvePaidSignupRouteForTest(buyer.email, routeReaders), {
      kind: "rails",
      reason,
    });
    const start = (sessionPaid: () => Promise<boolean>) =>
      racingStart(buyer, async () => {}, routeReaders, undefined, sessionPaid, false).plan.then(
        (result) => result?.kind,
      );
    // On record as paid: Stripe has nothing to add.
    await mapInOrder(["parked", "paid_pending", "pay_parked"], async (paid) => {
      await setState(buyer, paid);
      assert.equal(await start(unasked), "payment_received", `${reason} ${paid}`);
    });
    // A checkout an earlier link opened: Stripe says whether it was paid. No
    // answer sends nothing.
    await mapInOrder(["session_open", "pay_open"], async (open) => {
      await setState(buyer, open);
      assert.equal(await start(async () => true), "payment_received", `${reason} ${open}`);
      assert.equal(await start(async () => false), email, `${reason} ${open}`);
      await assert.rejects(
        start(async () => {
          throw new Error("Stripe didn't answer");
        }),
        /Stripe didn't answer/,
      );
    });
    // Nobody has been sent to pay yet, or the order is over.
    await mapInOrder(["started", "opening", "pay_opening", "pay_expired"], async (unpaid) => {
      await setState(buyer, unpaid);
      assert.equal(await start(unasked), email, `${reason} ${unpaid}`);
    });
  });
});

/** The checkout link's click, with everything but Stripe and the mail real. */
async function clickAfter(
  buyer: Guest,
  sessionPaid: () => Promise<boolean>,
  beforeRestart: () => Promise<void> = async () => {},
) {
  const link = await store.issueSignupCheckoutLink(writer, {
    identityHmac: buyer.identityHmac,
    emailNormalized: buyer.email,
    now: new Date(),
  });
  assert.ok(link.kind === "issued");
  const { routeReaders } = deps(HELD_ROUTES[0]?.[1]);
  const emails: (string | undefined)[] = [];
  const outcome = await continueSignupCheckout(
    {
      linkToken: link.linkToken,
      selection: {
        priceId: `${PRO_PRODUCT}-monthly`,
        quotedCents: "2500",
        plan: "monthly",
        origin: "https://egghead.example",
        country: "US",
      },
    },
    {
      lostOffer: (token, now) => store.quotedLinkLostOffer(writer, String(token), now),
      settleTeam: async () => "proceed",
      claim: (linkToken, now) => store.claimSignupCheckoutLink(writer, { linkToken, now }),
      repeat: async () => assert.fail("repeated"),
      takeForReissue: async () => assert.fail("reissued"),
      reissue: async () => assert.fail("reissued"),
      route: (email) => resolvePaidSignupRouteForTest(email, routeReaders),
      restart: async ({ emailNormalized }) => {
        assert.equal(emailNormalized, buyer.email);
        await beforeRestart();
        const start = racingStart(
          buyer,
          async () => {},
          routeReaders,
          undefined,
          sessionPaid,
          false,
        );
        emails.push((await start.plan)?.kind);
      },
      // The email says this request wasn't charged, so it never opens a checkout.
      open: async () => assert.fail("opened a checkout"),
      now: () => new Date(),
    },
  );
  assert.deepEqual(outcome, { kind: "check_email" });
  return emails;
}

void test("a click that can't go on opens no checkout, and still asks about the one an earlier link opened", async () => {
  // The first link: nothing was ever opened for this buyer.
  const fresh = await guest("click-fresh");
  await setState(fresh, "started");
  assert.deepEqual(await clickAfter(fresh, unasked), ["checkout_help"]);
  const buyer = await guest("click-earlier");
  assert.deepEqual(await clickAfter(buyer, async () => false), ["checkout_help"]);
  // The earlier checkout stays on record, so its payment is still delivered or held.
  assert.deepEqual(
    [(await intentRow(buyer))?.["state"], (await intentRow(buyer))?.["sessionId"]],
    ["session_open", buyer.sessionId],
  );
  assert.deepEqual(await clickAfter(buyer, async () => true), ["payment_received"]);
  // Its payment is recorded between this click and its email.
  const late = await guest("click-late");
  assert.deepEqual(
    await clickAfter(
      late,
      async () => false,
      async () => void (await setState(late, "parked")),
    ),
    ["payment_received"],
  );
});

void test("two starts at once: a payment for one that lands after the other read its route is still seen", async () => {
  await mapInOrder(HELD_ROUTES, async ([reason, options, email]) => {
    const { routeReaders } = deps(options);
    const second = async (paid: boolean) => {
      const buyer = await guest("two-starts");
      let complete = false;
      const start = racingStart(
        buyer,
        async () => {
          // The other start's link: its checkout, already open, is paid now.
          complete = paid;
        },
        routeReaders,
        undefined,
        async (sessionId) => {
          assert.equal(sessionId, buyer.sessionId);
          return complete;
        },
        false,
      );
      return (await start.plan)?.kind;
    };
    assert.equal(await second(true), "payment_received", reason);
    assert.equal(await second(false), email, reason);
  });
});

void test("legacy guest delivery cannot grant or park a versioned payment", async () => {
  const buyer = await guest("payment-lock");
  await pool.query(
    "UPDATE egghead_NativeSignupIntent SET state = 'pay_open' WHERE identityHmac = ?",
    [buyer.identityHmac],
  );
  await rejectsWith(fulfil(buyer), "checkout-buyer-unverified");
  assert.equal((await state(buyer))?.["state"], "pay_open");
  assert.equal((await usersFor(buyer.email)).length, 0);
});

const { paidTeam, testQuote } = await import("./team-checkout-fixture");
const { closeAfterRefund } = await import("./refunded-order-fixture");
const { fulfillTeamCheckout } = await import("../apps/web/src/subscriptions/team-checkout-store");
const { teamCheckoutReady } = await import("../apps/web/src/subscriptions/team-checkout-readback");
const { recordHeldTeamOrder } = await import("../apps/web/src/subscriptions/team-hold");
const { ensurePersonalOrganization } =
  await import("../apps/web/src/subscriptions/personal-organization");
const { reservePaymentAttempt, advancePaymentAttempt } =
  await import("../apps/web/src/subscriptions/team-attempt-store");
const { getOwnedTeamSubscription } = await import("../apps/web/src/subscriptions/team");
const { hasCheckoutSeat } = await import("../apps/web/src/subscriptions/status");
const { createSubscriptionStore } = await import("../apps/web/src/subscriptions/store");
const teamStore = createSubscriptionStore(writer, Date.now, async () => true);

async function teamFixture(
  signedIn: boolean | "native",
  quantity = 5,
  interval: "monthly" | "quarterly" | "annual" = "annual",
) {
  const key = randomUUID();
  const email = `team-${key}@example.invalid`;
  const userId = "owner-" + key;
  const quote = testQuote(interval, quantity);
  const now = new Date();
  const identityHmac = await signupIdentityHmac(email);
  async function actor() {
    if (signedIn) {
      await pool.query(
        "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,?,UTC_TIMESTAMP(3))",
        [
          userId,
          email,
          JSON.stringify(signedIn === "native" ? {} : { legacyRailsUserId: railsId() }),
        ],
      );
      const { organization } = await ensurePersonalOrganization({ id: userId, email });
      return { kind: "signed" as const, userId, organizationId: organization.id };
    }
    const link = await store.issueSignupCheckoutLink(writer, {
      identityHmac,
      emailNormalized: email,
      now,
    });
    assert.equal(link.kind, "issued");
    return { kind: "guest" as const, linkToken: link.linkToken };
  }
  const buyer = await actor();
  const result = await reservePaymentAttempt(writer, {
    buyer,
    email,
    order: { kind: "team", quote },
    now,
  });
  assert.equal(result.kind, "create");
  const { attempt } = result;
  const order = paidTeam(
    quote,
    buyer.kind === "signed" ? { userId, organizationId: buyer.organizationId } : undefined,
    signedIn ? attempt.pin.id : attempt.intentId,
    email,
    key,
  );
  if (signedIn)
    await pool.query(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,status) VALUES (?,?,'it-preview',?,1)",
      ["mc-" + key, userId, order.customer.id],
    );
  const session = {
    attemptId: attempt.pin.id,
    orderKey: attempt.pin.orderKey,
    sessionId: order.session.id,
    status: "open" as const,
    paymentStatus: "unpaid" as const,
    quantity,
    totalCents: quote.totalCents,
    pinnedPrice: quote.pinnedPrice,
    mode: quote.mode,
    currency: quote.currency,
  };
  assert.equal(
    await advancePaymentAttempt(writer, attempt, { kind: "readback", session }, now),
    "pay_open",
  );
  const fulfill = () => fulfillTeamCheckout(order.signed, order.snapshot, order.expanded, deps());
  return {
    ...order,
    identityHmac,
    fulfill,
    email,
    ownership: { owner: "cb" as const, stripeCustomerId: order.customer.id },
  };
}

for (const signedIn of [true, false])
  for (const interval of ["annual", "quarterly", "monthly"] as const)
    for (const quantity of [2, 5, 100]) {
      void test(`paid team ${signedIn ? "signed" : "guest"} ${quantity} ${interval} commits only the owner seat`, async () => {
        const order = await teamFixture(signedIn, quantity, interval);
        const [result, duplicate] = await Promise.all([order.fulfill(), order.fulfill()]);
        assert.deepEqual(result, duplicate);
        const { subscriptionId, userId } = result;
        assert.equal(result.signup, signedIn ? undefined : "native");
        const [stored] = await rows("SELECT fields,status FROM egghead_Subscription WHERE id=?", [
          subscriptionId,
        ]);
        assert.equal(stored?.["status"], "incomplete");
        const fields = z
          .object({
            ownerId: z.string(),
            membershipKind: z.literal("team"),
            seats: z.number(),
            handover: z.never().optional(),
            teamCheckout: z.object({ quote: z.unknown() }),
            membershipState: z.object({
              assignments: z.tuple([z.object({ userId: z.string(), assignedAt: z.number() })]),
              revision: z.null(),
              reduction: z.null(),
              currentPeriodEnd: z.null(),
            }),
          })
          .parse(stored?.["fields"]);
        assert.equal(fields.ownerId, userId);
        assert.equal(fields.seats, quantity);
        assert.equal(fields.membershipState.assignments[0].userId, userId);
        assert.deepEqual(fields.teamCheckout.quote, order.quote);
        assert.deepEqual(await state({ identityHmac: order.identityHmac }), {
          state: "pay_fulfilled",
          userId,
          email: null,
          sessionId: order.session.id,
        });
        assert.equal(await hasCheckoutSeat(userId, subscriptionId, order.subscription.id), false);
        await teamStore.reconcile(order.snapshot, order.ownership);
        assert.equal(await hasCheckoutSeat(userId, subscriptionId, order.subscription.id), true);
        assert.equal(await teamCheckoutReady(userId, subscriptionId, order.subscription.id), true);
        const roster = await getOwnedTeamSubscription(userId);
        assert.equal(roster?.usedSeats, 1);
        assert.equal(roster?.availableSeats, quantity - 1);
        assert.equal(roster?.ownerHasSeat, true);
        assert.deepEqual(
          await rows("SELECT userId FROM egghead_Entitlement WHERE sourceId=?", [subscriptionId]),
          [{ userId }],
        );
      });
    }

void test("initial team activation binds quantity and paid-through even after an unpaid update", async () => {
  const order = await teamFixture(true);
  const { subscriptionId, userId } = await order.fulfill();
  const { snapshot: initialBilling, ownership } = order;
  const extended = initialBilling.currentPeriodEnd + 86400;
  const mismatch = { code: "checkout-offer-mismatch" };
  await assert.rejects(
    teamStore.reconcile({ ...initialBilling, seats: initialBilling.seats + 1 }, ownership),
    mismatch,
  );
  await teamStore.reconcile(
    {
      ...initialBilling,
      status: "incomplete",
      currentPeriodEnd: null,
      event: {
        ...initialBilling.event,
        id: "evt_pending",
        observedAt: initialBilling.event.observedAt - 1,
      },
    },
    ownership,
  );
  await assert.rejects(
    teamStore.reconcile({ ...initialBilling, currentPeriodEnd: extended }, ownership),
    mismatch,
  );
  assert.equal(await hasCheckoutSeat(userId, subscriptionId, order.subscription.id), false);
  await teamStore.reconcile(initialBilling, ownership);
  assert.equal(await hasCheckoutSeat(userId, subscriptionId, order.subscription.id), true);
  const renewal = {
    ...initialBilling,
    seats: 8,
    currentPeriodEnd: extended,
    event: {
      ...initialBilling.event,
      kind: "subscription_update" as const,
      id: "evt_renewal",
      observedAt: initialBilling.event.observedAt + 1,
    },
  };
  await teamStore.reconcile(renewal, ownership);
  assert.equal((await getOwnedTeamSubscription(userId))?.totalSeats, 8);
  assert.deepEqual(
    await rows(
      "SELECT UNIX_TIMESTAMP(expiresAt) + 0e0 AS expiry FROM egghead_Entitlement WHERE sourceId=?",
      [subscriptionId],
    ),
    [{ expiry: extended }],
  );
});

void test("a verified signed-in native buyer fulfills the reserved team without a Rails id", async () => {
  const order = await teamFixture("native");
  const { userId, subscriptionId } = await order.fulfill();
  assert.equal((await state(order))?.["state"], "pay_fulfilled");
  await teamStore.reconcile(order.snapshot, order.ownership);
  assert.equal(await teamCheckoutReady(userId, subscriptionId, order.subscription.id), true);
});

void test("team readback survives a seat assignment committed just after reading the roster", async () => {
  const order = await teamFixture(true);
  const { userId, subscriptionId } = await order.fulfill();
  await teamStore.reconcile(order.snapshot, order.ownership);
  const invitee = randomUUID();
  await pool.query("INSERT INTO egghead_User (id,email) VALUES (?,?)", [
    invitee,
    invitee + "@example.invalid",
  ]);
  let reads = 0;
  const ready = await teamCheckoutReady(
    userId,
    subscriptionId,
    order.subscription.id,
    async (id) => {
      const roster = await getOwnedTeamSubscription(id);
      if (++reads === 1) {
        assert.equal(roster?.usedSeats, 1);
        await teamStore.assignSeat({ subscriptionId, ownerId: id, userId: invitee }, null);
      }
      return roster;
    },
  );
  assert.equal(ready, true);
  assert.equal(reads, 2);
  assert.equal((await getOwnedTeamSubscription(userId))?.usedSeats, 2);
});

void test("team replay after intent retention and a seat change preserves the original receipt and assignments", async () => {
  const order = await teamFixture(false);
  const { subscriptionId, userId } = await order.fulfill();
  await teamStore.reconcile(order.snapshot, order.ownership);
  const invitee = randomUUID();
  await pool.query("INSERT INTO egghead_User (id,email) VALUES (?,?)", [
    invitee,
    invitee + "@example.invalid",
  ]);
  await teamStore.assignSeat({ subscriptionId, ownerId: userId, userId: invitee }, null);
  await pool.query("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac=?", [
    order.identityHmac,
  ]);
  order.item.quantity = 8;
  const current = {
    ...order.snapshot,
    seats: 8,
    event: { ...order.snapshot.event, observedAt: Date.now() + 1 },
  };
  const replay = await fulfillTeamCheckout(order.signed, current, order.expanded, deps());
  assert.equal(replay.subscriptionId, subscriptionId);
  await teamStore.reconcile(current, order.ownership);
  assert.equal(await teamCheckoutReady(userId, subscriptionId, order.subscription.id), true);
  const roster = await getOwnedTeamSubscription(userId);
  assert.equal(roster?.usedSeats, 2);
  assert.equal(roster?.availableSeats, 6);
  assert.deepEqual(
    await rows(
      "SELECT JSON_EXTRACT(fields,'$.teamCheckout.quote.quantity') AS original FROM egghead_Subscription WHERE id=?",
      [subscriptionId],
    ),
    [{ original: 5 }],
  );
  await pool.query(
    "UPDATE egghead_Subscription SET fields=JSON_REMOVE(fields,'$.teamCheckout') WHERE id=?",
    [subscriptionId],
  );
  await rejectsWith(order.fulfill(), "subscription-identity-collision");
});

void test("unbound team mark, mismatched quantity, or wrong pin cannot write a buyer", async () => {
  const order = await teamFixture(false);
  order.item.quantity = 3;
  await rejectsWith(order.fulfill(), "checkout-buyer-unverified");
  order.item.quantity = 5;
  await pool.query("UPDATE egghead_NativeSignupIntent SET attemptOrder='[]' WHERE identityHmac=?", [
    order.identityHmac,
  ]);
  await rejectsWith(order.fulfill(), "checkout-buyer-unverified");
  await pool.query("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac=?", [
    order.identityHmac,
  ]);
  await rejectsWith(order.fulfill(), "checkout-buyer-unverified");
  assert.deepEqual(await usersFor(order.email), []);
});

void test("a failure on the last team write rolls back identity, organization, mappings and subscription", async () => {
  const order = await teamFixture(false);
  const counts = () =>
    rows(
      "SELECT (SELECT COUNT(*) FROM egghead_Organization) AS orgs,(SELECT COUNT(*) FROM egghead_OrganizationMembership) AS members,(SELECT COUNT(*) FROM egghead_MerchantCustomer) AS customers,(SELECT COUNT(*) FROM egghead_MerchantSubscription) AS merchants,(SELECT COUNT(*) FROM egghead_MerchantSession) AS sessions,(SELECT COUNT(*) FROM egghead_Subscription) AS plans,(SELECT COUNT(*) FROM egghead_Entitlement) AS grantsCount",
    );
  const before = await counts();
  const trigger = "fail_team_" + RUN;
  await pool.query(
    `CREATE TRIGGER ${trigger} BEFORE UPDATE ON egghead_NativeSignupIntent FOR EACH ROW BEGIN IF NEW.state='pay_fulfilled' AND OLD.identityHmac='${order.identityHmac}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='injected team rollback'; END IF; END`,
  );
  try {
    await assert.rejects(order.fulfill(), /injected team rollback/);
  } finally {
    await pool.query(`DROP TRIGGER ${trigger}`);
  }
  assert.deepEqual(await usersFor(order.email), []);
  assert.deepEqual(await counts(), before);
  assert.equal((await state(order))?.["state"], "pay_open");
  await order.fulfill();
});

void test("a duplicate native team subscription stops checkout and reconciliation before activation", async () => {
  const order = await teamFixture(true);
  const { subscriptionId } = await order.fulfill();
  await pool.query(
    "INSERT INTO egghead_Subscription (id,organizationId,productId,merchantSubscriptionId,status,fields) SELECT ?,organizationId,productId,merchantSubscriptionId,status,fields FROM egghead_Subscription WHERE id=?",
    [randomUUID(), subscriptionId],
  );
  await rejectsWith(order.fulfill(), "subscription-identity-collision");
  await rejectsWith(
    teamStore.reconcile(order.snapshot, order.ownership),
    "subscription-identity-collision",
  );
  assert.deepEqual(
    await rows("SELECT id FROM egghead_Entitlement WHERE sourceId=?", [subscriptionId]),
    [],
  );
});

for (const cancel of [false, true]) {
  void test(`team worker refreshes billing after commit and only announces a live, complete roster (canceled ${cancel})`, async () => {
    const order = await teamFixture(false);
    let loads = 0;
    let welcomes = 0;
    const event = { ...order.event, data: { object: order.signed } };
    const run = memoisedSteps();
    const deliverTeam = () =>
      handleCheckoutSessionCompleted(event, run.steps.run, {
        writesAllowed: () => true,
        routeEvent: async () => ({
          stamp: {
            eventId: event.id,
            owner: "cb",
            basis: "customer_timeline",
            markerGeneration: 1,
            decidedAt: 1,
          },
          eventCreated: event.created,
          stripeCustomerId: order.customer.id,
        }),
        loadSnapshot: async () => {
          loads++;
          if (loads === 2) {
            assert.equal((await usersFor(order.email)).length, 1);
            if (cancel) return { ...order.snapshot, status: "canceled", currentPeriodEnd: null };
          }
          return order.snapshot;
        },
        createRows: (session, observed) =>
          fulfillTeamCheckout(session, observed, order.expanded, deps()),
        announce: checkoutAnnouncer(run.steps, order.session.id, (delivered, step) =>
          welcomeAnnouncedSignup(delivered, step, async () => {
            welcomes++;
            return welcomes === 1 ? "skipped" : "sent";
          }),
        ),
        reconcile: (billing, ownership) => teamStore.reconcile(billing, ownership),
      });
    if (!cancel) await assert.rejects(deliverTeam(), /Paid team welcome unavailable/);
    const result = await deliverTeam();
    assert.equal(result.status, cancel ? "applied" : "active");
    assert.equal(loads, 2);
    assert.equal(welcomes, cancel ? 0 : 2);
    assert.equal(run.announcements.length, cancel ? 0 : 1);
    const [owner] = await usersFor(order.email);
    const userId = z.string().parse(owner?.["id"]);
    const [plan] = await subscriptionsFor(userId);
    assert.equal(
      await hasCheckoutSeat(userId, z.string().parse(plan?.["id"]), order.subscription.id),
      !cancel,
    );
  });
}

void test("readback refuses a placeholder grant even when the owner can play lessons", async () => {
  const order = await teamFixture(true);
  const { userId, subscriptionId } = await order.fulfill();
  await teamStore.reconcile(order.snapshot, order.ownership);
  await pool.query(
    "INSERT INTO egghead_Entitlement (id,entitlementType,organizationId,sourceType,sourceId,expiresAt) SELECT ?,entitlementType,organizationId,sourceType,sourceId,expiresAt FROM egghead_Entitlement WHERE sourceId=?",
    [randomUUID(), subscriptionId],
  );
  assert.equal(await hasCheckoutSeat(userId, subscriptionId, order.subscription.id), true);
  assert.equal(await teamCheckoutReady(userId, subscriptionId, order.subscription.id), false);
  const run = memoisedSteps();
  assert.equal(
    await checkoutAnnouncer(run.steps, order.session.id)(
      order.session.id,
      { userId, subscriptionId, team: true },
      order.subscription.id,
    ),
    "missing-seat",
  );
  assert.deepEqual(run.announcements, []);
});

void test("a second organization with an imported owner role blocks activation even without a seat", async () => {
  const order = await teamFixture(true);
  const [account] = await usersFor(order.email);
  const orgId = randomUUID();
  await pool.query(
    "INSERT INTO egghead_Organization (id,name) VALUES (?,'synthetic imported account')",
    [orgId],
  );
  await pool.query(
    "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,invitedById,fields) VALUES (?,?,?,?,?)",
    [
      randomUUID(),
      orgId,
      account?.["id"],
      account?.["id"],
      JSON.stringify({ hasAccountOwnerRole: true }),
    ],
  );
  await rejectsWith(order.fulfill(), "checkout-billing-overlap");
  assert.equal((await state(order))?.["state"], "pay_open");
});

for (const signedIn of [true, false])
  void test(`a ${signedIn ? "signed-in" : "guest"} team payment held at delivery is told it arrived, on either form`, async () => {
    const order = await teamFixture(signedIn);
    const railsUserId = parseRailsUserId(railsId());
    assert.ok(railsUserId);
    // Every address here now belongs to the existing site.
    const live = deps({ hits: [{ railsUserId, hasLiveRailsSubscription: true }] });
    const readers = { ...live.routeReaders, cbUserExists: async () => false };
    const starts = async () => [
      (await racingStart(order, async () => {}, readers).plan)?.kind,
      (await racingStart(order, async () => {}, readers, { interval: "annual", quantity: 5 }).plan)
        ?.kind,
    ];
    assert.deepEqual(await starts(), ["rails_checkout", "team_support"]);
    const errors = mock.method(console, "error", () => {});
    try {
      const result = await handleCheckoutSessionCompleted(
        { ...order.event, data: { object: order.signed } },
        async (_name, work) => work(),
        {
          writesAllowed: () => true,
          routeEvent: async () => ({
            stamp: {
              eventId: order.event.id,
              owner: "cb",
              basis: "customer_timeline",
              markerGeneration: 1,
              decidedAt: 1,
            },
            eventCreated: order.event.created,
            stripeCustomerId: order.customer.id,
          }),
          loadSnapshot: async () => order.snapshot,
          createRows: (session, observed) =>
            fulfillTeamCheckout(session, observed, order.expanded, {
              ...live,
              routeReaders: readers,
            }),
          recordTeamHold: (sessionId) =>
            recordHeldTeamOrder(sessionId, {
              db: () => writer,
              readSession: async () => order.expanded,
              now: () => new Date(),
            }),
          announce: async () => assert.fail("a held order is never announced"),
          reconcile: async () => assert.fail("a held order has no plan to reconcile"),
        },
      );
      assert.equal(result.status, "skipped");
    } finally {
      errors.mock.restore();
    }
    assert.equal((await state(order))?.["state"], "paid_pending");
    assert.deepEqual(await starts(), ["payment_received", "payment_received"]);
  });

// Run the real catalog, token, pin, session readback and reconciliation against
// MySQL. The Stripe adapter below has only local synthetic responses.
const { loadDiscounts } = await import("../apps/web/src/subscriptions/discount-catalog");
const { displayDiscount } = await import("../apps/web/src/subscriptions/discount-pricing");
const { currentSignupDiscount, startSignupQuote } =
  await import("../apps/web/src/signup/signup-discount");
const { findSignupSession, openSignupCheckout } =
  await import("../apps/web/src/signup/native-signup-checkout-runtime");
const { NATIVE_SIGNUP_PARKED_RETENTION_MS } =
  await import("../apps/web/src/signup/native-signup-identifiers");
const { getMembershipServices } = await import("../apps/web/src/subscriptions/catalog");

const emptyCustomers = async () => ({ data: [], has_more: false });

/** The runtime services with native signup on, until the test ends. */
function localServices(onEnd: (restore: () => void) => void) {
  const env = {
    EGGHEAD_LOCAL_MEMBERSHIP: "true",
    EGGHEAD_SUBSCRIPTION_PRODUCT_ID: PRO_PRODUCT,
    EGGHEAD_NATIVE_SIGNUP_ENABLED: "1",
  };
  const saved = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  onEnd(() => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  });
  const services = getMembershipServices();
  assert.ok(services && !services.configuration.live);
  return services;
}

// Before reserved expiries, a full-price create sent none and wrote nothing
// here, so its session lives 24 hours. Attempt 2 can lapse while it is open.
for (const [made, stamp, left] of [
  ["stamped", { signup_attempt: "1" }, { state: "started", released: true }],
  // An older builder stamped nothing, so the lookup can't rule it out.
  ["unstamped", {}, { state: "opening", released: false }],
] as const)
  void test(`an earlier attempt's ${made} 24-hour session, paid after attempt 2 lapsed, is still delivered`, async (t) => {
    const services = localServices((restore) => t.after(restore));
    const buyer = await guest(`legacy-${made}`, undefined, false);
    await pool.query(
      "UPDATE egghead_NativeSignupIntent SET sessionExpiresAt = NULL WHERE identityHmac = ?",
      [buyer.identityHmac],
    );
    const next = await secondAttempt(buyer);
    const deadline = Math.floor(Date.now() / 1000) + 2100;
    assert.equal(await store.reserveSignupSessionExpiry(writer, next, deadline), true);
    const order = {
      priceId: `${PRO_PRODUCT}-monthly`,
      stripePriceId: proFixturePrice("monthly").id,
      country: "US",
    };
    assert.equal(
      await store.pinSignupCheckoutOrder(writer, { claimed: next, order, now: new Date() }),
      true,
    );
    // Attempt 2's create never landed. Only the old session is at Stripe.
    const paid = expanded(buyer, { metadata: stamp });
    const session = {
      ...paid,
      status: "open",
      payment_status: "unpaid",
      url: "https://checkout.stripe.com/synthetic",
      expires_at: deadline + 82_000,
    };
    const { stripe } = services.payments;
    Object.assign(stripe.customers, {
      list: async () => ({ data: [session.customer], has_more: false }),
    });
    Object.assign(stripe.checkout.sessions, {
      list: async () => ({ data: [session], has_more: false }),
    });
    const lookups: unknown[] = [];
    await store.releaseExpiredSignupSessions(
      writer,
      new Date(deadline * 1000 + store.RELEASE_SETTLE_MS + 1),
      {
        find: async (owner, pinned) => {
          if (owner.intentId !== buyer.intentId) return { id: "cs_test_other", paid: false };
          const found = await findSignupSession(services, owner, pinned);
          lookups.push(found);
          return found;
        },
        status: async (id) => (id === buyer.sessionId ? "open" : null),
      },
    );
    assert.deepEqual(lookups, [left.released ? null : { id: buyer.sessionId, paid: false }]);
    assert.equal((await state(buyer))?.["state"], left.state);
    // The buyer pays in the tab they still have open.
    const { outcome, held } = await deliver(buyer, paid);
    assert.deepEqual(held, []);
    assert.ok("subscriptionId" in outcome && outcome.subscriptionId);
    const users = await usersFor(buyer.email);
    assert.equal(users.length, 1);
    assert.equal((await subscriptionsFor(String(users[0]?.["id"]))).length, 1);
    const delivered = await state(buyer);
    assert.deepEqual(
      [delivered?.["state"], delivered?.["sessionId"]],
      ["fulfilled", buyer.sessionId],
    );
  });

void test("a session paid as web closes it for the wrong expiry: unrecorded, already paid, held, then delivered", async (t) => {
  const services = localServices((restore) => t.after(restore));
  const n = ++sequence;
  const email = `${RUN}-paid-at-close-${n}@example.invalid`;
  const identityHmac = await signupIdentityHmac(email);
  const claimNow = async () => {
    const now = new Date();
    const link = await store.issueSignupCheckoutLink(writer, {
      identityHmac,
      emailNormalized: email,
      now,
    });
    assert.equal(link.kind, "issued");
    const claimed = await store.claimSignupCheckoutLink(writer, { linkToken: link.linkToken, now });
    assert.ok(claimed);
    return claimed;
  };
  const claimed = await claimNow();
  const buyer = {
    email,
    identityHmac,
    intentId: claimed.intentId,
    sessionId: `cs_test_${RUN}_${n}`,
    customerId: `cus_${RUN}_${n}`,
    subscriptionId: `sub_${RUN}_${n}`,
  };
  const { stripe } = services.payments;
  // A builder that drops the expiry drops the attempt stamp with it.
  const session = {
    ...expanded(buyer),
    created: Math.floor(Date.now() / 1000),
    status: "open",
    payment_status: "unpaid",
    url: "https://checkout.stripe.com/synthetic",
    expires_at: Math.floor(Date.now() / 1000) + 86_400,
  };
  Object.assign(stripe.customers, {
    list: async () => ({ data: [session.customer], has_more: false }),
    search: emptyCustomers,
    create: async () => ({ ...session.customer, balance: 0 }),
    retrieve: async () => ({ ...session.customer, balance: 0 }),
  });
  Object.assign(stripe.subscriptions, { list: emptyCustomers });
  Object.assign(stripe.prices, { retrieve: async () => proFixturePrice("monthly") });
  Object.assign(stripe.products, { retrieve: async () => proFixtureProduct });
  const sent: string[] = [];
  Object.assign(stripe.checkout.sessions, {
    create: async (body: unknown, options: unknown) => {
      sent.push(JSON.stringify([body, options]));
      return session;
    },
    retrieve: async () => session,
    list: async () => ({ data: [session], has_more: false }),
    expire: async () => {
      // The buyer pays first.
      session.status = "complete";
      session.payment_status = "paid";
      return session;
    },
  });
  const choice = {
    plan: "monthly",
    country: "US",
    priceId: "egghead-pro-monthly",
    origin: "http://localhost:3008",
    quotedCents: String(proSeatCents("monthly", 1)),
  } as const;
  const paid = { kind: "refused", reason: "already-paid" };
  const refused = await alertsDuring(() => openSignupCheckout(claimed, choice, services));
  assert.deepEqual(refused.result, paid);
  assert.deepEqual(alertCodes(refused.lines), ["signup-session-expiry-mismatch"]);
  const row = async () =>
    (
      await rows(
        "SELECT state, attempt, sessionId, email, CAST(sessionExpiresAt AS CHAR) AS sessionExpiresAt, CAST(expiresAt AS CHAR) AS expiresAt FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
        [identityHmac],
      )
    )[0];
  const unrecorded = await row();
  assert.deepEqual(
    [unrecorded?.["state"], unrecorded?.["attempt"], unrecorded?.["sessionId"]],
    ["opening", 1, null],
  );
  // Another click replays the same request and learns the same: no new session.
  assert.deepEqual(await openSignupCheckout(await claimNow(), choice, services), paid);
  assert.equal(sent.length, 2);
  assert.equal(sent[1], sent[0]);
  assert.equal((await row())?.["attempt"], 1);
  // The daily release finds it by the runtime lookup, counts it and holds it.
  const lapsed = utcDatetime(unrecorded?.["sessionExpiresAt"]);
  const released = await store.releaseExpiredSignupSessions(
    writer,
    new Date(lapsed.getTime() + store.RELEASE_SETTLE_MS + 1),
    {
      find: (owner, order) => findSignupSession(services, owner, order),
      status: async (id) => (id === session.id ? "complete" : null),
    },
  );
  assert.equal(released.paid, 1);
  const held = await row();
  assert.equal(held?.["state"], "opening");
  assert.deepEqual(
    utcDatetime(held["expiresAt"]),
    new Date(lapsed.getTime() + NATIVE_SIGNUP_PARKED_RETENTION_MS),
  );
  // The sweep has cleared the address by then: delivery reads it from Stripe.
  await pool.query("UPDATE egghead_NativeSignupIntent SET email = NULL WHERE identityHmac = ?", [
    identityHmac,
  ]);
  const { outcome, held: receipts } = await deliver(buyer, session);
  assert.deepEqual(receipts, []);
  assert.ok("subscriptionId" in outcome && outcome.subscriptionId);
  const delivered = await row();
  assert.deepEqual(
    [delivered?.["state"], delivered?.["sessionId"]],
    ["fulfilled", buyer.sessionId],
  );
  const start = await store.issueSignupCheckoutLink(writer, {
    identityHmac,
    emailNormalized: email,
    now: new Date(),
  });
  assert.equal(start.kind, "fulfilled");
});

for (const [selection, duration, credit, swap] of [
  ["coupon:ONCE", { kind: "once" }, 0],
  ["coupon:REPEAT", { kind: "repeating", months: 3 }, 100],
  ["coupon:ALWAYS", { kind: "forever" }, 0],
  ["sale", { kind: "once" }, 0],
  ["ppp", { kind: "forever" }, 1500],
  ["coupon:OLD", { kind: "once" }, 0, "unpaid"],
  ["coupon:OLD", { kind: "once" }, 0, "unsent"],
  ["coupon:OLD", { kind: "once" }, 0, "lost reply"],
  ["coupon:OLD", { kind: "once" }, 0, "lost expired"],
  ["coupon:OLD", { kind: "once" }, 0, "lost paid"],
  ["coupon:OLD", { kind: "once" }, 0, "paid"],
  ["coupon:OLD", { kind: "once" }, 0, "paid during expiry"],
] as const) {
  const scenario = swap
    ? `guest reconfirms after coupon removal: ${swap}`
    : `guest ${selection}: quote, verify, pay and replay with sales closed`;
  void test(scenario, async (t) => {
    const lost = swap === "lost reply" || swap === "lost expired" || swap === "lost paid";
    const ppp = selection === "ppp";
    const country = ppp ? "SK" : "US";
    const amount = { percentOff: ppp ? 45 : 20 };
    const row = {
      selection,
      duration,
      amount,
      interval: "monthly",
      // The sale ends before its session does. The price quoted at the click
      // still stands: the paid order is judged by when its session was made.
      expiresAt: Math.floor(Date.now() / 1000) + (selection === "sale" ? 600 : 3600),
      coupon: "synthetic",
    };
    const env = {
      EGGHEAD_LOCAL_MEMBERSHIP: "true",
      EGGHEAD_SUBSCRIPTION_PRODUCT_ID: PRO_PRODUCT,
      EGGHEAD_NATIVE_SIGNUP_ENABLED: "1",
      EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: "1",
    };
    const saved = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
    Object.assign(process.env, env);
    await seedDiscounts(pool, "it-preview", [row]);
    try {
      const query = ppp ? { ppp: "1" } : selection === "sale" ? {} : { coupon: selection.slice(7) };
      const display = displayDiscount(query, "monthly", country, await loadDiscounts());
      assert.ok(display && display !== "unavailable");
      const form = new FormData();
      form.set("plan", "monthly");
      form.set("discountSelection", selection);
      form.set("discountKey", display.key);
      form.set("quotedCents", String(display.total));
      const headers = new Headers({ "x-vercel-ip-country": country });
      const quote = await startSignupQuote(form, "monthly", headers);
      assert.ok(quote && quote !== "changed");
      const n = ++sequence;
      const email = `${RUN}-discount-${n}@example.invalid`;
      const identityHmac = await signupIdentityHmac(email);
      const now = new Date();
      const issue = () =>
        store.issueSignupCheckoutLink(writer, { identityHmac, emailNormalized: email, now, quote });
      const link = await issue();
      assert.equal(link.kind, "issued");
      assert.deepEqual(await store.reviewSignupQuote(writer, link.linkToken, now), quote);
      const claimed = await store.claimSignupCheckoutLink(writer, {
        linkToken: link.linkToken,
        now,
      });
      assert.ok(claimed);
      assert.deepEqual(claimed.quote, quote);
      assert.equal(
        await store.claimSignupCheckoutLink(writer, { linkToken: link.linkToken, now }),
        null,
      );
      const buyer = {
        email,
        identityHmac,
        intentId: claimed.intentId,
        sessionId: `cs_test_${RUN}_${n}`,
        customerId: `cus_${RUN}_${n}`,
        subscriptionId: `sub_${RUN}_${n}`,
      };
      const terms = await currentSignupDiscount(quote, "monthly", country);
      assert.ok(terms);
      const { total, subtotal } = terms;
      const coupon = {
        id: row.coupon,
        livemode: false,
        valid: true,
        redeem_by: null,
        amount_off: null,
        currency: null,
        percent_off: amount.percentOff,
        duration: duration.kind,
        duration_in_months: "months" in duration ? duration.months : null,
      };
      const metadata = {
        ...expanded(buyer).metadata,
        country,
        signup_attempt: String(claimed.attempt),
        egghead_discount: JSON.stringify(terms),
      };
      const session = {
        ...expanded(buyer),
        metadata,
        created: Math.floor(now.getTime() / 1000),
        amount_total: total,
        total_details: { amount_discount: subtotal - total, amount_tax: 0 },
        payment_status: credit >= total ? "no_payment_required" : "paid",
        subscription: {
          ...expanded(buyer).subscription,
          metadata,
          latest_invoice: "in_later_renewal",
          discounts: duration.kind === "once" ? [] : ["discount"],
        },
        invoice: "in_original_checkout",
      };
      const invoice = {
        id: session.invoice,
        livemode: false,
        status: "paid",
        billing_reason: "subscription_create",
        currency: "usd",
        customer: buyer.customerId,
        subscription: buyer.subscriptionId,
        subtotal,
        total,
        amount_remaining: 0,
        amount_paid: Math.max(0, total - credit),
        starting_balance: -credit,
        ending_balance: Math.min(0, total - credit),
        discounts: [
          {
            id: "discount",
            coupon,
            promotion_code: null,
            subscription: buyer.subscriptionId,
            end: "months" in duration ? 4102444800 : null,
          },
        ],
        total_discount_amounts: [{ amount: subtotal - total, discount: "discount" }],
      };
      const services = getMembershipServices();
      assert.ok(services && !services.configuration.live);
      const stripe = services.payments.stripe;
      let balance = -credit;
      Object.assign(stripe.customers, {
        list: emptyCustomers,
        search: emptyCustomers,
        create: async () => ({ ...session.customer, balance: 0 }),
        retrieve: async (id: string) => {
          assert.equal(id, buyer.customerId);
          return { ...session.customer, balance };
        },
      });
      Object.assign(stripe.prices, { retrieve: async () => proFixturePrice("monthly") });
      Object.assign(stripe.products, { retrieve: async () => proFixtureProduct });
      Object.assign(stripe.coupons, { retrieve: async () => coupon });
      const open = {
        ...session,
        payment_status: "unpaid",
        status: "open",
        url: "https://checkout.stripe.com/synthetic",
        expires_at: session.created + 3600,
      };
      const began = Math.floor(Date.now() / 1000);
      let creates = 0;
      Object.assign(stripe.checkout.sessions, {
        create: async (body: ReturnType<typeof hostedSignupCheckout>) => {
          creates++;
          assert.deepEqual(body.discounts, [{ coupon: row.coupon }]);
          assert.deepEqual(body.payment_method_types, ["card"]);
          assert.deepEqual(body.metadata, metadata);
          assert.deepEqual(body.subscription_data.metadata, metadata);
          assert.ok(body.expires_at);
          // 35 minutes from the click, whatever the offer's own end date.
          const clicked = body.expires_at - 35 * 60;
          assert.ok(clicked >= began && clicked <= Date.now() / 1000, `clicked at ${clicked}`);
          open.expires_at = body.expires_at;
          if (lost) throw new Error("Stripe response lost");
          return open;
        },
        retrieve: async () => open,
      });
      const choice = {
        plan: "monthly",
        country,
        discountCountry: country,
        priceId: "egghead-pro-monthly",
        origin: "http://localhost:3008",
        quotedCents: String(total),
      } as const;
      // Cross the expiry boundary without changing a single byte of the offer.
      const clock = t.mock.method(Date, "now", () => row.expiresAt * 1000 - 1);
      assert.deepEqual(await currentSignupDiscount(quote, "monthly", country), terms);
      clock.mock.mockImplementation(() => row.expiresAt * 1000);
      assert.equal(await currentSignupDiscount(quote, "monthly", country), null);
      assert.deepEqual(await openSignupCheckout(claimed, choice, services), {
        kind: "refused",
        reason: "offer-changed",
      });
      assert.equal(creates, 0);
      clock.mock.restore();
      if (swap === "unsent") {
        assert.equal(
          await store.pinSignupCheckoutOrder(writer, {
            claimed,
            now,
            order: {
              country,
              priceId: choice.priceId,
              stripePriceId: proFixturePrice("monthly").id,
              discountKey: quote.key,
            },
          }),
          true,
        );
      } else if (lost) {
        await assert.rejects(openSignupCheckout(claimed, choice, services), /Stripe response lost/);
      } else if (!swap) {
        balance = 1;
        assert.deepEqual(await openSignupCheckout(claimed, choice, services), {
          kind: "refused",
          reason: "debit-balance",
        });
        assert.equal(creates, 0);
        // Retrying the same customer after the debit clears must use its current balance.
        balance = -credit;
        const retry = await issue();
        assert.equal(retry.kind, "issued");
        const recovered = await store.claimSignupCheckoutLink(writer, {
          linkToken: retry.linkToken,
          now,
        });
        assert.ok(recovered);
        assert.equal(recovered.step.kind, "recover");
        assert.equal(recovered.attempt, claimed.attempt);
        assert.equal((await openSignupCheckout(recovered, choice, services)).kind, "opened");
      } else {
        assert.equal((await openSignupCheckout(claimed, choice, services)).kind, "opened");
      }
      if (swap) {
        if (swap !== "unsent") {
          // The first click was five minutes ago. Write the UTC wall clock, as
          // Drizzle does: mysql2 would write a Date in the test process's zone.
          open.expires_at -= 300;
          await pool.query(
            "UPDATE egghead_NativeSignupIntent SET sessionExpiresAt = ? WHERE identityHmac = ?",
            [
              new Date(open.expires_at * 1000).toISOString().slice(0, 23).replace("T", " "),
              identityHmac,
            ],
          );
        }
        await seedDiscounts(pool, "it-preview", []);
        const next = await store.issueSignupCheckoutLink(writer, {
          identityHmac,
          emailNormalized: email,
          now,
        });
        assert.equal(next.kind, "issued");
        const second = await store.claimSignupCheckoutLink(writer, {
          linkToken: next.linkToken,
          now,
        });
        assert.ok(second);
        assert.equal(second.step.kind, swap === "unsent" || lost ? "recover" : "reuse");
        // Unsent means nothing was reserved, so there is no deadline to reuse.
        if (swap === "unsent")
          assert.deepEqual("deadline" in second.step ? second.step.deadline : undefined, undefined);
        const reclicked = Math.floor(Date.now() / 1000);
        const firstDeadline = open.expires_at;
        const fresh = {
          ...expanded(secondSession(buyer)),
          status: "open",
          url: open.url + "-new",
          expires_at: open.expires_at,
        };
        if (swap === "paid" || swap === "lost paid") open.status = "complete";
        if (swap === "lost expired") open.status = "expired";
        const needsClose = swap !== "unsent" && open.status === "open";
        if (lost) {
          Object.assign(stripe.customers, {
            list: async () => ({ data: [open.customer], has_more: false }),
          });
          Object.assign(stripe.subscriptions, { list: emptyCustomers });
        }
        let expired = 0;
        let replacements = 0;
        Object.assign(stripe.checkout.sessions, {
          list: async ({ customer }: { customer: string }) => {
            assert.equal(customer, buyer.customerId);
            return { data: [open], has_more: false };
          },
          retrieve: async (id: string) => {
            assert.ok(id === open.id || id === fresh.id);
            return id === open.id ? open : fresh;
          },
          expire: async (id: string) => {
            assert.equal(id, open.id);
            assert.equal(open.status, "open");
            expired++;
            open.status = swap === "paid during expiry" ? "complete" : "expired";
            return open;
          },
          create: async (
            body: ReturnType<typeof hostedSignupCheckout>,
            options: { idempotencyKey: string },
          ) => {
            assert.ok(swap === "unsent" || open.status === "expired");
            assert.equal(options.idempotencyKey, `egghead-signup-checkout:${claimed.intentId}:2`);
            assert.equal(body.discounts, undefined);
            assert.equal(body.metadata.egghead_discount, undefined);
            assert.ok(body.expires_at);
            // Its own 35 minutes from this click, not the first attempt's deadline.
            const at = body.expires_at - 35 * 60;
            assert.ok(at >= reclicked && at <= Date.now() / 1000, `clicked at ${at}`);
            if (swap !== "unsent") assert.notEqual(body.expires_at, firstDeadline);
            fresh.expires_at = body.expires_at;
            replacements++;
            return fresh;
          },
        });
        const result = await openSignupCheckout(
          second,
          { ...choice, quotedCents: String(subtotal) },
          services,
        );
        assert.equal(creates, swap === "unsent" ? 0 : 1);
        assert.equal(expired, needsClose ? 1 : 0);
        if (swap !== "paid" && swap !== "paid during expiry" && swap !== "lost paid") {
          assert.equal(result.kind, "opened");
          assert.equal(result.session.id, fresh.id);
          assert.equal(replacements, 1);
          assert.deepEqual(await store.currentSignupCheckout(writer, second), {
            attempt: 2,
            sessionId: fresh.id,
          });
          if (swap === "unsent")
            assert.equal(
              await store.reserveSignupSessionExpiry(writer, claimed, open.expires_at),
              false,
            );
          return;
        }
        assert.deepEqual(result, { kind: "refused", reason: "already-paid" });
        assert.equal(replacements, 0);
        // Continue through real paid delivery and replay below for the original coupon.
      } else {
        const again = await issue();
        assert.equal(again.kind, "issued");
        const second = await store.claimSignupCheckoutLink(writer, {
          linkToken: again.linkToken,
          now,
        });
        assert.ok(second);
        assert.equal((await openSignupCheckout(second, choice, services)).kind, "opened");
        assert.equal(creates, 1);
      }
      process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"] = "0";
      process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] = "0";
      await seedDiscounts(pool, "it-preview", []);
      // Delivery constructs a fresh Stripe adapter. Stub the shared resource
      // method so a later subscription renewal cannot stand in for invoice one.
      const invoices: unknown = Object.getPrototypeOf(stripe.invoices);
      assert.ok(invoices && typeof invoices === "object");
      const original = Object.getOwnPropertyDescriptor(invoices, "retrieve");
      assert.ok(original);
      const reads: string[] = [];
      Object.defineProperty(invoices, "retrieve", {
        ...original,
        value: async (id: string, options: unknown) => {
          assert.equal(id, session.invoice);
          assert.deepEqual(options, { expand: ["discounts"] });
          reads.push(id);
          return invoice;
        },
      });
      t.after(() => {
        Object.defineProperty(invoices, "retrieve", original);
      });
      // The sale ended before the payment is delivered.
      if (selection === "sale")
        t.mock.timers.enable({ apis: ["Date"], now: row.expiresAt * 1000 + 1000 });
      const debit = await alertsDuring(() =>
        rejectsWith(
          fulfil(buyer, deps(), {
            ...session,
            invoice: { ...invoice, starting_balance: 1 },
          }),
          "checkout-buyer-unverified",
        ),
      );
      assert.deepEqual(alertCodes(debit.lines), ["signup-debit-balance"]);
      assert.ok(!debit.lines.join("").includes(buyer.sessionId));
      await rejectsWith(
        fulfil(buyer, deps(), { ...session, invoice: { ...invoice, amount_paid: 1 } }),
        "checkout-offer-mismatch",
      );
      await rejectsWith(
        fulfil(buyer, deps(), {
          ...session,
          subscription: { ...session.subscription, discounts: ["other"] },
        }),
        "checkout-offer-mismatch",
      );
      assert.equal((await usersFor(email)).length, 0);
      reads.length = 0;
      const first = await deliver(buyer, session, { payment: session });
      assert.deepEqual(reads, [session.invoice]);
      assert.deepEqual(first.held, []);
      assert.ok("subscriptionId" in first.outcome && first.outcome.subscriptionId);
      const replay = await deliver(buyer, session, { payment: session });
      assert.deepEqual(reads, [session.invoice, session.invoice]);
      assert.deepEqual(replay.outcome, {
        status: "unchanged",
        subscriptionId: first.outcome.subscriptionId,
      });
      const users = await usersFor(email);
      assert.equal(users.length, 1);
      assert.equal(
        await hasCheckoutSeat(
          String(users[0]?.["id"]),
          first.outcome.subscriptionId,
          buyer.subscriptionId,
        ),
        true,
      );
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
    }
  });
}

// PR 230 r3 (Astra nit, Opus 2): a lapsed Rails payer's guest fulfilment, live,
// through the real billing port (checkoutBillingRefused over a stubbed Stripe
// with an ended Rails plan). Routing runs before any account is created, in
// fulfillNativeSignupCheckout's pre-lock reads; so Rails alive since the start
// parks with no user, seat or grant, and a retry can't park itself on an
// account its own first attempt made.
const { StripePaymentAdapter } = await import("@coursebuilder/commerce/stripe-provider");
const { checkoutBilling, checkoutBillingRefused, runtimeLapsedReturnerReaders } =
  await import("../apps/web/src/subscriptions/lapsed-returner");
const { EGGHEAD_STRIPE_CATALOGUE } = await import("../packages/core/src/egghead-catalogue");

/** The same session with every livemode flag set, as a live delivery reads it. */
function liveSession(buyer: Guest) {
  const body = structuredClone(expanded(buyer));
  body.livemode = true;
  body.customer.livemode = true;
  body.subscription.livemode = true;
  for (const item of body.subscription.items.data) item.price.livemode = true;
  return body;
}
function lapsedPort(
  buyer: Guest,
  liveInRails: boolean,
  options: { vanished?: boolean; suppressed?: boolean; completedAt?: number } = {},
) {
  const railsUserId = parseRailsUserId(railsId());
  assert.ok(railsUserId);
  const routed = deps({
    hits: [{ railsUserId, hasLiveRailsSubscription: liveInRails }],
    ...(options.suppressed ? { suppressed: true } : {}),
    ...(options.completedAt === undefined ? {} : { completedAt: options.completedAt }),
  });
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  const rails = "cus_rails_lapsed";
  const item = {
    data: [{ price: { product: EGGHEAD_STRIPE_CATALOGUE.products[0], id: "price_rails" } }],
    has_more: false,
  };
  Object.assign(stripe.customers, {
    // A vanished history: the old Rails customer no longer shows up.
    list: async () => ({ data: options.vanished ? [] : [{ id: rails }], has_more: false }),
    search: async () => ({ data: [], has_more: false }),
    retrieve: async (id: string) => ({ id, balance: 0 }),
  });
  Object.assign(stripe.subscriptions, {
    list: async (query: { customer: string }) => ({
      data:
        query.customer === rails
          ? [
              {
                id: "sub_rails_lapsed",
                customer: rails,
                status: "canceled",
                ended_at: Math.floor(Date.now() / 1000) - 86_400,
                metadata: {},
                items: item,
              },
            ]
          : [
              {
                id: buyer.subscriptionId,
                customer: buyer.customerId,
                status: "active",
                metadata: {},
                items: item,
              },
            ],
      has_more: false,
    }),
  });
  Object.assign(stripe.invoices, { list: async () => ({ data: [], has_more: false }) });
  const price = proFixturePrice("monthly");
  return {
    ...routed,
    live: true,
    env: {
      ...process.env,
      EGGHEAD_PRO_PRODUCT: proFixtureProduct.id,
      EGGHEAD_PRO_MONTHLY_PRICE: price.id,
    },
    billingOverlap: (email: string, customer: string, subscription: string) =>
      checkoutBillingRefused(
        stripe,
        email,
        { kind: "guest" },
        {
          customerId: customer,
          paidSubscriptionId: subscription,
          readers: () => ({ ...routed.routeReaders, cbUserIdForEmail: async () => null }),
        },
      ),
  };
}
void test("a lapsed guest whose address Rails took back since the start parks with no grant", async () => {
  const buyer = await guest("lapsed-park");
  const live = { ...signed(buyer), livemode: true };
  await rejectsWith(
    fulfilment.fulfillNativeSignupCheckout(
      live,
      snapshot(buyer),
      liveSession(buyer),
      lapsedPort(buyer, true),
    ),
    "signup-park-overlap",
  );
  assert.equal((await usersFor(buyer.email)).length, 0);
  assert.equal((await state(buyer))?.["state"], "parked");
  assert.equal(
    (await rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [buyer.customerId]))
      .length,
    0,
  );

  // The control: routing still clears, so the same live delivery fulfils.
  const cleared = await guest("lapsed-clear");
  const done = await fulfilment.fulfillNativeSignupCheckout(
    { ...signed(cleared), livemode: true },
    snapshot(cleared),
    liveSession(cleared),
    lapsedPort(cleared, false),
  );
  assert.equal((await usersFor(cleared.email)).length, 1);
  assert.equal((await subscriptionsFor(done.userId)).length, 1);
});

// PR 230 r4 (Opus B1): a guest's history can vanish too. Guest fulfilment
// routes every paid address on its own, so with no old customer in sight
// Rails alive, a suppression row or a stale index still parks, writing no
// user, customer row, seat or grant: what the signed-in stamp covers.
const vanishedCases: [string, Parameters<typeof lapsedPort>[2] & { live: boolean }][] = [
  ["Rails alive in the index", { live: true, vanished: true }],
  ["a suppression row", { live: false, vanished: true, suppressed: true }],
  ["a stale index", { live: false, vanished: true, completedAt: Date.now() - 73 * 3600_000 }],
];
void test("a guest whose old customer vanished still parks on Rails, suppression or a stale index", async () => {
  // Grants live in their own table: count it around the parks. The suite
  // runs one test at a time, so nothing else writes it meanwhile.
  const entitlements = async () =>
    Number((await rows("SELECT COUNT(*) AS n FROM egghead_Entitlement"))[0]?.["n"]);
  const grantsBefore = await entitlements();
  const outcomes = await mapInOrder(vanishedCases, async ([name, { live, ...options }]) => {
    const buyer = await guest(`vanished-${vanishedCases.findIndex(([n]) => n === name)}`);
    const port = lapsedPort(buyer, live, options);
    // The billing port itself sees nothing: only routing can catch this.
    assert.equal(
      await port.billingOverlap(buyer.email, buyer.customerId, buyer.subscriptionId),
      false,
      name,
    );
    await rejectsWith(
      fulfilment.fulfillNativeSignupCheckout(
        { ...signed(buyer), livemode: true },
        snapshot(buyer),
        liveSession(buyer),
        port,
      ),
      "signup-park-rails",
    );
    return {
      name,
      users: (await usersFor(buyer.email)).length,
      customers: (
        await rows("SELECT id FROM egghead_MerchantCustomer WHERE identifier = ?", [
          buyer.customerId,
        ])
      ).length,
      seats: (
        await rows("SELECT id FROM egghead_MerchantSubscription WHERE identifier = ?", [
          buyer.subscriptionId,
        ])
      ).length,
      state: (await state(buyer))?.["state"],
    };
  });
  assert.deepEqual(
    outcomes,
    vanishedCases.map(([name]) => ({ name, users: 0, customers: 0, seats: 0, state: "parked" })),
  );
  assert.equal(await entitlements(), grantsBefore);
});

// Support cancels an extra subscription, then refunds it (CHECKOUT.md). The seat
// the buyer keeps must survive. Real handler and store; only Stripe's answers
// are supplied.
const { handleSubscriptionBillingEvent } =
  await import("../apps/web/src/inngest/subscription-billing");
const { SUBSCRIPTION_DELETED_EVENT } =
  await import("../apps/web/src/subscriptions/webhook-contract");
const { membershipTopic } = await import("../apps/web/src/subscriptions/membership-events");
const { dispatchBillingSignal } = await import("../apps/web/src/subscriptions/webhook");
const { resolveBillingSignal } = await import("../apps/web/src/subscriptions/billing-signals");
const { persistCheckoutSubscription } = await import("../apps/web/src/subscriptions/checkout-row");
const { verifyTeamPurchase } = await import("../apps/web/src/subscriptions/team-fulfillment");
const { hasLibraryAccess } = await import("../apps/web/src/subscriptions/status");

const unexpected = async () => {
  throw new Error("No dispute cancel expected");
};
type Paid = { subscriptionId: string; customerId: string; seats?: number };
type Step = "canceled" | "refunded";
// Stripe doesn't promise an order. The cancel still came first, so Stripe reads
// `canceled` even when the refund's event arrives before the cancel's.
const orders: Step[][] = [
  ["canceled", "refunded"],
  ["refunded", "canceled"],
];

/** One of those two events, delivered after support has canceled in Stripe. */
async function afterCancel({ subscriptionId, customerId, seats = 1 }: Paid, step: Step) {
  const id = `evt_${randomUUID()}`;
  const now = Math.floor(Date.now() / 1000);
  const created = now - (step === "canceled" ? 60 : 30);
  const routing = {
    stamp: {
      eventId: id,
      owner: "cb" as const,
      basis: "customer_timeline" as const,
      markerGeneration: 1,
      decidedAt: 1,
    },
    eventCreated: created,
    stripeCustomerId: customerId,
  };
  const handled = (event: Parameters<typeof handleSubscriptionBillingEvent>[0]) =>
    handleSubscriptionBillingEvent(event, async (_name, work) => work(), {
      writesAllowed: () => true,
      routeEvent: async () => routing,
      loadSnapshot: async (stripeSubscriptionId, about) => ({
        stripeSubscriptionId,
        status: "canceled",
        seats,
        seatsReported: true,
        currentPeriodEnd: now + 30 * 86400,
        stripeCustomerId: customerId,
        checkoutCreatedAt: now - 3600,
        event: { id: about.id, kind: about.kind, createdAt: created, observedAt: Date.now() },
      }),
      reconcile: (current, ownership) => teamStore.reconcile(current, ownership),
      ownsCustomerNow: async () => true,
      cancelDisputedSubscription: unexpected,
      planDisputeCancel: unexpected,
    });
  // A checkout event with no row throws for Inngest to retry; record it as such.
  const handle = (event: Parameters<typeof handleSubscriptionBillingEvent>[0]) =>
    handled(event).catch((error: unknown) => {
      if (error instanceof Error && error.name === "SubscriptionNotReadyError")
        return { status: "retry" as const };
      throw error;
    });
  const results: Awaited<ReturnType<typeof handle>>[] = [];
  const { lines } = await alertsDuring(async () => {
    if (step === "canceled") {
      results.push(
        await handle({
          name: membershipTopic(SUBSCRIPTION_DELETED_EVENT),
          data: { stripeEvent: { id, created, data: { object: { id: subscriptionId } } }, routing },
        }),
      );
      return;
    }
    // A refund names only its charge. The real lookup goes from there to the
    // invoice, and from the invoice to the subscription.
    const charge = { id: `ch_${subscriptionId}`, customer: customerId };
    const invoice = `in_${subscriptionId}`;
    const dispatched = await dispatchBillingSignal(
      { id, created, type: "charge.refunded", data: { object: charge } },
      {
        resolve: (verified) =>
          resolveBillingSignal(verified, {
            charges: {
              retrieve: async (chargeId) => {
                assert.equal(chargeId, charge.id);
                return { ...charge, invoice };
              },
            },
            invoices: {
              retrieve: async (invoiceId) => {
                assert.equal(invoiceId, invoice);
                return { id: invoice, customer: customerId, subscription: subscriptionId };
              },
            },
          }),
        route: async () => routing,
        publish: async (event) => {
          results.push(await handle({ ...event, name: membershipTopic(event.name) }));
        },
      },
    );
    assert.equal(dispatched, "dispatched");
  });
  assert.equal(results.length, 1);
  return { status: results[0]?.status, alerts: alertCodes(lines) };
}

/**
 * A second paid subscription for the same buyer, giving access beside `kept`. The
 * real checkout insert writes its row, so nothing is copied from the kept one.
 */
async function extraOf(kept: string, sameCustomer: boolean, team?: ReturnType<typeof paidTeam>) {
  const key = randomUUID();
  const [found] = await rows(
    "SELECT c.id AS customerRow, c.identifier AS customerId, c.userId, s.organizationId, s.productId, m.merchantProductId, CAST(JSON_EXTRACT(s.fields,'$.membershipState.currentPeriodEnd') AS SIGNED) AS periodEnd FROM egghead_Subscription s JOIN egghead_MerchantSubscription m ON m.id=s.merchantSubscriptionId JOIN egghead_MerchantCustomer c ON c.id=CAST(m.merchantCustomerId AS BINARY) WHERE s.id=?",
    [kept],
  );
  const text = z.string();
  const row = z
    .object({
      customerRow: text,
      customerId: text,
      userId: text,
      organizationId: text,
      productId: text,
      merchantProductId: text,
      periodEnd: z.number(),
    })
    .parse(found);
  const customerId = sameCustomer ? row.customerId : `cus_${key}`;
  const customerRow = sameCustomer ? row.customerRow : `mc-${key}`;
  if (!sameCustomer)
    await pool.query(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,status) VALUES (?,?,'it-preview',?,1)",
      [customerRow, row.userId, customerId],
    );
  const subscriptionId = team?.subscription.id ?? `sub_${key}`;
  await pool.query(
    "INSERT INTO egghead_MerchantSubscription (id,merchantAccountId,identifier,merchantCustomerId,merchantProductId) VALUES (?,'it-preview',?,?,?)",
    [`ms-${key}`, subscriptionId, customerRow, row.merchantProductId],
  );
  const seats = team?.quote.quantity ?? 1;
  const paid = {
    stripeSubscriptionId: subscriptionId,
    status: "active" as const,
    seats,
    seatsReported: true,
    initialKind: team ? ("team" as const) : ("individual" as const),
    currentPeriodEnd: team?.snapshot.currentPeriodEnd ?? row.periodEnd,
    stripeCustomerId: customerId,
    event: { id: `evt_${key}`, createdAt: 1, observedAt: 1, kind: "checkout" as const },
  };
  const { id } = await persistCheckoutSubscription(
    {
      merchantSubscriptionId: `ms-${key}`,
      organizationId: row.organizationId,
      productId: row.productId,
      buyerId: row.userId,
      ...(team
        ? { teamCheckout: verifyTeamPurchase(team.signed, team.snapshot, team.expanded).receipt }
        : {}),
      snapshot: { ...paid, status: "incomplete", currentPeriodEnd: null },
    },
    writer,
  );
  const activated = await teamStore.reconcile(paid, {
    owner: "cb",
    stripeCustomerId: customerId,
  });
  assert.equal(activated.status, "applied");
  return { id, subscriptionId, customerId, seats };
}
/** The kept subscription's whole row, to show that nothing in it moved. */
const storedRow = (id: string) => rows("SELECT * FROM egghead_Subscription WHERE id=?", [id]);
const liveSeats = async (userId: string) =>
  (
    await rows("SELECT sourceId FROM egghead_Entitlement WHERE userId=? AND deletedAt IS NULL", [
      userId,
    ])
  ).map((row) => row["sourceId"]);
const membershipsOf = (userId: string) =>
  rows("SELECT id FROM egghead_OrganizationMembership WHERE userId=? ORDER BY id", [userId]);

for (const order of orders)
  void test(`a held duplicate ${order.join(", then ")} leaves the fulfilled seat; its cancel retries and its refund alerts, because it has no row`, async () => {
    const buyer = await guest("cancel-held");
    const extra = secondSession(buyer);
    await deliver(buyer);
    assert.deepEqual((await deliver(extra)).held, ["signup-park-overlap"]);
    const [user] = await usersFor(buyer.email);
    const userId = z.string().parse(user?.["id"]);
    const seats = await liveSeats(userId);
    assert.equal(seats.length, 1);
    await mapInOrder(order, async (step) => {
      // The cancel retries until Inngest's retries run out, then alerts
      // not-ready-retries-exhausted (subscription-inngest.test.ts covers that).
      assert.deepEqual(
        await afterCancel(extra, step),
        step === "canceled"
          ? { status: "retry", alerts: [] }
          : { status: "skipped", alerts: ["unmatched-billing-signal"] },
      );
      assert.deepEqual(await liveSeats(userId), seats);
      assert.equal(await hasLibraryAccess(userId), true);
    });
    assert.deepEqual((await deliver(extra)).held, ["signup-park-overlap"]);
    assert.deepEqual(await liveSeats(userId), seats);
    // Canceling the kept one does end access.
    assert.deepEqual(await afterCancel(buyer, "canceled"), { status: "applied", alerts: [] });
    assert.equal(await hasLibraryAccess(userId), false);
  });

for (const sameCustomer of [true, false])
  for (const order of orders)
    void test(`one of two individual subscriptions ${order.join(", then ")} keeps the other's seat (same customer ${sameCustomer})`, async () => {
      const buyer = await guest("cancel-extra");
      await deliver(buyer);
      const [user] = await usersFor(buyer.email);
      const userId = z.string().parse(user?.["id"]);
      const [kept] = await liveSeats(userId);
      const keptId = z.string().parse(kept);
      const extra = await extraOf(keptId, sameCustomer);
      assert.deepEqual(new Set(await liveSeats(userId)), new Set([keptId, extra.id]));
      const memberships = await membershipsOf(userId);
      const keptRow = await storedRow(keptId);
      await mapInOrder(order, async (step) => {
        assert.deepEqual(await afterCancel(extra, step), { status: "applied", alerts: [] });
        assert.deepEqual(await liveSeats(userId), [keptId]);
        assert.deepEqual(await membershipsOf(userId), memberships);
        assert.deepEqual(await storedRow(keptId), keptRow);
        assert.equal(await hasLibraryAccess(userId), true);
      });
    });

for (const signedIn of [true, false])
  for (const sameCustomer of [true, false])
    for (const order of orders)
      void test(`one of two teams ${order.join(", then ")} keeps the other's owner and member (signed in ${signedIn}, same customer ${sameCustomer})`, async () => {
        const bought = await teamFixture(signedIn);
        const { subscriptionId, userId } = await bought.fulfill();
        await teamStore.reconcile(bought.snapshot, bought.ownership);
        const extra = await extraOf(subscriptionId, sameCustomer, paidTeam(bought.quote));
        const [member, onlyExtra] = [randomUUID(), randomUUID()];
        await pool.query("INSERT INTO egghead_User (id,email) VALUES (?,?),(?,?)", [
          member,
          `${member}@example.invalid`,
          onlyExtra,
          `${onlyExtra}@example.invalid`,
        ]);
        const seat = (id: string, to: string) =>
          teamStore.assignSeat({ subscriptionId: id, ownerId: userId, userId: to }, null);
        assert.equal((await seat(subscriptionId, member)).status, "assigned");
        assert.equal((await seat(extra.id, member)).status, "assigned");
        assert.equal((await seat(extra.id, onlyExtra)).status, "assigned");
        const access = () =>
          Promise.all([userId, member, onlyExtra].map((id) => hasLibraryAccess(id)));
        assert.deepEqual(await access(), [true, true, true]);
        const memberships = await membershipsOf(member);
        const keptRow = await storedRow(subscriptionId);
        await mapInOrder(order, async (step) => {
          assert.deepEqual(await afterCancel(extra, step), { status: "applied", alerts: [] });
          // Someone invited only to the canceled team loses their seat.
          assert.deepEqual(await access(), [true, true, false]);
          assert.deepEqual(await membershipsOf(member), memberships);
          assert.deepEqual(await storedRow(subscriptionId), keptRow);
          assert.equal((await getOwnedTeamSubscription(userId))?.usedSeats, 2);
        });
      });

void test("signup copies each open address refusal to its new account once", async (t) => {
  const buyer = await guest("optout");
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = "synthetic-marketing";
  await pool.query(
    readFileSync(
      new URL("../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql", import.meta.url),
      "utf8",
    ),
  );
  try {
    const warn = t.mock.method(console, "error", () => {});
    await mapInOrder(["missing", "malformed", "different"], async (mode) => {
      if (mode !== "missing")
        await pool.query("INSERT INTO egghead_MarketingOptOut SET ?", [
          { ...markerRow("wrong"), ...(mode === "malformed" ? { identifier: "?" } : {}) },
        ]);
      const paid = await guest("key-" + mode);
      await pool.execute(
        "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES (?,?,'address',?,'test',NOW())",
        [mode, mode, await suppressionHmac(paid.email, "synthetic-marketing")],
      );
      warn.mock.resetCalls();
      await deliver(paid);
      const [user] = await usersFor(paid.email);
      const userId = z.string().parse(user?.["id"]);
      assert.equal((await subscriptionsFor(userId)).length, 1);
      assert.equal((await liveSeats(userId)).length, 1);
      assert.equal(await hasLibraryAccess(userId), true);
      assert.deepEqual(await rows("SELECT id FROM egghead_MarketingOptOut WHERE kind='user'"), []);
      assert.deepEqual(
        warn.mock.calls.map((c) => c.arguments),
        [["marketing_copy_failed count=1 alert=marketing-copy"]],
      );
      await pool.query("DELETE FROM egghead_MarketingOptOut WHERE kind='key'");
    });
    await pool.query("INSERT INTO egghead_MarketingOptOut SET ?", [
      markerRow("synthetic-marketing"),
    ]);
    const address = await suppressionHmac(buyer.email, "synthetic-marketing");
    await pool.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,endedAt) VALUES ('one','first','address',?,'test',UTC_TIMESTAMP(3),NULL),('two','second','address',?,'test',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",
      [address, address],
    );
    // Hold the copy on its source row, then interrupt just that statement.
    const holder = await pool.getConnection();
    const id = randomUUID();
    const before = await state(buyer);
    try {
      await holder.beginTransaction();
      await holder.query("SELECT id FROM egghead_MarketingOptOut WHERE id='one' FOR UPDATE");
      const refused = assert.rejects(fulfil(buyer, { ...deps(), newUserId: () => id }));
      const deadline = Date.now() + 5000;
      const interrupt = async (): Promise<void> => {
        const [copy] = await rows(
          "SELECT id FROM information_schema.processlist WHERE db=database() AND info LIKE 'INSERT INTO egghead_MarketingOptOut %'",
        );
        if (copy) {
          const connection = z.coerce.number().int().positive().parse(copy["id"]);
          await holder.query("KILL QUERY " + connection);
          return;
        }
        if (Date.now() > deadline) assert.fail("Copy did not start");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return interrupt();
      };
      await interrupt();
      await refused;
    } finally {
      await holder.rollback();
      holder.release();
    }
    assert.deepEqual(await state(buyer), before);
    assert.deepEqual(await usersFor(buyer.email), []);
    assert.deepEqual(await subscriptionsFor(id), []);
    assert.deepEqual(
      await rows("SELECT id FROM egghead_OrganizationMembership WHERE userId=?", [id]),
      [],
    );
    assert.deepEqual(await rows("SELECT id FROM egghead_Entitlement WHERE userId=?", [id]), []);
    const order = await fulfil(buyer);
    assert.equal((await usersFor(buyer.email)).length, 1);
    assert.equal((await subscriptionsFor(order.userId)).length, 1);
    assert.equal(
      (await rows("SELECT id FROM egghead_OrganizationMembership WHERE userId=?", [order.userId]))
        .length,
      1,
    );
    await fulfil(buyer);
    assert.deepEqual(
      await rows(
        "SELECT originalId, source FROM egghead_MarketingOptOut WHERE kind='user' AND identifier=?",
        [order.userId],
      ),
      [{ originalId: "one", source: "test" }],
    );

    const team = await teamFixture(false);
    await pool.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('team','team','address',?,'test',NOW())",
      [await suppressionHmac(team.email, "synthetic-marketing")],
    );
    await pool.query(`CREATE TRIGGER retry_copy BEFORE INSERT ON egghead_MarketingOptOut FOR EACH ROW
      BEGIN
        IF NEW.identifier = 'first-attempt' THEN
          SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'retry';
        END IF;
      END`);
    let attempts = 0;
    try {
      const { userId } = await fulfillTeamCheckout(team.signed, team.snapshot, team.expanded, {
        ...deps(),
        newUserId: () => (++attempts === 1 ? "first-attempt" : randomUUID()),
      });
      assert.equal(attempts, 2);
      assert.deepEqual(
        (await usersFor(team.email)).map((row) => row["id"]),
        [userId],
      );
      assert.equal((await subscriptionsFor(userId)).length, 1);
      assert.deepEqual(
        await rows("SELECT identifier FROM egghead_MarketingOptOut WHERE originalId='team'"),
        [{ identifier: userId }],
      );
    } finally {
      await pool.query("DROP TRIGGER retry_copy");
    }
  } finally {
    delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
    delete process.env["EGGHEAD_MARKETING_HMAC_KEY"];
    await pool.query("RENAME TABLE egghead_MarketingOptOut TO signup_test_optouts");
  }
});

// The signup index sealed for good: the whole sale through the production ports (the
// emailed start, the click, the payment's delivery, access), on an index the real loader
// wrote days ago. Only Stripe is synthetic, so the seal's question to it is a real call.
const { LEGACY_INDEX_SEAL_ENV } = await import("../apps/web/src/signup/signup-route");
const { runtimeSignupStartDeps } = await import("../apps/web/src/signup/native-signup-runtime");
const { runtimeSignupCheckoutDeps } =
  await import("../apps/web/src/signup/native-signup-checkout-runtime");
const { legacyIdentityIndexWriter } = await import("../apps/web/src/signup/legacy-identity-index");
const { legacyIdentityKey, suppressionKeyFingerprint } =
  await import("../apps/web/src/signup/legacy-identity-hmac");
const { applyLegacyIdentityLoad, exportFileSha256, planLegacyIdentityLoad } =
  await import("../apps/web/src/signup/legacy-identity-load");
const { EndedPlanUnreadError } = await import("../apps/web/src/subscriptions/pilot");
const DAY_MS = 24 * 60 * 60 * 1000;
const oldPlanItems = {
  data: [{ price: { product: EGGHEAD_STRIPE_CATALOGUE.products[0], id: "price_rails" } }],
  has_more: false,
};
const INDEX_TABLES = ["Index", "IndexRun", "IndexLock", "Erasure"] as const;

type BookedCustomer = { id: string; email: string; metadata: Record<string, string> };
const stripeCustomer = (found: BookedCustomer) => ({
  ...found,
  object: "customer",
  livemode: false,
  balance: 0,
});
/** Every Stripe client of this process reads these books until the test ends. */
function stripeBooks(
  services: ReturnType<typeof localServices>,
  onEnd: (undo: () => void) => void,
) {
  const { stripe } = services.payments;
  const books = {
    down: false,
    /** Stripe goes down after this many more answers. */
    answers: Infinity,
    searchDown: false,
    customers: new Array<BookedCustomer>(),
    plans: new Array<{ customer: string }>(),
    sessions: new Map<string, { id: string; customer: string }>(),
  };
  const page = async (data: readonly unknown[]) => {
    if (books.down || books.answers-- <= 0) throw new Error("synthetic Stripe outage");
    return { data, has_more: false };
  };
  const byEmail = (matches: (email: string) => boolean) =>
    page(books.customers.filter(({ email }) => matches(email)).map((each) => stripeCustomer(each)));
  const stubs: readonly (readonly [object, Record<string, unknown>])[] = [
    [
      stripe.customers,
      {
        list: ({ email }: { email: string }) => byEmail((each) => each === email),
        // Unlike the list, it finds other spellings too.
        search: async ({ query }: { query: string }) => {
          if (books.searchDown) throw new Error("synthetic search outage");
          return byEmail((each) => query === `email:${JSON.stringify(each.toLowerCase())}`);
        },
        create: async ({ email, metadata }: Pick<BookedCustomer, "email" | "metadata">) => {
          const made = { id: `cus_${RUN}_${++sequence}`, email, metadata };
          books.customers.push(made);
          return stripeCustomer(made);
        },
        retrieve: async (id: string) => {
          const found = books.customers.find((each) => each.id === id);
          assert.ok(found);
          return stripeCustomer(found);
        },
      },
    ],
    [
      stripe.subscriptions,
      {
        list: (query: { customer: string }) =>
          page(books.plans.filter((plan) => plan.customer === query.customer)),
      },
    ],
    [stripe.invoices, { list: () => page([]) }],
    [stripe.prices, { retrieve: async () => proFixturePrice("monthly") }],
    [stripe.products, { retrieve: async () => proFixtureProduct }],
    [
      stripe.checkout.sessions,
      {
        create: async (body: Record<string, unknown> & { customer: string }) => {
          const id = `cs_test_${RUN}_${++sequence}`;
          const session = {
            client_reference_id: body["client_reference_id"],
            metadata: body["metadata"],
            expires_at: body["expires_at"],
            customer: body.customer,
            id,
            url: `https://checkout.stripe.com/${id}`,
            status: "open",
            livemode: false,
            created: Math.floor(Date.now() / 1000),
            amount_total: proSeatCents("monthly", 1),
            subscription: null,
            payment_intent: null,
          };
          books.sessions.set(id, session);
          return session;
        },
        retrieve: async (id: string) => books.sessions.get(id),
        list: (query: { customer: string }) =>
          page([...books.sessions.values()].filter((each) => each.customer === query.customer)),
      },
    ],
  ];
  for (const [resource, methods] of stubs) {
    // Each checkout builds its own client, and they share the resources' methods.
    const shared = z.instanceof(Object).parse(Object.getPrototypeOf(resource));
    const saved = Object.getOwnPropertyDescriptors(shared);
    Object.assign(shared, methods);
    onEnd(() => {
      for (const name of Object.keys(methods)) {
        const before = saved[name];
        if (before) Object.defineProperty(shared, name, before);
        else Reflect.deleteProperty(shared, name);
      }
    });
  }
  return books;
}

/** What the emailed start sends, by the production route and payment reads. */
const sealedStart = (email: string) =>
  planSignupStartEmail(
    { emailNormalized: email, plan: "monthly", origin: "http://localhost:3008" },
    {
      ...runtimeSignupStartDeps(),
      classicSells: () => false,
      reserveSend: async () => true,
      allowEmail: async () => true,
      existingUserId: (address) => existingUserId(pool, address),
      issueSignInLink: async () => "s".repeat(43),
      signInOrigin: async () => "http://localhost:3008",
    },
  );

for (const days of [4, 400])
  void test(`the signup index sealed ${days} days ago: every kind of buyer buys, and an old plan still counts`, async (t) => {
    const services = localServices((restore) => t.after(restore));
    const books = stripeBooks(services, (undo) => t.after(undo));
    const setSeal = (runId: string | null) => {
      if (runId === null) Reflect.deleteProperty(process.env, LEGACY_INDEX_SEAL_ENV);
      else process.env[LEGACY_INDEX_SEAL_ENV] = runId;
    };
    process.env["EGGHEAD_LEGACY_IDENTITY_HMAC_KEY"] = "c4".repeat(32);
    const ddl = readFileSync(
      new URL("../apps/web/src/signup/migrations/0001-legacy-identity-index.sql", import.meta.url),
      "utf8",
    )
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);
    const connection = await pool.getConnection();
    // Another test here needs a database without them.
    t.after(async () => {
      setSeal(null);
      Reflect.deleteProperty(process.env, "EGGHEAD_LEGACY_IDENTITY_HMAC_KEY");
      await mapInOrder(INDEX_TABLES, (name) =>
        connection.query(`DROP TABLE IF EXISTS egghead_LegacyIdentity${name}`),
      );
      connection.release();
    });
    await mapInOrder(ddl, (statement) => connection.query(statement));
    const suppressionKey = z.string().parse(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
    await connection.query(
      "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ?, lastErasureAppliedAt = 1, lastErasureRunSha256 = ? WHERE id = 1",
      [await suppressionKeyFingerprint(suppressionKey), "0".repeat(64)],
    );

    const person = (label: string) => `${RUN}-seal${days}-${label}@example.invalid`;
    const oldId = {
      quiet: railsId(),
      ended: railsId(),
      running: railsId(),
      member: railsId(),
      spelled: railsId(),
    };
    const loadedAt = Date.now() - days * DAY_MS;
    const loaded = await applyLegacyIdentityLoad(
      legacyIdentityIndexWriter(connection),
      await planLegacyIdentityLoad(
        Object.entries(oldId).map(([label, id]) => ({
          railsUserId: parseRailsUserId(id),
          email: person(label),
          // Rails still has an open plan row for everyone but this one.
          hasLiveRailsSubscription: label !== "quiet",
        })),
        await legacyIdentityKey(process.env),
        suppressionKey,
      ),
      {
        inputSha256: exportFileSha256(`${RUN}-${days}`),
        startedAt: loadedAt - 1000,
        exportCapturedAt: loadedAt - 1000,
        batchSize: 100,
        now: () => loadedAt,
      },
    );
    const oldPlan = (
      label: string,
      status: string,
      ended: number | null,
      email = person(label),
    ) => {
      const customer = `cus_${RUN}_seal${days}_${label}`;
      books.customers.push({ id: customer, email, metadata: {} });
      const plan = { id: `sub_${customer}`, status, ended_at: ended, metadata: {}, customer };
      books.plans.push(Object.assign(plan, { items: oldPlanItems }));
    };
    oldPlan("ended", "canceled", Math.floor(Date.now() / 1000) - 86_400);
    oldPlan("running", "active", null);
    oldPlan("member", "canceled", Math.floor(Date.now() / 1000) - 86_400);
    oldPlan("spelled", "active", null, person("spelled").toUpperCase());

    // Without the seal this index is too old, and nobody can buy.
    assert.deepEqual(await sealedStart(person("new")), {
      kind: "checkout_unavailable",
      url: "http://localhost:3008/pricing",
    });
    setSeal(loaded.runId);

    /** The start's link clicked, paid at Stripe: what the delivery then reads. */
    const click = async (email: string, meanwhile = () => {}) => {
      const plan = await sealedStart(email);
      assert.ok(plan?.kind === "continue_checkout", JSON.stringify(plan?.kind));
      meanwhile();
      const restarted: string[] = [];
      const outcome = await continueSignupCheckout(
        {
          linkToken: linkCodeIn(new URL(plan.url).hash),
          selection: {
            plan: "monthly",
            country: "US",
            priceId: "egghead-pro-monthly",
            origin: "http://localhost:3008",
            quotedCents: String(proSeatCents("monthly", 1)),
          },
        },
        {
          ...runtimeSignupCheckoutDeps("http://localhost:3008"),
          restart: async ({ emailNormalized }) => {
            restarted.push(emailNormalized);
          },
        },
      );
      return { outcome, restarted };
    };
    const pay = async (email: string): Promise<Guest> => {
      const { outcome } = await click(email);
      assert.ok(outcome.kind === "redirect", JSON.stringify(outcome));
      const identityHmac = await signupIdentityHmac(email);
      const [intent] = await rows(
        "SELECT intentId, sessionId FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
        [identityHmac],
      );
      const sessionId = z.string().parse(intent?.["sessionId"]);
      const session = books.sessions.get(sessionId);
      assert.ok(session && outcome.url.endsWith(sessionId));
      const buyer = {
        email,
        identityHmac,
        intentId: z.string().parse(intent?.["intentId"]),
        sessionId,
        customerId: session.customer,
        subscriptionId: `sub_${RUN}_${++sequence}`,
      };
      // The plan just bought is at Stripe under this address before we know of it.
      const { subscription } = expanded(buyer);
      books.plans.push(Object.assign(subscription, { status: "active", ended_at: null }));
      return buyer;
    };
    const arrives = (buyer: Guest) =>
      deliver(buyer, expanded(buyer), { deps: fulfilment.runtimeNativeFulfillmentDeps() });
    const hasAccess = async (buyer: Guest, railsUserId: string | null) => {
      const { outcome, held } = await arrives(buyer);
      assert.deepEqual(held, []);
      assert.ok("subscriptionId" in outcome && outcome.subscriptionId);
      const [user, ...others] = await rows(
        "SELECT id, CAST(legacyRailsUserId AS CHAR) AS railsUserId FROM egghead_User WHERE email = ?",
        [buyer.email],
      );
      assert.deepEqual([user?.["railsUserId"], others], [railsUserId, []]);
      assert.equal(await hasLibraryAccess(z.string().parse(user?.["id"])), true);
      assert.equal((await state(buyer))?.["state"], "fulfilled");
    };

    await hasAccess(await pay(person("new")), null);
    await hasAccess(await pay(person("quiet")), oldId.quiet);

    // The mark says "paying on the old site", and Stripe says that plan is over. Stripe
    // goes down between the payment and its delivery: the order is delivered again, and
    // is never parked for Support.
    const returning = await pay(person("ended"));
    books.down = true;
    await assert.rejects(arrives(returning), EndedPlanUnreadError);
    assert.equal((await state(returning))?.["state"], "session_open");
    assert.equal((await usersFor(returning.email)).length, 0);
    books.down = false;
    // The live delivery's billing check asks the same route again. Whichever of its reads
    // Stripe doesn't answer, that is an error and never "they have another plan".
    const billing = () =>
      fulfilment
        .runtimeNativeFulfillmentDeps()
        .billingOverlap(returning.email, returning.customerId, returning.subscriptionId);
    books.answers = 1000;
    assert.equal(await billing(), false);
    const reads = 1000 - books.answers;
    assert.ok(reads >= 10);
    await mapInOrder([...Array(reads).keys()], async (answered) => {
      books.answers = answered;
      await assert.rejects(billing(), `after ${answered} answers`);
    });
    books.answers = Infinity;
    await hasAccess(returning, oldId.ended);

    // The same past member with an account here signs in to buy again. Checkout's billing
    // check finds the ended plan and asks the route, which must not refuse them for a row
    // that Rails never closed.
    const memberId = randomUUID();
    await pool.query("INSERT INTO egghead_User (id, email, fields) VALUES (?, ?, ?)", [
      memberId,
      person("member"),
      JSON.stringify({ legacyRailsUserId: oldId.member }),
    ]);
    assert.equal((await sealedStart(person("member")))?.kind, "sign_in");
    const memberBilling = () =>
      checkoutBilling(
        services.payments.stripe,
        person("member"),
        { kind: "signed-in", userId: memberId },
        { readers: runtimeLapsedReturnerReaders },
      );
    assert.equal(await memberBilling(), "lapsed");
    // While that plan still ran, signing in sold them no second one.
    const theirs = books.plans.filter((plan) => plan.customer.endsWith("_member"));
    assert.equal(theirs.length, 1);
    const before = { status: "canceled", ended_at: Math.floor(Date.now() / 1000) - 86_400 };
    for (const plan of theirs) Object.assign(plan, { status: "active", ended_at: null });
    assert.deepEqual(await memberBilling(), { refused: "stripe-history" });
    for (const plan of theirs) Object.assign(plan, before);
    assert.equal(await memberBilling(), "lapsed");
    // Access from the import counts, and only that of the account with this Rails id.
    const grantImported = (userId: string) =>
      pool.query(
        "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, expiresAt) VALUES (?, 'egghead_all_access_subscription', ?, 'rails_account_subscription', ?, DATE_ADD(NOW(), INTERVAL 1 DAY))",
        [userId, userId, userId],
      );
    const bystanderId = randomUUID();
    await pool.query("INSERT INTO egghead_User (id, email, fields) VALUES (?, ?, ?)", [
      bystanderId,
      person("bystander"),
      JSON.stringify({ legacyRailsUserId: railsId() }),
    ]);
    await grantImported(bystanderId);
    assert.equal(await memberBilling(), "lapsed");
    await grantImported(memberId);
    assert.deepEqual(await memberBilling(), { refused: "stripe-history" });

    // Still paying for the old plan: no second one. The email says so, without a link to buy.
    // Stripe can have their address in another spelling, which only its search finds.
    const spelled = person("spelled");
    assert.equal((await sealedStart(spelled))?.kind, "checkout_help");
    books.searchDown = true;
    assert.equal((await sealedStart(spelled))?.kind, "checkout_unavailable");
    books.searchDown = false;
    const running = person("running");
    assert.deepEqual(await sealedStart(running), {
      kind: "checkout_help",
      url: "http://localhost:3008/login",
    });
    // Stripe can't be asked: they hear that they can try again later.
    books.down = true;
    assert.deepEqual(await sealedStart(running), {
      kind: "checkout_unavailable",
      url: "http://localhost:3008/pricing",
    });
    books.down = false;
    // The old plan ends, and the same person can buy. No load had to run for it.
    const setRunning = (runs: boolean) => {
      const over = { status: "canceled", ended_at: Math.floor(Date.now() / 1000) - 60 };
      for (const plan of books.plans)
        if (plan.customer.endsWith("_running"))
          Object.assign(plan, runs ? { status: "active", ended_at: null } : over);
    };
    // The click asks again: a link sent while it was over opens no payment page once the
    // plan runs again, or while Stripe can't be asked.
    const sessionsBefore = books.sessions.size;
    await mapInOrder(["runs", "unread"], async (at) => {
      setRunning(false);
      const clicked = await click(running, () => {
        setRunning(at === "runs");
        books.down = at === "unread";
      });
      books.down = false;
      assert.deepEqual(clicked, { outcome: { kind: "check_email" }, restarted: [running] }, at);
    });
    assert.equal(books.sessions.size, sessionsBefore);
    setRunning(false);
    await hasAccess(await pay(running), oldId.running);
  });
