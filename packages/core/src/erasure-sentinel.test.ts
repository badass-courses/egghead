import { describe, expect, it } from "vitest";
import {
  ERASURE_SENTINEL_EMAIL,
  ERASURE_SENTINEL_USER_ID,
  ErasureSentinelRefusal,
  erasureSentinelSupportFault,
  isErasureSentinelUser,
} from "./erasure-sentinel";

describe("reserved erasure financial sentinel", () => {
  it.each([
    "erased",
    "erased@users.invalid",
    " ERASED@USERS.INVALID\n",
    { id: "erased" },
    { email: "erased@users.invalid" },
    { id: "other", email: "erased@users.invalid" },
  ])("refuses either reserved identity component: %j", (identity) => {
    expect(isErasureSentinelUser(identity)).toBe(true);
  });
  it.each([
    null,
    undefined,
    "person",
    "erased@example.test",
    { id: "person", email: "person@example.test" },
    { id: null, email: null },
  ])("does not classify ordinary or missing identity as sentinel: %j", (identity) => {
    expect(isErasureSentinelUser(identity)).toBe(false);
  });
  it("pins Scrubber's exact synthetic identity and fixed typed refusal", () => {
    expect(ERASURE_SENTINEL_USER_ID).toBe("erased");
    expect(ERASURE_SENTINEL_EMAIL).toBe("erased@users.invalid");
    expect(new ErasureSentinelRefusal()).toMatchObject({
      message: "erasure_parked_paid_order",
      code: "erasure_parked_paid_order",
      reason: "erasure_sentinel_user",
      retryable: false,
    });
  });
  it("emits only a domain-separated keyed opaque customer reference", async () => {
    const first = await erasureSentinelSupportFault({
      customerId: "cus_synthetic",
      key: "synthetic_key",
    });
    expect(first).toEqual({
      event: "support_fault",
      name: "erasure_parked_paid_order",
      code: "erasure_parked_paid_order",
      reason: "erasure_sentinel_user",
      retryable: false,
      customerRef: expect.stringMatching(/^[a-f0-9]{24}$/),
    });
    expect(
      await erasureSentinelSupportFault({ customerId: "cus_synthetic", key: "synthetic_key" }),
    ).toEqual(first);
    expect(
      await erasureSentinelSupportFault({ customerId: "cus_synthetic", key: "other_key" }),
    ).not.toEqual(first);
    expect(JSON.stringify(first)).not.toContain("cus_synthetic");
    expect(JSON.stringify(first)).not.toContain("synthetic_key");
  });
  it("never falls back to an unkeyed customer hash", async () => {
    await expect(
      erasureSentinelSupportFault({ customerId: "cus_synthetic", key: undefined }),
    ).rejects.toThrow("erasure_paid_order_configuration_missing");
    expect(await erasureSentinelSupportFault({ customerId: null, key: undefined })).toMatchObject({
      customerRef: null,
      event: "support_fault",
    });
  });
});
