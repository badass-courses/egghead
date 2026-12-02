import { afterEach, describe, expect, it, vi } from "vitest";
import { ErasureSentinelRefusal } from "@egghead/core/erasure-sentinel";
import { getCheckoutCustomer } from "../checkout-customer";
import { assertCheckoutNotErasureSentinel } from "../erasure-sentinel";

function setup() {
  const adapter = {
    getMerchantCustomerForUserId: vi.fn(async () => ({
      id: "mc_synthetic",
      userId: "person",
      identifier: "cus_synthetic",
      merchantAccountId: "ma_synthetic",
      status: 1,
      createdAt: null,
    })),
    createMerchantCustomer: vi.fn(),
  };
  const customers = {
    retrieve: vi.fn(async () => ({
      id: "cus_synthetic",
      email: "person@example.test",
      livemode: false,
      metadata: { userId: "person", egghead_owner: "cb", egghead_owner_timeline: "cb@0" },
    })),
    create: vi.fn(),
    update: vi.fn(),
  };
  return {
    findCustomerOwner: vi.fn(async () => ({ userId: "person" })),
    user: { id: "person", email: "person@example.test" },
    merchantAccountId: "ma_synthetic",
    live: false,
    adapter,
    customers,
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
describe("checkout sentinel refusal before provider mutation", () => {
  it.each([
    { id: "erased", email: "person@example.test" },
    { id: "person", email: "erased@users.invalid" },
  ])("refuses a sentinel checkout identity without customer resolution", async (user) => {
    const input = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(getCheckoutCustomer({ ...input, user })).rejects.toBeInstanceOf(
      ErasureSentinelRefusal,
    );
    expect(input.adapter.getMerchantCustomerForUserId).not.toHaveBeenCalled();
    expect(input.customers.create).not.toHaveBeenCalled();
    expect(input.customers.retrieve).not.toHaveBeenCalled();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      event: "support_fault",
      code: "erasure_parked_paid_order",
      customerRef: null,
      retryable: false,
    });
  });
  it("refuses an erased merchant mapping even when the returning buyer supplies a real identity", async () => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic_key");
    const input = setup();
    input.adapter.getMerchantCustomerForUserId.mockResolvedValue({
      id: "mc_synthetic",
      userId: "erased",
      identifier: "cus_synthetic",
      merchantAccountId: "ma_synthetic",
      status: 1,
      createdAt: null,
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(getCheckoutCustomer(input)).rejects.toBeInstanceOf(ErasureSentinelRefusal);
    expect(input.customers.retrieve).not.toHaveBeenCalled();
    expect(input.customers.create).not.toHaveBeenCalled();
    const line = String(log.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toMatchObject({
      customerRef: expect.stringMatching(/^[a-f0-9]{24}$/),
      event: "support_fault",
    });
    expect(line).not.toMatch(/cus_synthetic|person@example.test|synthetic_key/);
  });
  it.each(["id", "email"])(
    "refuses fresh provider sentinel %s before updating the customer",
    async (field) => {
      vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic_key");
      const input = setup();
      input.customers.retrieve.mockResolvedValue({
        id: "cus_synthetic",
        email: field === "email" ? "erased@users.invalid" : "person@example.test",
        livemode: false,
        metadata: {
          userId: field === "id" ? "erased" : "person",
          egghead_owner: "cb",
          egghead_owner_timeline: "cb@0",
        },
      });
      vi.spyOn(console, "error").mockImplementation(() => {});
      await expect(getCheckoutCustomer(input)).rejects.toBeInstanceOf(ErasureSentinelRefusal);
      expect(input.customers.update).not.toHaveBeenCalled();
      expect(input.adapter.createMerchantCustomer).not.toHaveBeenCalled();
    },
  );
  it("finds Scrubber's reassigned mapping by Stripe id, not the returning actor or unchanged provider metadata", async () => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic_key");
    const mapping = {
      id: "mc_synthetic",
      userId: "erased",
      identifier: "cus_synthetic",
      merchantAccountId: "ma_synthetic",
      status: 1,
      createdAt: null,
    };
    const customer = {
      id: "cus_synthetic",
      email: "person@example.test",
      livemode: false,
      metadata: { userId: "person", egghead_owner: "cb", egghead_owner_timeline: "cb@0" },
    };
    const create = vi.fn(async () => customer),
      update = vi.fn(),
      save = vi.fn();
    const findCustomerOwner = vi.fn(async (id: string) =>
      id === mapping.identifier ? { userId: mapping.userId } : null,
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      getCheckoutCustomer({
        user: { id: "person", email: customer.email },
        merchantAccountId: "ma_synthetic",
        live: false,
        adapter: {
          getMerchantCustomerForUserId: async (userId) =>
            userId === mapping.userId ? mapping : null,
          createMerchantCustomer: save,
        },
        customers: { create, retrieve: async () => customer, update },
        findCustomerOwner,
      }),
    ).rejects.toBeInstanceOf(ErasureSentinelRefusal);
    expect(create).toHaveBeenCalledOnce(); // Existing idempotent Stripe customer reused; metadata is untouched by erasure.
    expect(findCustomerOwner).toHaveBeenCalledWith("cus_synthetic");
    expect(update).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it("missing keyed logging configuration never becomes checkout permission", async () => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    await expect(
      assertCheckoutNotErasureSentinel({ id: "erased" }, "cus_synthetic"),
    ).rejects.toThrow("erasure_paid_order_configuration_missing");
  });
  it("allows ordinary identities without fault output", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      assertCheckoutNotErasureSentinel({ id: "person", email: "person@example.test" }),
    ).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });
});
