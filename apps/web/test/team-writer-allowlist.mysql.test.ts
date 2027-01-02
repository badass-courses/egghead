// Real MySQL 8.0.37 constrained-writer proof for production team writes:
// runs the REAL `write-policy.ts` (`EGGHEAD_TEAM_WRITES_ENABLED=1`) and REAL
// `writer-connection.ts` SQL allowlist (`writer-statements.ts`) end-to-end across:
//   - default-off rejection when `EGGHEAD_TEAM_WRITES_ENABLED` is unset/0/true
//   - allowlist enforcement (unreviewed SQL rejected)
//   - guest & signed-in team checkout attempts (create, recover, pinTeamExpiry,
//     readback, park, manual recovery via `egghead_PaymentResolution`, resume)
//   - team fulfillment (`fulfillTeamCheckout` + replay) with sales paused
//   - team roster store (`owns`, `assignSeat`, `prepareReduction`, `removeSeat`)
//     with sales paused
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MEMBERSHIP_ORIGIN } from "@egghead/core/membership-offer";
import { quoteTeam } from "@egghead/core/team-offer";
import { paidTeam } from "../../../scripts/team-checkout-fixture";
import { proFixturePrice } from "../../../scripts/subscription-pro-fixture";
import { closeEggheadDatabase } from "../src/db/adapter";
import { assertLocalDockerDatabaseUrl, getEggheadMysqlPool } from "../src/db/local-docker";
import { issueSignupCheckoutLink, teamSignupInbox } from "../src/signup/native-signup-intent-store";
import { signupIdentityHmac } from "../src/signup/native-signup-runtime";
import { FixedMessageError, KNOWN_FIXED_ERROR_MESSAGES } from "../src/subscriptions/alerts";
import { checkoutSubscriptionId } from "../src/subscriptions/checkout-row";
import { CHECKOUT_RESERVATION_FIELD } from "../src/subscriptions/checkout-reservation";
import { getMembershipDatabase, getMembershipSqlClient } from "../src/subscriptions/database";
import { ensurePersonalOrganization } from "../src/subscriptions/personal-organization";
import { createSubscriptionStore } from "../src/subscriptions/store";
import { getOwnedTeamSubscription } from "../src/subscriptions/team";
import { paymentKeys } from "../src/subscriptions/team-attempt";
import {
  advancePaymentAttempt,
  pinTeamExpiry,
  reservePaymentAttempt,
} from "../src/subscriptions/team-attempt-store";
import { fulfillTeamCheckout } from "../src/subscriptions/team-checkout-store";
import { teamEvidence } from "../src/subscriptions/team-fulfillment";
import { recordHeldTeamOrder } from "../src/subscriptions/team-hold";
import { teamEntryReady } from "../src/subscriptions/team-review";
import { assertTeamWritesAllowed, teamWritesAllowed } from "../src/subscriptions/write-policy";

// Only `production.ts` is stubbed so `subscriptionWriterOptions()` binds to the
// disposable loopback *_test database instead of PlanetScale. `write-policy.ts`,
// `writer-connection.ts`, and `writer-statements.ts` all run UNMOCKED.
vi.mock("../src/subscriptions/production", () => ({
  productionWriterRequested: () => true,
  subscriptionWriterOptions: () => {
    localOnly();
  },
  productionSalesConfigured: () => true,
}));

function localOnly() {
  const url = process.env["SUBSCRIPTION_MYSQL_URL"];
  assert.ok(url && url === process.env["DATABASE_URL"]);
  const target = assertLocalDockerDatabaseUrl(url);
  assert.ok(target.runtime === "local" && target.database.endsWith("_test"));
}

const rowsSchema = z.array(z.record(z.string(), z.unknown()));

async function queryRows(sql: string, values: unknown[] = []) {
  const [result] = await getEggheadMysqlPool().query(sql, values);
  return rowsSchema.parse(result);
}

function stubProductionEnv(overrides: Record<string, string | undefined> = {}) {
  const key = "a".repeat(64);
  const price = proFixturePrice("annual");
  for (const [name, value] of Object.entries({
    DATABASE_URL: process.env["SUBSCRIPTION_MYSQL_URL"],
    EGGHEAD_RUNTIME: "local",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
    EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: "1",
    EGGHEAD_TEAM_CHECKOUT_ENABLED: "1",
    EGGHEAD_TEAM_WRITES_ENABLED: "1",
    EGGHEAD_NATIVE_SIGNUP_ENABLED: "1",
    EGGHEAD_SUBSCRIPTION_PRODUCT_ID: "egghead-pro",
    EGGHEAD_PRO_PRODUCT: price.product,
    EGGHEAD_PRO_ANNUAL_PRICE: price.id,
    NEXT_PUBLIC_APP_URL: MEMBERSHIP_ORIGIN,
    STRIPE_WEBHOOK_SECRET: key,
    ...overrides,
  })) {
    vi.stubEnv(name, value);
  }
}

function fulfillmentDeps(db: ReturnType<typeof getMembershipDatabase>, cbUserExists: boolean) {
  return {
    db,
    live: true,
    env: process.env,
    now: () => new Date(),
    newUserId: () => randomUUID(),
    identityHmac: signupIdentityHmac,
    isSuppressed: async () => false,
    existingUserHasMembership: async () => false,
    billingOverlap: async () => false,
    routeReaders: {
      cbUserExists: async () => cbUserExists,
      isFormerAddress: async () => false,
      isSuppressed: async () => false,
      isLifted: async () => false,
      railsIdHeldByOtherCbUser: async () => false,
      legacyIndex: {
        lookup: async () => [],
        newestCompletedRun: async () => ({
          seq: 1,
          completedAt: Date.now(),
          keyFingerprint: "k",
        }),
        keyFingerprint: async () => "k",
      },
    },
  };
}

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", process.env["SUBSCRIPTION_MYSQL_URL"]);
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  localOnly();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("DATABASE_URL", process.env["SUBSCRIPTION_MYSQL_URL"]);
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
});

afterAll(async () => {
  await closeEggheadDatabase();
  vi.unstubAllEnvs();
});

describe("Constrained membership writer allowlist proof for production team writes", () => {
  it.each([undefined, "0", "true"])(
    "refuses team writes by default when EGGHEAD_TEAM_WRITES_ENABLED is %s",
    async (flag) => {
      stubProductionEnv({ EGGHEAD_TEAM_WRITES_ENABLED: flag });
      expect(teamWritesAllowed()).toBe(false);
      expect(() => assertTeamWritesAllowed()).toThrow("Team changes are closed");
      const db = getMembershipDatabase();
      const store = createSubscriptionStore(db, Date.now, async () => true);
      await expect(store.owns({ subscriptionId: "sub_closed" })).rejects.toThrow(
        "Team changes are closed",
      );
      await expect(
        store.assignSeat({ subscriptionId: "sub_closed", ownerId: "o", userId: "u" }, null),
      ).rejects.toThrow("Team changes are closed");
      await expect(
        store.removeSeat({ subscriptionId: "sub_closed", ownerId: "o", userId: "u" }),
      ).rejects.toThrow("Team changes are closed");
      await expect(
        store.renewInvites({ subscriptionId: "sub_closed", ownerId: "o" }),
      ).rejects.toThrow("Team changes are closed");
      await expect(
        store.prepareReduction({
          subscriptionId: "sub_closed",
          ownerId: "o",
          seats: 2,
          retainedUserIds: ["o"],
        }),
      ).rejects.toThrow("Team changes are closed");
    },
  );

  it("actively enforces the SQL statement allowlist on the guarded pool", async () => {
    stubProductionEnv({ EGGHEAD_TEAM_WRITES_ENABLED: "1" });
    expect(teamWritesAllowed()).toBe(true);
    await expect(
      getMembershipSqlClient().query("SELECT * FROM egghead_User LIMIT 1"),
    ).rejects.toThrow("Statement outside the membership writer");
  });

  it("executes guest team checkout attempt, manual payment resolution, fulfillment, and replay with zero allowlist rejections", async () => {
    stubProductionEnv({ EGGHEAD_TEAM_WRITES_ENABLED: "1" });
    const db = getMembershipDatabase();
    const store = createSubscriptionStore(db, Date.now, async () => true);
    const price = proFixturePrice("annual");
    const quote = quoteTeam(
      { interval: "annual", quantity: 3 },
      { country: "US", mode: "live", pinnedPrice: price.id },
    );
    assert.ok(quote);

    const suffix = randomBytes(8).toString("hex");
    const email = `guest-allowlist-${suffix}@example.invalid`;
    const now = new Date();
    const identityHmac = await signupIdentityHmac(email);

    // 1. Issue link, read inbox, reserve attempt, pin expiry
    const link = await issueSignupCheckoutLink(db, { identityHmac, emailNormalized: email, now });
    assert.equal(link.kind, "issued");
    expect(await teamSignupInbox(db, link.linkToken, now)).toBe(email);

    const reserved = await reservePaymentAttempt(db, {
      buyer: { kind: "guest", linkToken: link.linkToken },
      email,
      order: { kind: "team", quote },
      now,
    });
    assert.equal(reserved.kind, "create");
    const { attempt } = reserved;

    const expiresAt = await pinTeamExpiry(db, attempt, undefined, () => now);
    assert.ok(expiresAt && expiresAt > Math.floor(now.getTime() / 1000));

    const order = paidTeam(quote, undefined, attempt.intentId, email, suffix);
    const baseObservation = {
      attemptId: attempt.pin.id,
      orderKey: attempt.pin.orderKey,
      sessionId: order.session.id,
      quantity: quote.quantity,
      totalCents: quote.totalCents,
      pinnedPrice: quote.pinnedPrice,
      mode: "live" as const,
      currency: quote.currency,
    };

    // 2. Advance: pay_open -> held (paid_pending) -> pay_parked -> manual review resume_fulfillment
    expect(
      await advancePaymentAttempt(
        db,
        attempt,
        {
          kind: "readback",
          session: { ...baseObservation, status: "open", paymentStatus: "unpaid", expiresAt },
        },
        now,
      ),
    ).toBe("pay_open");
    // As the checkout function runs it, buyer lookup included.
    const record = () =>
      recordHeldTeamOrder(order.session.id, {
        db: getMembershipDatabase,
        readSession: async () => order.expanded,
        now: () => now,
      });
    expect(await record()).toBe("held");
    expect(
      await advancePaymentAttempt(
        db,
        attempt,
        { kind: "parked", sessionId: order.session.id },
        now,
      ),
    ).toBe("pay_parked");

    expect(
      await advancePaymentAttempt(
        db,
        attempt,
        {
          kind: "review",
          proof: {
            outcome: "resume_fulfillment",
            sessionId: order.session.id,
            reviewer: "op_slice4",
            reason: "case_guest_resume",
          },
        },
        now,
      ),
    ).toBe("paid_pending");

    const resolutions = await queryRows(
      "SELECT attemptId, outcome, reviewer, reason FROM egghead_PaymentResolution WHERE attemptId = ?",
      [attempt.pin.id],
    );
    expect(resolutions).toEqual([
      {
        attemptId: attempt.pin.id,
        outcome: "resume_fulfillment",
        reviewer: "op_slice4",
        reason: "case_guest_resume",
      },
    ]);

    // 3. Pause new team sales while keeping EGGHEAD_TEAM_WRITES_ENABLED=1:
    //    fulfillment, replay, and reconciliation must still succeed cleanly.
    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "0");
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "0");

    const deps = fulfillmentDeps(db, false);
    const signedRef = {
      id: order.session.id,
      customer: order.customer.id,
      subscription: order.subscription.id,
      metadata: {
        ...order.session.metadata,
        egghead_team_evidence: teamEvidence({ ...order.expanded, invoice: order.invoice.id }),
      },
      amount_total: order.session.amount_total,
      amount_subtotal: order.session.amount_subtotal,
      status: order.session.status,
      payment_status: order.session.payment_status,
      currency: order.session.currency,
      livemode: true,
    };
    const first = await fulfillTeamCheckout(signedRef, order.snapshot, order.expanded, deps);
    const replay = await fulfillTeamCheckout(signedRef, order.snapshot, order.expanded, deps);
    expect(replay).toEqual(first);

    const reconciled = await store.reconcile(order.snapshot, {
      owner: "cb",
      stripeCustomerId: order.customer.id,
    });
    expect(reconciled).toMatchObject({
      status: "applied",
      subscriptionId: first.subscriptionId,
      assignedSeats: 1,
    });
  });

  it("executes signed-in recovery, fulfillment, and full team roster mutations (owns, assignSeat, prepareReduction, removeSeat) with sales paused", async () => {
    stubProductionEnv({ EGGHEAD_TEAM_WRITES_ENABLED: "1" });
    const db = getMembershipDatabase();
    const pool = getEggheadMysqlPool();
    const store = createSubscriptionStore(db, Date.now, async () => true);
    const price = proFixturePrice("annual");
    const quote = quoteTeam(
      { interval: "annual", quantity: 5 },
      { country: "US", mode: "live", pinnedPrice: price.id },
    );
    assert.ok(quote);

    const suffix = randomBytes(8).toString("hex");
    const ownerId = `owner-allowlist-${suffix}`;
    const ownerEmail = `owner-allowlist-${suffix}@example.invalid`;
    const now = new Date();

    await pool.query(
      "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
      [ownerId, ownerEmail],
    );
    const { organization } = await ensurePersonalOrganization({ id: ownerId, email: ownerEmail });

    // 1. First signed-in attempt -> recover -> pay_opening manual recovery (no_session_created after 23h)
    const firstReserved = await reservePaymentAttempt(db, {
      buyer: { kind: "signed", userId: ownerId, organizationId: organization.id },
      email: ownerEmail,
      order: { kind: "team", quote },
      now,
    });
    assert.equal(firstReserved.kind, "create");
    const recovered = await reservePaymentAttempt(db, {
      buyer: { kind: "signed", userId: ownerId, organizationId: organization.id },
      email: ownerEmail,
      order: { kind: "team", quote },
      now,
    });
    assert.equal(recovered.kind, "recover");

    const later = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    expect(
      await advancePaymentAttempt(
        db,
        firstReserved.attempt,
        {
          kind: "review",
          proof: {
            outcome: "no_session_created",
            checkoutKey: paymentKeys(firstReserved.attempt).checkout,
            verifiedAt: later,
            reviewer: "op_slice4",
            reason: "case_lost_create",
          },
        },
        later,
      ),
    ).toBe("pay_expired");

    // 2. Second signed-in attempt after recovery cleared the org reservation mirror
    const secondReserved = await reservePaymentAttempt(db, {
      buyer: { kind: "signed", userId: ownerId, organizationId: organization.id },
      email: ownerEmail,
      order: { kind: "team", quote },
      now: later,
    });
    assert.equal(secondReserved.kind, "create");
    const { attempt } = secondReserved;
    const expiresAt = await pinTeamExpiry(db, attempt, undefined, () => later);
    assert.ok(expiresAt);

    const order = paidTeam(
      quote,
      { userId: ownerId, organizationId: organization.id },
      attempt.pin.id,
      ownerEmail,
      suffix,
    );
    await pool.query(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,status) VALUES (?,?,'it-preview',?,1)",
      [`mc-allowlist-${suffix}`, ownerId, order.customer.id],
    );

    expect(
      await advancePaymentAttempt(
        db,
        attempt,
        {
          kind: "readback",
          session: {
            attemptId: attempt.pin.id,
            orderKey: attempt.pin.orderKey,
            sessionId: order.session.id,
            expiresAt,
            status: "open",
            paymentStatus: "unpaid",
            quantity: quote.quantity,
            totalCents: quote.totalCents,
            pinnedPrice: quote.pinnedPrice,
            mode: "live",
            currency: quote.currency,
          },
        },
        later,
      ),
    ).toBe("pay_open");
    // Held, then finished below: the lookup by account runs through the writer too.
    expect(
      await recordHeldTeamOrder(order.session.id, {
        db: getMembershipDatabase,
        readSession: async () => order.expanded,
        now: () => later,
      }),
    ).toBe("held");

    // 3. Pause team sales while keeping EGGHEAD_TEAM_WRITES_ENABLED=1:
    //    fulfill, reconcile, and run EVERY team roster mutation under the real allowlist.
    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "0");
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");

    const deps = fulfillmentDeps(db, true);
    const signedRef = {
      id: order.session.id,
      customer: order.customer.id,
      subscription: order.subscription.id,
      metadata: {
        ...order.session.metadata,
        egghead_team_evidence: teamEvidence({ ...order.expanded, invoice: order.invoice.id }),
      },
      amount_total: order.session.amount_total,
      amount_subtotal: order.session.amount_subtotal,
      status: order.session.status,
      payment_status: order.session.payment_status,
      currency: order.session.currency,
      livemode: true,
    };
    const fulfilled = await fulfillTeamCheckout(signedRef, order.snapshot, order.expanded, deps);
    expect(fulfilled.userId).toBe(ownerId);
    expect(await fulfillTeamCheckout(signedRef, order.snapshot, order.expanded, deps)).toEqual(
      fulfilled,
    );

    const reconciled = await store.reconcile(order.snapshot, {
      owner: "cb",
      stripeCustomerId: order.customer.id,
    });
    expect(reconciled).toMatchObject({
      status: "applied",
      subscriptionId: fulfilled.subscriptionId,
      assignedSeats: 1,
    });

    // Seed three teammate users
    const teammates = [1, 2, 3].map((n) => ({
      id: `member-${n}-${suffix}`,
      email: `member-${n}-${suffix}@example.invalid`,
    }));
    await Promise.all(
      teammates.map((member) =>
        pool.query(
          "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
          [member.id, member.email],
        ),
      ),
    );
    const [m1, m2, m3] = teammates;
    assert.ok(m1 && m2 && m3);

    // owns
    expect(await store.owns({ subscriptionId: fulfilled.subscriptionId })).toBe(true);

    // renewInvites (rewrites the subscription's fields and nothing else)
    expect(await store.renewInvites({ subscriptionId: fulfilled.subscriptionId, ownerId })).toEqual(
      { status: "renewed" },
    );

    // assignSeat (exercises multi-row IN and multi-row ON DUPLICATE KEY UPDATE)
    expect(
      await store.assignSeat(
        {
          subscriptionId: fulfilled.subscriptionId,
          ownerId,
          userId: m1.id,
        },
        null,
      ),
    ).toEqual({ status: "assigned" });
    expect(
      await store.assignSeat(
        {
          subscriptionId: fulfilled.subscriptionId,
          ownerId,
          userId: m2.id,
        },
        null,
      ),
    ).toEqual({ status: "assigned" });
    expect(
      await store.assignSeat(
        {
          subscriptionId: fulfilled.subscriptionId,
          ownerId,
          userId: m3.id,
        },
        null,
      ),
    ).toEqual({ status: "assigned" });

    // prepareReduction (retaining owner + m1 for a 2-seat reduction)
    expect(
      await store.prepareReduction({
        subscriptionId: fulfilled.subscriptionId,
        ownerId,
        seats: 2,
        retainedUserIds: [ownerId, m1.id],
      }),
    ).toEqual({ status: "invalid-selection" });

    // removeSeat (exercises departedUserIds: FOR UPDATE lock, FOR SHARE entitlement check,
    // DELETE lifecycle organization membership, entitlement rebuild, subscription update)
    expect(
      await store.removeSeat({
        subscriptionId: fulfilled.subscriptionId,
        ownerId,
        userId: m3.id,
      }),
    ).toEqual({ status: "removed" });
    expect(
      await store.removeSeat({
        subscriptionId: fulfilled.subscriptionId,
        ownerId,
        userId: m2.id,
      }),
    ).toEqual({ status: "removed" });

    // An advance selection cannot reserve seats.
    const roster = await getOwnedTeamSubscription(ownerId);
    expect(roster).toMatchObject({
      id: fulfilled.subscriptionId,
      ownerId,
      ownerHasSeat: true,
      usedSeats: 2,
      availableSeats: 3,
      totalSeats: 5,
    });
    expect(roster?.members.map((m) => m.userId).toSorted()).toEqual([m1.id, ownerId].toSorted());

    // Confirm removed teammates' lifecycle memberships were deleted cleanly
    const remainingMemberships = await queryRows(
      "SELECT userId FROM egghead_OrganizationMembership WHERE organizationId = ? AND userId IN (?, ?)",
      [organization.id, m2.id, m3.id],
    );
    expect(remainingMemberships).toEqual([]);
  });

  it("runs both audited manual payment recoveries (resume_fulfillment and no_session_created) after a sales pause while blocking new team starts", async () => {
    stubProductionEnv({ EGGHEAD_TEAM_WRITES_ENABLED: "1" });
    expect(teamEntryReady()).toBe(true);
    expect(teamWritesAllowed()).toBe(true);

    const db = getMembershipDatabase();
    const pool = getEggheadMysqlPool();
    const store = createSubscriptionStore(db, Date.now, async () => true);
    const price = proFixturePrice("annual");
    const guestQuote = quoteTeam(
      { interval: "annual", quantity: 3 },
      { country: "US", mode: "live", pinnedPrice: price.id },
    );
    const signedQuote = quoteTeam(
      { interval: "annual", quantity: 4 },
      { country: "US", mode: "live", pinnedPrice: price.id },
    );
    assert.ok(guestQuote && signedQuote);

    const suffix = randomBytes(8).toString("hex");
    const now = new Date();

    // 1. Before sales pause: park a paid guest order (pay_parked) and leave a
    //    signed-in lost-create order stuck in pay_opening.
    const guestEmail = `paused-resume-${suffix}@example.invalid`;
    const guestHmac = await signupIdentityHmac(guestEmail);
    const link = await issueSignupCheckoutLink(db, {
      identityHmac: guestHmac,
      emailNormalized: guestEmail,
      now,
    });
    assert.equal(link.kind, "issued");
    const guestReserved = await reservePaymentAttempt(db, {
      buyer: { kind: "guest", linkToken: link.linkToken },
      email: guestEmail,
      order: { kind: "team", quote: guestQuote },
      now,
    });
    assert.equal(guestReserved.kind, "create");
    const guestAttempt = guestReserved.attempt;
    const guestExpiresAt = await pinTeamExpiry(db, guestAttempt, undefined, () => now);
    assert.ok(guestExpiresAt);

    const guestOrder = paidTeam(guestQuote, undefined, guestAttempt.intentId, guestEmail, suffix);
    const guestObservation = {
      attemptId: guestAttempt.pin.id,
      orderKey: guestAttempt.pin.orderKey,
      sessionId: guestOrder.session.id,
      quantity: guestQuote.quantity,
      totalCents: guestQuote.totalCents,
      pinnedPrice: guestQuote.pinnedPrice,
      mode: "live" as const,
      currency: guestQuote.currency,
    };
    expect(
      await advancePaymentAttempt(
        db,
        guestAttempt,
        {
          kind: "readback",
          session: {
            ...guestObservation,
            status: "open",
            paymentStatus: "unpaid",
            expiresAt: guestExpiresAt,
          },
        },
        now,
      ),
    ).toBe("pay_open");
    expect(
      await advancePaymentAttempt(
        db,
        guestAttempt,
        {
          kind: "readback",
          session: { ...guestObservation, status: "complete", paymentStatus: "paid" },
        },
        now,
      ),
    ).toBe("paid_pending");
    expect(
      await advancePaymentAttempt(
        db,
        guestAttempt,
        { kind: "parked", sessionId: guestOrder.session.id },
        now,
      ),
    ).toBe("pay_parked");

    const ownerId = `paused-owner-${suffix}`;
    const ownerEmail = `paused-owner-${suffix}@example.invalid`;
    await pool.query(
      "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
      [ownerId, ownerEmail],
    );
    const { organization } = await ensurePersonalOrganization({ id: ownerId, email: ownerEmail });
    const stuckReserved = await reservePaymentAttempt(db, {
      buyer: { kind: "signed", userId: ownerId, organizationId: organization.id },
      email: ownerEmail,
      order: { kind: "team", quote: signedQuote },
      now,
    });
    assert.equal(stuckReserved.kind, "create");

    // Seed a fresh signed-in buyer who will try to start a new team checkout after pause
    const freshOwnerId = `paused-fresh-${suffix}`;
    const freshOwnerEmail = `paused-fresh-${suffix}@example.invalid`;
    await pool.query(
      "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
      [freshOwnerId, freshOwnerEmail],
    );
    const { organization: freshOrg } = await ensurePersonalOrganization({
      id: freshOwnerId,
      email: freshOwnerEmail,
    });

    // 2. Pause new team sales while keeping EGGHEAD_TEAM_WRITES_ENABLED=1.
    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", undefined);
    expect(teamEntryReady()).toBe(false);
    expect(teamWritesAllowed()).toBe(true);

    // New team checkout starts are refused while paused.
    expect(
      await reservePaymentAttempt(db, {
        buyer: { kind: "signed", userId: freshOwnerId, organizationId: freshOrg.id },
        email: freshOwnerEmail,
        order: { kind: "team", quote: signedQuote },
        now,
      }),
    ).toEqual({ kind: "blocked" });

    // 3. Recovery A (after sales pause): resume_fulfillment on the parked paid order,
    //    then fulfill, reconcile, and prove the owner seat is granted.
    expect(
      await advancePaymentAttempt(
        db,
        guestAttempt,
        {
          kind: "review",
          proof: {
            outcome: "resume_fulfillment",
            sessionId: guestOrder.session.id,
            reviewer: "op_lockjaw",
            reason: "case_paused_resume_fulfillment",
          },
        },
        now,
      ),
    ).toBe("paid_pending");

    const resumeAudit = await queryRows(
      "SELECT attemptId, outcome, reviewer, reason FROM egghead_PaymentResolution WHERE attemptId = ?",
      [guestAttempt.pin.id],
    );
    expect(resumeAudit).toEqual([
      {
        attemptId: guestAttempt.pin.id,
        outcome: "resume_fulfillment",
        reviewer: "op_lockjaw",
        reason: "case_paused_resume_fulfillment",
      },
    ]);

    const guestSignedRef = {
      id: guestOrder.session.id,
      customer: guestOrder.customer.id,
      subscription: guestOrder.subscription.id,
      metadata: {
        ...guestOrder.session.metadata,
        egghead_team_evidence: teamEvidence({
          ...guestOrder.expanded,
          invoice: guestOrder.invoice.id,
        }),
      },
      amount_total: guestOrder.session.amount_total,
      amount_subtotal: guestOrder.session.amount_subtotal,
      status: guestOrder.session.status,
      payment_status: guestOrder.session.payment_status,
      currency: guestOrder.session.currency,
      livemode: true,
    };
    const guestDeps = fulfillmentDeps(db, false);
    const fulfilled = await fulfillTeamCheckout(
      guestSignedRef,
      guestOrder.snapshot,
      guestOrder.expanded,
      guestDeps,
    );
    expect(
      await fulfillTeamCheckout(
        guestSignedRef,
        guestOrder.snapshot,
        guestOrder.expanded,
        guestDeps,
      ),
    ).toEqual(fulfilled);

    const reconciled = await store.reconcile(guestOrder.snapshot, {
      owner: "cb",
      stripeCustomerId: guestOrder.customer.id,
    });
    expect(reconciled).toMatchObject({
      status: "applied",
      subscriptionId: fulfilled.subscriptionId,
      assignedSeats: 1,
    });

    const roster = await getOwnedTeamSubscription(fulfilled.userId);
    expect(roster).toMatchObject({
      id: fulfilled.subscriptionId,
      ownerId: fulfilled.userId,
      ownerHasSeat: true,
      usedSeats: 1,
      availableSeats: 2,
      totalSeats: 3,
    });
    const [fulfilledIntent] = await queryRows(
      "SELECT state FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
      [guestHmac],
    );
    expect(fulfilledIntent).toEqual({ state: "pay_fulfilled" });

    // 4. Recovery B (after sales pause, past 23h): no_session_created clears the
    //    stuck pay_opening attempt and org reservation mirror, while new starts remain blocked.
    const after23h = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    expect(
      await advancePaymentAttempt(
        db,
        stuckReserved.attempt,
        {
          kind: "review",
          proof: {
            outcome: "no_session_created",
            checkoutKey: paymentKeys(stuckReserved.attempt).checkout,
            verifiedAt: after23h,
            reviewer: "op_lockjaw",
            reason: "case_paused_no_session_created",
          },
        },
        after23h,
      ),
    ).toBe("pay_expired");

    const noSessionAudit = await queryRows(
      "SELECT attemptId, outcome, reviewer, reason FROM egghead_PaymentResolution WHERE attemptId = ?",
      [stuckReserved.attempt.pin.id],
    );
    expect(noSessionAudit).toEqual([
      {
        attemptId: stuckReserved.attempt.pin.id,
        outcome: "no_session_created",
        reviewer: "op_lockjaw",
        reason: "case_paused_no_session_created",
      },
    ]);

    const [expiredIntent] = await queryRows(
      "SELECT state FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
      [stuckReserved.attempt.identityHmac],
    );
    expect(expiredIntent).toEqual({ state: "pay_expired" });

    const [orgRow] = await queryRows("SELECT fields FROM egghead_Organization WHERE id = ?", [
      organization.id,
    ]);
    const orgFields = z.record(z.string(), z.unknown()).parse(orgRow?.["fields"] ?? {});
    expect(orgFields[CHECKOUT_RESERVATION_FIELD]).toBeUndefined();

    // Even after releasing the stuck attempt, new team starts remain blocked while paused.
    expect(
      await reservePaymentAttempt(db, {
        buyer: { kind: "signed", userId: ownerId, organizationId: organization.id },
        email: ownerEmail,
        order: { kind: "team", quote: signedQuote },
        now: after23h,
      }),
    ).toEqual({ kind: "blocked" });
  });

  it("fails closed without mutating attempt state when EGGHEAD_TEAM_WRITES_ENABLED is unset mid-flight, then delivers on replay once restored with sales still paused", async () => {
    stubProductionEnv({ EGGHEAD_TEAM_WRITES_ENABLED: "1" });
    expect(teamEntryReady()).toBe(true);

    const db = getMembershipDatabase();
    const store = createSubscriptionStore(db, Date.now, async () => true);
    const price = proFixturePrice("annual");
    const quote = quoteTeam(
      { interval: "annual", quantity: 3 },
      { country: "US", mode: "live", pinnedPrice: price.id },
    );
    assert.ok(quote);

    const suffix = randomBytes(8).toString("hex");
    const email = `incident-replay-${suffix}@example.invalid`;
    const now = new Date();
    const identityHmac = await signupIdentityHmac(email);

    // 1. Open and pay a team order while sales are live.
    const link = await issueSignupCheckoutLink(db, { identityHmac, emailNormalized: email, now });
    assert.equal(link.kind, "issued");
    const reserved = await reservePaymentAttempt(db, {
      buyer: { kind: "guest", linkToken: link.linkToken },
      email,
      order: { kind: "team", quote },
      now,
    });
    assert.equal(reserved.kind, "create");
    const { attempt } = reserved;
    const expiresAt = await pinTeamExpiry(db, attempt, undefined, () => now);
    assert.ok(expiresAt);

    const order = paidTeam(quote, undefined, attempt.intentId, email, suffix);
    const observation = {
      attemptId: attempt.pin.id,
      orderKey: attempt.pin.orderKey,
      sessionId: order.session.id,
      quantity: quote.quantity,
      totalCents: quote.totalCents,
      pinnedPrice: quote.pinnedPrice,
      mode: "live" as const,
      currency: quote.currency,
    };
    expect(
      await advancePaymentAttempt(
        db,
        attempt,
        {
          kind: "readback",
          session: { ...observation, status: "open", paymentStatus: "unpaid", expiresAt },
        },
        now,
      ),
    ).toBe("pay_open");

    const [beforeIncident] = await queryRows(
      "SELECT state, sessionId, attempt, attemptOrder FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
      [identityHmac],
    );
    expect(beforeIncident).toEqual({
      state: "pay_open",
      sessionId: order.session.id,
      attempt: attempt.attempt,
      attemptOrder: attempt.pin.raw,
    });

    const signedRef = {
      id: order.session.id,
      customer: order.customer.id,
      subscription: order.subscription.id,
      metadata: {
        ...order.session.metadata,
        egghead_team_evidence: teamEvidence({ ...order.expanded, invoice: order.invoice.id }),
      },
      amount_total: order.session.amount_total,
      amount_subtotal: order.session.amount_subtotal,
      status: order.session.status,
      payment_status: order.session.payment_status,
      currency: order.session.currency,
      livemode: true,
    };

    // 2. Incident: sales paused AND EGGHEAD_TEAM_WRITES_ENABLED unset while paid delivery is in flight.
    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", undefined);
    vi.stubEnv("EGGHEAD_TEAM_WRITES_ENABLED", undefined);
    expect(teamEntryReady()).toBe(false);
    expect(teamWritesAllowed()).toBe(false);

    let caught: unknown;
    try {
      await fulfillTeamCheckout(
        signedRef,
        order.snapshot,
        order.expanded,
        fulfillmentDeps(db, false),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FixedMessageError);
    assert.ok(caught instanceof FixedMessageError);
    expect(caught.message).toBe("Team changes are closed");
    expect(KNOWN_FIXED_ERROR_MESSAGES.has(caught.message)).toBe(true);

    // Attempt state is untouched (not mutated into a broken or terminal state) and no subscription row exists.
    const [duringIncident] = await queryRows(
      "SELECT state, sessionId, attempt, attemptOrder FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
      [identityHmac],
    );
    expect(duringIncident).toEqual(beforeIncident);

    const partialSubscriptions = await queryRows(
      "SELECT id FROM egghead_Subscription WHERE id = ?",
      [checkoutSubscriptionId(order.subscription.id)],
    );
    expect(partialSubscriptions).toEqual([]);

    // 3. Recovery: restore EGGHEAD_TEAM_WRITES_ENABLED=1 while keeping sales paused,
    //    then replay fulfillment and verify the owner seat is delivered cleanly.
    vi.stubEnv("EGGHEAD_TEAM_WRITES_ENABLED", "1");
    expect(teamWritesAllowed()).toBe(true);
    expect(teamEntryReady()).toBe(false);

    const deps = fulfillmentDeps(db, false);
    const replayed = await fulfillTeamCheckout(signedRef, order.snapshot, order.expanded, deps);
    expect(await fulfillTeamCheckout(signedRef, order.snapshot, order.expanded, deps)).toEqual(
      replayed,
    );

    const reconciled = await store.reconcile(order.snapshot, {
      owner: "cb",
      stripeCustomerId: order.customer.id,
    });
    expect(reconciled).toMatchObject({
      status: "applied",
      subscriptionId: replayed.subscriptionId,
      assignedSeats: 1,
    });

    const roster = await getOwnedTeamSubscription(replayed.userId);
    expect(roster).toMatchObject({
      id: replayed.subscriptionId,
      ownerId: replayed.userId,
      ownerHasSeat: true,
      usedSeats: 1,
      availableSeats: 2,
      totalSeats: 3,
    });

    const [afterRecovery] = await queryRows(
      "SELECT state FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
      [identityHmac],
    );
    expect(afterRecovery).toEqual({ state: "pay_fulfilled" });
  });
});
