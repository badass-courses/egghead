import { ERASURE_SENTINEL_EMAIL } from "@egghead/core/erasure-sentinel";
import { membershipCustomerMetadata } from "@egghead/core/membership-offer";
import { describe, expect, it, vi } from "vitest";
import { guestOwnerPortal, isGuestPlan } from "../../src/subscriptions/guest-portal";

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
function world({
  native = [nativeOwner()] as unknown[],
  users = [{ role: "user", fields: {} }] as unknown[],
} = {}) {
  const calls: string[] = [];
  return {
    calls,
    db: {
      execute: async (sql: string) => {
        calls.push(sql);
        if (sql.includes("FROM GrantSubscriptionMap")) return [[], []];
        if (sql.includes("FROM egghead_Subscription")) return [native, []];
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
