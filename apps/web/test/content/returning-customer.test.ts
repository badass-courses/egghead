import {
  membershipCustomerMetadata,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import { expect, it } from "vitest";
import {
  CheckoutCustomerRefusedError,
  getCheckoutCustomer,
} from "../../src/subscriptions/checkout-customer";

// Which saved Stripe customer a live checkout may sell on, for someone who once
// bought signed out.
const user = { id: "synthetic-buyer", email: "buyer@example.invalid" };
const intent = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const otherIntent = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4e";
const guest = signupGuestCustomerMetadata(intent);

function ask(input: {
  metadata: Record<string, string>;
  signupIntentId?: string;
  saved?: boolean;
  email?: string;
}) {
  const customer = {
    id: "cus_synthetic",
    email: input.email ?? user.email,
    livemode: true,
    metadata: input.metadata,
  };
  const row = {
    id: "mapping",
    userId: user.id,
    merchantAccountId: "merchant",
    identifier: customer.id,
    status: 1,
    createdAt: null,
  };
  return getCheckoutCustomer({
    user,
    merchantAccountId: "merchant",
    live: true,
    signupIntentId: input.signupIntentId,
    findCustomerOwner: async () => ({ userId: user.id }),
    adapter: {
      getMerchantCustomerForUserId: async () => (input.saved === false ? null : row),
      createMerchantCustomer: async () => row,
    },
    customers: {
      retrieve: async () => customer,
      create: async () => customer,
      update: async () => customer,
    },
  }).catch((error: unknown) =>
    error instanceof CheckoutCustomerRefusedError ? error.reason : "error",
  );
}

it("sells on the customer of their own signed-out purchase", async () => {
  expect(await ask({ metadata: guest, signupIntentId: intent })).toBe("cus_synthetic");
});

it.each([
  ["nobody proved the purchase was theirs", { metadata: guest }],
  ["it names another purchase", { metadata: guest, signupIntentId: otherIntent }],
  ["no row here ties it to them", { metadata: guest, signupIntentId: intent, saved: false }],
  [
    "it has another address",
    { metadata: guest, signupIntentId: intent, email: "other@example.invalid" },
  ],
])("refuses when %s", async (_reason, input) => {
  expect(await ask(input)).toBe("unverified_site");
});

it("stops on a customer that names another user, whatever the intent", async () => {
  const metadata = membershipCustomerMetadata("someone-else");
  expect(await ask({ metadata, signupIntentId: intent })).toBe("error");
});

it("still sells on a customer that names them", async () => {
  expect(await ask({ metadata: membershipCustomerMetadata(user.id) })).toBe("cus_synthetic");
});
