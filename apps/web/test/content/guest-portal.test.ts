import { ERASURE_SENTINEL_EMAIL } from "@egghead/core/erasure-sentinel";
import { membershipCustomerMetadata } from "@egghead/core/membership-offer";
import { describe, expect, it, vi } from "vitest";
import { guestOwnerPortal, isGuestPlan } from "../../src/subscriptions/guest-portal";

// Someone who bought while signed out: web proves the owner and the intent from
// its own records before it asks the builder for a session.
const userId = "synthetic_guest_owner";
const intentId = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
// The same person's second row (another email, or after an email change).
const secondIntent = "8c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f";
const othersIntent = "7b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
type IntentRow = { intentId: string; userId: string | null };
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
  intents = [{ intentId, userId }] as IntentRow[],
} = {}) {
  const calls: { sql: string; params: unknown[] }[] = [];
  return {
    calls,
    db: {
      execute: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("FROM GrantSubscriptionMap")) return [[], []];
        if (sql.includes("FROM egghead_Subscription")) return [native, []];
        if (sql.includes("FROM egghead_User WHERE id = ?")) return [users, []];
        if (sql.includes("FROM egghead_NativeSignupIntent WHERE intentId = ? AND userId = ?"))
          return [
            intents
              .filter((row) => row.intentId === params[0] && row.userId === params[1])
              .map((row) => ({ intentId: row.intentId })),
            [],
          ];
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
    "opens the builder's guest portal with the plan's intent, bound to this user (flow %s)",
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
      expect(calls.find((call) => call.sql.includes("NativeSignupIntent"))?.params).toEqual([
        intentId,
        userId,
      ]);
    },
  );

  it.each([intentId, secondIntent])(
    "opens a plan stamped %s with its own intent when the user has two intent rows",
    async (id) => {
      const open = vi.fn(async () => url);
      const { db } = world({
        intents: [
          { intentId, userId },
          { intentId: secondIntent, userId },
        ],
      });
      await expect(
        guestOwnerPortal({ ...input, planMetadata: stamped(id) }, db, open),
      ).resolves.toBe(url);
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ signupIntentId: id }));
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
    ["the plan is on another customer", { native: [nativeOwner({ customerId: "cus_other" })] }],
    ["no plan row", { native: [] }],
    ["the stamped intent has no row", { intents: [] }],
    [
      "the stamped intent is bound to another user",
      { intents: [{ intentId, userId: "someone_else" }] },
    ],
    ["the stamped intent is bound to nobody", { intents: [{ intentId, userId: null }] }],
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
    ["another user's intent", stamped(othersIntent), true],
    ["no intent", { signup: "native" }, false],
    ["a malformed intent", stamped("not-a-uuid"), false],
  ])("refuses a plan stamped with %s", async (_, planMetadata, looksUp) => {
    const open = vi.fn(async () => url);
    const { db, calls } = world({
      intents: [
        { intentId, userId },
        { intentId: othersIntent, userId: "someone_else" },
      ],
    });
    await expect(guestOwnerPortal({ ...input, planMetadata }, db, open)).resolves.toBeNull();
    expect(open).not.toHaveBeenCalled();
    // A stamp that is not an intent id never reaches the database.
    expect(calls.some((call) => call.sql.includes("NativeSignupIntent"))).toBe(looksUp);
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
