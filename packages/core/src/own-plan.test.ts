import { expect, it } from "vitest";
import {
  hostedMembershipCheckout,
  hostedSignupCheckout,
  MEMBERSHIP_ORIGIN,
  PRO_PRODUCT,
} from "./membership-offer";
import { isGuestOrder, isOwnPlan, isUserOrder, stillOwes } from "./own-plan";

const userId = "user_synthetic";
const signupIntentId = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const other = "7b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
const order = {
  productId: PRO_PRODUCT,
  priceId: "egghead-pro-annual",
  stripePriceId: "price_annual",
  country: "US",
  customerId: "cus_synthetic",
  origin: MEMBERSHIP_ORIGIN,
};
// What the real checkouts stamp, so a changed stamp fails here first.
const signedIn: Record<string, string> = hostedMembershipCheckout({
  ...order,
  userId,
  organizationId: "egghead-personal-org:synthetic",
  quantity: 1,
  token: other,
  live: true,
}).metadata;
const signedOut: Record<string, string> = hostedSignupCheckout({
  ...order,
  signupIntentId,
}).metadata;
const team = { bulk: "true", egghead_team: "team-volume-v1" };
const owner = { userId, signupIntentId };

it("takes each kind of order this person can have placed", () => {
  for (const tags of [signedIn, { ...signedIn, ...team }, signedOut, { ...signedOut, ...team }])
    expect(isOwnPlan(tags, owner)).toBe(true);
  // A signed-out order only with its intent.
  expect(isOwnPlan(signedOut, { userId })).toBe(false);
  expect(isOwnPlan({ ...signedOut, ...team }, { userId })).toBe(false);
  expect(isOwnPlan(null, owner)).toBe(false);
});

it.each([
  ["site", "egghead"],
  ["egghead_checkout", "membership-v2"],
  ["egghead_owner", "rails"],
  ["userId", "someone_else"],
  ["organizationId", ""],
  ["productId", "another-product"],
  ["priceId", ""],
  ["egghead_checkout_id", ""],
  ["client_id", "partner"],
  ["bulk", "maybe"],
  ["egghead_team", "team-volume-v2"],
])("a signed-in order with another %s isn't theirs", (tag, value) => {
  expect(isUserOrder({ ...signedIn, [tag]: value }, userId)).toBe(false);
  expect(isUserOrder({ ...signedIn, ...team, [tag]: value }, userId, true)).toBe(false);
  expect(isOwnPlan({ ...signedIn, [tag]: value }, owner)).toBe(false);
});

it.each([
  ["site", "egghead"],
  ["egghead_checkout", "membership-v2"],
  ["egghead_owner", "rails"],
  // A signed-out order names no user, whoever it is.
  ["userId", userId],
  ["signup", "imported"],
  ["signup_intent_id", other],
  ["egghead_checkout_id", other],
  ["productId", "another-product"],
  ["priceId", ""],
  ["client_id", "partner"],
  ["bulk", "maybe"],
  ["egghead_team", "team-volume-v2"],
])("a signed-out order with another %s isn't theirs", (tag, value) => {
  expect(isGuestOrder({ ...signedOut, [tag]: value }, signupIntentId)).toBe(false);
  expect(isGuestOrder({ ...signedOut, ...team, [tag]: value }, signupIntentId)).toBe(false);
  expect(isOwnPlan({ ...signedOut, [tag]: value }, owner)).toBe(false);
});

it.each([
  ["nothing", { balance: 0 }, false],
  ["a credit, which is their money", { balance: -500 }, false],
  ["a debit balance", { balance: 1 }, true],
  ["a balance Stripe doesn't give", {}, true],
  ["a deleted customer", { deleted: true, balance: 0 }, true],
])("%s: owes %o is %s", async (_name, record, owes) => {
  const invoices = { list: async () => ({ data: [], has_more: false }) };
  const customers = { retrieve: async (id: string) => ({ id, ...record }) };
  expect(await stillOwes({ invoices, customers }, "cus_synthetic")).toBe(owes);
});
