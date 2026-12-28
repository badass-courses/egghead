import {
  membershipCustomerMetadata,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import { expect, it, vi } from "vitest";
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
  buyer?: { id: string; email: string } | undefined;
}) {
  const buyer = input.buyer ?? user;
  const customer = {
    id: "cus_synthetic",
    email: input.email ?? user.email,
    livemode: true,
    metadata: input.metadata,
  };
  // Stripe makes a new customer, with what it was just told.
  const create = vi.fn(
    async (
      made: { email: string; metadata: Record<string, string> },
      _options: { idempotencyKey: string },
    ) => ({ ...made, id: "cus_new", livemode: true }),
  );
  const row = {
    id: "mapping",
    userId: buyer.id,
    merchantAccountId: "merchant",
    identifier: customer.id,
    status: 1,
    createdAt: null,
  };
  const saved: string[] = [];
  const answer = getCheckoutCustomer({
    user: buyer,
    merchantAccountId: "merchant",
    live: true,
    signupIntentId: input.signupIntentId,
    findCustomerOwner: async () => ({ userId: buyer.id }),
    adapter: {
      getMerchantCustomerForUserId: async () => (input.saved === false ? null : row),
      createMerchantCustomer: async ({ identifier }) => {
        saved.push(identifier);
        return { ...row, identifier };
      },
    },
    customers: {
      retrieve: async () => customer,
      create,
      update: () => Promise.reject(new Error("A live customer is never changed")),
    },
  }).catch((error: unknown) => {
    if (error instanceof CheckoutCustomerRefusedError) return error.reason;
    throw error;
  });
  return { answer, create, saved };
}

it("sells on the customer of their own signed-out purchase", async () => {
  const { answer, create } = ask({ metadata: guest, signupIntentId: intent });
  expect(await answer).toBe("cus_synthetic");
  expect(create).not.toHaveBeenCalled();
});

it.each([
  ["nobody proved the purchase was theirs", { metadata: guest }],
  ["it names another purchase", { metadata: guest, signupIntentId: otherIntent }],
  [
    "it has another address",
    { metadata: guest, signupIntentId: intent, email: "other@example.invalid" },
  ],
])("refuses when %s", async (_reason, input) => {
  expect(await ask(input).answer).toBe("unverified_site");
});

// Without a row here nothing ties the old customer to them, so it isn't even read.
it("makes a new customer in their own name when we have none saved", async () => {
  const { answer, create, saved } = ask({ metadata: guest, signupIntentId: intent, saved: false });
  expect(await answer).toBe("cus_new");
  expect(create).toHaveBeenCalledExactlyOnceWith(
    { email: user.email, metadata: membershipCustomerMetadata(user.id) },
    { idempotencyKey: expect.stringMatching(/^membership-customer-[0-9a-f]{64}-cb-born$/) },
  );
  expect(saved).toEqual(["cus_new"]);
});

// Stripe answers a repeated key with the customer it already made.
it("asks for the same new customer on every click, and never for another buyer's", async () => {
  const keyFor = async (buyer?: { id: string; email: string }) => {
    const { answer, create } = ask({ metadata: guest, saved: false, buyer });
    await answer;
    return create.mock.calls.map(([, options]) => options.idempotencyKey);
  };
  const first = await keyFor();
  expect(first).toHaveLength(1);
  expect(await keyFor()).toEqual(first);
  expect(await keyFor({ ...user, id: "another-buyer" })).not.toEqual(first);
});

it("stops on a customer that names another user, whatever the intent", async () => {
  const metadata = membershipCustomerMetadata("someone-else");
  await expect(ask({ metadata, signupIntentId: intent }).answer).rejects.toThrow(
    "Stripe customer does not belong to this account and mode",
  );
});

it("still sells on a customer that names them", async () => {
  expect(await ask({ metadata: membershipCustomerMetadata(user.id) }).answer).toBe("cus_synthetic");
});
