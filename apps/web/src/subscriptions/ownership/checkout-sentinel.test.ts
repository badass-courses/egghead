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
  it("refuses a returned-id collision or replay before writing the new actor's mapping", async () => {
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
    const create = vi.fn<Parameters<typeof getCheckoutCustomer>[0]["customers"]["create"]>(
        async () => customer,
      ),
      update = vi.fn(),
      save = vi.fn();
    const findCustomerOwner = vi.fn(async (id: string) =>
      id === mapping.identifier ? { userId: mapping.userId } : null,
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      getCheckoutCustomer({
        user: { id: "new_person", email: customer.email },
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
    expect(create).toHaveBeenCalledOnce(); // New actor creation is valid; a colliding returned id is not.
    expect(create.mock.calls[0]?.[0]).toMatchObject({ metadata: { userId: "new_person" } });
    expect(findCustomerOwner).toHaveBeenCalledWith("cus_synthetic");
    expect(update).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it("missing keyed logging configuration never becomes checkout permission", async () => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      assertCheckoutNotErasureSentinel({ id: "erased" }, "cus_synthetic"),
    ).rejects.toBeInstanceOf(ErasureSentinelRefusal);
  });
  it("checks a live mapping's Stripe-id owner before any provider call", async () => {
    const input = setup();
    input.findCustomerOwner.mockResolvedValue({ userId: "erased" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(getCheckoutCustomer(input)).rejects.toBeInstanceOf(ErasureSentinelRefusal);
    expect(input.findCustomerOwner).toHaveBeenCalledWith("cus_synthetic");
    expect(input.customers.retrieve).not.toHaveBeenCalled();
    expect(input.customers.create).not.toHaveBeenCalled();
    expect(input.customers.update).not.toHaveBeenCalled();
    expect(input.adapter.createMerchantCustomer).not.toHaveBeenCalled();
  });
  it("new CB identities get fresh customers, even with the same returning email", async () => {
    type Input = Parameters<typeof getCheckoutCustomer>[0];
    const create = vi.fn<Input["customers"]["create"]>(async (input) => {
      const id = input.metadata["userId"];
      if (!id) throw new Error("Expected actor metadata");
      return {
        id: `cus_${id}`,
        email: input.email ?? null,
        metadata: input.metadata,
        livemode: false,
      };
    });
    const save = vi.fn<Input["adapter"]["createMerchantCustomer"]>(async (input) => {
      if (!input.userId || !input.merchantAccountId || !input.identifier)
        throw new Error("Expected actor mapping");
      return {
        id: `mc_${input.identifier}`,
        userId: input.userId,
        merchantAccountId: input.merchantAccountId,
        identifier: input.identifier,
        createdAt: null,
        status: 1,
      };
    });
    await Promise.all(
      ["new_person_1", "new_person_2"].map(async (id) => {
        const input = setup();
        const customer = await getCheckoutCustomer({
          ...input,
          user: { id, email: "returner@example.test" },
          adapter: { getMerchantCustomerForUserId: async () => null, createMerchantCustomer: save },
          findCustomerOwner: async () => null,
          customers: { ...input.customers, create },
        });
        expect(customer).toBe(`cus_${id}`);
      }),
    );
    expect(create).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(2);
    const first = create.mock.calls[0]?.[1].idempotencyKey,
      second = create.mock.calls[1]?.[1].idempotencyKey;
    expect(first).toMatch(/^membership-customer-[a-f0-9]{64}-cb-born$/);
    expect(first).not.toBe(second);
  });
  it("allows ordinary identities without fault output", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      assertCheckoutNotErasureSentinel({ id: "person", email: "person@example.test" }),
    ).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });
});
