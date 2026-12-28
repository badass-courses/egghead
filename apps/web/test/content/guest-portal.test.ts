import { ERASURE_SENTINEL_EMAIL } from "@egghead/core/erasure-sentinel";
import {
  membershipCustomerMetadata,
  PRO_PRODUCT,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import {
  buyerPlanOwner,
  guestOwnerPortal,
  isGuestPlan,
} from "../../src/subscriptions/guest-portal";
import { EndedPlanUnreadError } from "../../src/subscriptions/pilot";

// Someone who bought while signed out: web proves the owner from its own
// subscription and customer rows before it asks the builder for a session.
// There are no signup intent rows here at all: retention deletes them.
const userId = "synthetic_guest_owner";
const intentId = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const nativeOwner = (overrides: Record<string, unknown> = {}) => ({
  userId,
  email: "guest@example.invalid",
  name: "Guest Person",
  userFields: {},
  subscriptionFields: { ownerId: userId },
  merchantCustomerId: "mc_guest",
  customerRowId: "mc_guest",
  customerId: "cus_guest",
  customerUserId: userId,
  ...overrides,
});
/** An ended plan at Stripe that we have no row for. */
const noRow = "sub_no_row";
function world({
  native = [nativeOwner()] as unknown[],
  users = [{ role: "user", fields: {} }] as unknown[],
} = {}) {
  const calls: string[] = [];
  return {
    calls,
    db: {
      execute: async (sql: string, values: readonly unknown[] = []) => {
        calls.push(sql);
        if (sql.includes("FROM GrantSubscriptionMap")) return [[], []];
        if (sql.includes("FROM egghead_Subscription"))
          return [values.includes(noRow) ? [] : native, []];
        if (sql.includes("FROM egghead_User WHERE id = ?")) return [users, []];
        throw new Error("unexpected query");
      },
    },
  };
}
const stamped = (id: string) => ({ signup: "native", signup_intent_id: id });
const input = {
  userId,
  customerId: "cus_guest",
  subscriptionId: "sub_guest",
  planMetadata: stamped(intentId),
};
const url = "https://billing.stripe.com/p/session/synthetic";

describe("guest owner portal", () => {
  it.each([undefined, "cancel" as const])(
    "opens the builder's guest portal with the plan's own intent, with no intent row (flow %s)",
    async (flow) => {
      const open = vi.fn(async () => url);
      const { db, calls } = world();
      await expect(
        guestOwnerPortal({ ...input, ...(flow ? { flow } : {}) }, db, open),
      ).resolves.toBe(url);
      expect(open).toHaveBeenCalledWith({
        action: "guest-portal",
        userId,
        customerId: "cus_guest",
        subscriptionId: "sub_guest",
        signupIntentId: intentId,
        ...(flow ? { flow } : {}),
      });
      expect(calls.some((sql) => sql.includes("NativeSignupIntent"))).toBe(false);
    },
  );

  it.each([
    [
      "another user owns the plan",
      {
        native: [
          nativeOwner({
            userId: "someone_else",
            subscriptionFields: { ownerId: "someone_else" },
            customerUserId: "someone_else",
          }),
        ],
      },
    ],
    [
      "the customer row belongs to someone else",
      { native: [nativeOwner({ customerUserId: "someone_else" })] },
    ],
    [
      "the subscription row names another owner",
      { native: [nativeOwner({ subscriptionFields: { ownerId: "someone_else" } })] },
    ],
    ["the plan is on another customer", { native: [nativeOwner({ customerId: "cus_other" })] }],
    ["no plan row", { native: [] }],
    ["the user is banned", { users: [{ role: "banned", fields: {} }] }],
    ["the user is flagged banned", { users: [{ role: "user", fields: { isBanned: true } }] }],
    ["the user is erased", { native: [nativeOwner({ email: ERASURE_SENTINEL_EMAIL })] }],
  ])("refuses when %s", async (_, overrides) => {
    const open = vi.fn(async () => url);
    const { db } = world(overrides);
    await expect(guestOwnerPortal(input, db, open)).resolves.toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    ["no intent", { signup: "native" }],
    ["a malformed intent", stamped("not-a-uuid")],
    // Builder takes only a v4 intent id, so web refuses any other version first.
    ["a non-v4 intent", stamped("6a1b2c3d-4e5f-1a6b-8c7d-9e0f1a2b3c4d")],
  ])("refuses a plan stamped with %s", async (_, planMetadata) => {
    const open = vi.fn(async () => url);
    const { db } = world();
    await expect(guestOwnerPortal({ ...input, planMetadata }, db, open)).resolves.toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("passes an older builder's refusal back to the caller, which shows today's notice", async () => {
    const open = vi.fn(async () => {
      throw new Error("Membership payments are unavailable");
    });
    const { db } = world();
    await expect(guestOwnerPortal(input, db, open)).rejects.toThrow();
  });

  it("takes the guest path only for a plan a signed-out checkout made", () => {
    expect(isGuestPlan({ signup: "native", signup_intent_id: intentId })).toBe(true);
    expect(isGuestPlan({ ...membershipCustomerMetadata(userId), signup: "native" })).toBe(false);
    expect(isGuestPlan(membershipCustomerMetadata(userId))).toBe(false);
    expect(isGuestPlan({})).toBe(false);
    expect(isGuestPlan(undefined)).toBe(false);
  });
});

const orderTags = (id = intentId) => ({
  site: "egghead.io",
  egghead_checkout: "membership-v1",
  egghead_owner: "cb",
  signup: "native",
  signup_intent_id: id,
  egghead_checkout_id: id,
  bulk: "false",
  productId: PRO_PRODUCT,
  priceId: `${PRO_PRODUCT}-annual`,
});
function stripeWith(customer: object, ...plans: Array<{ id: string; metadata: object }>) {
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  const data = plans.length > 0 ? plans : [{ id: "sub_guest", metadata: orderTags() }];
  const list = vi.fn(async () => ({ data, has_more: false }));
  Object.assign(stripe.customers, { retrieve: async () => customer });
  Object.assign(stripe.subscriptions, { list });
  return { stripe, list };
}
const noDatabase = () => {
  throw new Error("Nothing to prove, so nothing to read");
};

// Which ended plans count as this buyer's own when they buy again. The rest of the
// path runs on MySQL in team-checkout.mysql.test.ts.
describe("the owner of a saved customer's plans", () => {
  const guest = { id: "cus_guest", metadata: signupGuestCustomerMetadata(intentId) };

  it("adds the intent of a signed-out purchase our rows give this user", async () => {
    const { stripe, list } = stripeWith(guest);
    const { db } = world();
    await expect(buyerPlanOwner(stripe, () => db, userId, "cus_guest")).resolves.toEqual({
      userId,
      signupIntentId: intentId,
    });
    expect(list).toHaveBeenCalledExactlyOnceWith({
      customer: "cus_guest",
      status: "canceled",
      limit: 100,
    });
  });

  it.each([
    // Each fact alone, with everything else theirs.
    ["someone else bought the plan", { native: [nativeOwner({ userId: "someone_else" })] }],
    [
      "someone else owns the plan",
      { native: [nativeOwner({ subscriptionFields: { ownerId: "someone_else" } })] },
    ],
    ["the customer row is someone else's", { native: [nativeOwner({ customerUserId: "other" })] }],
    ["the plan has no row here", { native: [] }],
  ])("leaves the intent out when %s", async (_, overrides) => {
    const { stripe } = stripeWith(guest);
    const { db, calls } = world(overrides);
    await expect(buyerPlanOwner(stripe, () => db, userId, "cus_guest")).resolves.toEqual({
      userId,
    });
    expect(calls).not.toEqual([]);
  });

  it.each([
    ["before", [noRow, "sub_guest"]],
    ["after", ["sub_guest", noRow]],
  ])("finds their plan with one we have no row for listed %s it", async (_, ids) => {
    const { stripe } = stripeWith(guest, ...ids.map((id) => ({ id, metadata: orderTags() })));
    const { db } = world();
    await expect(buyerPlanOwner(stripe, () => db, userId, "cus_guest")).resolves.toEqual({
      userId,
      signupIntentId: intentId,
    });
  });

  const outage = Object.assign(new Error("private detail"), { type: "StripeConnectionError" });
  it.each([
    ["the customer", () => ({ retrieve: () => Promise.reject(outage) }), {}],
    ["the plans", () => ({}), { list: () => Promise.reject(outage) }],
    ["our own rows", () => ({}), {}],
  ])("says that nothing is known when %s can't be read", async (what, customers, subscriptions) => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warned.mockRestore());
    const { stripe } = stripeWith(guest);
    Object.assign(stripe.customers, customers());
    Object.assign(stripe.subscriptions, subscriptions);
    const { db } = world();
    if (what === "our own rows") db.execute = () => Promise.reject(outage);
    const failed = await buyerPlanOwner(stripe, () => db, userId, "cus_guest").catch(
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(EndedPlanUnreadError);
    expect(failed).toMatchObject({ unread: "owner", cause: outage });
    expect(warned.mock.calls).toEqual([
      [
        '[egghead-subscriptions] warning=plan-owner-unreadable {"name":"Error","type":"StripeConnectionError","code":null}',
      ],
    ]);
  });

  it("leaves it out when no ended plan carries that intent", async () => {
    const metadata = orderTags("6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4e");
    const { stripe } = stripeWith(guest, { id: "sub_guest", metadata });
    await expect(buyerPlanOwner(stripe, noDatabase, userId, "cus_guest")).resolves.toEqual({
      userId,
    });
  });

  it.each([
    ["a customer that names a user", { id: "c", metadata: membershipCustomerMetadata(userId) }],
    ["a deleted customer", { id: "c", deleted: true }],
  ])("asks nothing more about %s", async (_, customer) => {
    const { stripe, list } = stripeWith(customer);
    await expect(buyerPlanOwner(stripe, noDatabase, userId, "cus_guest")).resolves.toEqual({
      userId,
    });
    expect(list).not.toHaveBeenCalled();
  });

  it("asks Stripe nothing without a saved customer", async () => {
    const { stripe } = stripeWith(guest);
    const retrieve = vi.spyOn(stripe.customers, "retrieve");
    await expect(buyerPlanOwner(stripe, noDatabase, userId, undefined)).resolves.toEqual({
      userId,
    });
    expect(retrieve).not.toHaveBeenCalled();
  });
});
