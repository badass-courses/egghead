import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APPROVED_PAUSE_WAIVERS_SHA256,
  canonicalPauseWaivers,
  createPauseWaiverPolicy,
  requireApprovedPauseWaivers,
  type PauseWaiverManifest,
} from "../grants/pause-waivers";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const end = 1_900_000_000;
function syntheticManifest(): PauseWaiverManifest {
  return {
    version: 1,
    waivers: Array.from({ length: 47 }, (_, i) => ({
      invoiceSha256: hash(`in_synthetic_${i}`),
      subscriptionSha256: hash(`sub_synthetic_${i}`),
      periodEnd: end,
    })),
  };
}
const input = {
  invoiceId: "in_synthetic_0",
  subscriptionId: "sub_synthetic_0",
  subscriptionStatus: "active",
  invoiceStatus: "void",
  periodEnd: end,
  invoiceLinePeriodEnd: end,
};

describe("reviewed one-period pause waivers", () => {
  it("matches only the exact invoice/subscription pair and current active void period", () => {
    const policy = createPauseWaiverPolicy(syntheticManifest());
    expect(policy.allows(input)).toBe(true);
    expect(policy.allows({ ...input, invoiceId: "in_another_synthetic" })).toBe(false);
    expect(policy.allows({ ...input, subscriptionId: "sub_another_synthetic" })).toBe(false);
    expect(policy.allows({ ...input, invoiceStatus: "open" })).toBe(false);
  });
  it.each(["past_due", "canceled", "unpaid", "trialing", "paused"])(
    "never waives fresh %s state",
    (subscriptionStatus) => {
      expect(
        createPauseWaiverPolicy(syntheticManifest()).allows({ ...input, subscriptionStatus }),
      ).toBe(false);
    },
  );
  it("cannot roll the reviewed waiver into a later unpaid period", () => {
    const policy = createPauseWaiverPolicy(syntheticManifest());
    expect(policy.allows({ ...input, periodEnd: end + 1, invoiceLinePeriodEnd: end + 100 })).toBe(
      false,
    );
  });
  it("cannot exceed the actual matching invoice-line period either", () => {
    expect(
      createPauseWaiverPolicy(syntheticManifest()).allows({
        ...input,
        invoiceLinePeriodEnd: end - 1,
      }),
    ).toBe(false);
  });
  it("canonical hash ignores JSON layout and entry order, not identities or caps", () => {
    const original = syntheticManifest();
    const reversed = { ...original, waivers: original.waivers.toReversed() };
    expect(canonicalPauseWaivers(original)).toBe(canonicalPauseWaivers(reversed));
    expect(createPauseWaiverPolicy(original).manifestSha256).toBe(
      hash(canonicalPauseWaivers(original)),
    );
    expect(APPROVED_PAUSE_WAIVERS_SHA256).toMatch(/^[a-f0-9]{64}$/);
  });
  it("production rejects missing, malformed, extra-field and nonapproved manifests; no empty fallback", () => {
    expect(() => requireApprovedPauseWaivers(undefined)).toThrow("missing");
    expect(() => requireApprovedPauseWaivers("not json")).toThrow();
    expect(() =>
      requireApprovedPauseWaivers(JSON.stringify({ ...syntheticManifest(), allowAllVoids: true })),
    ).toThrow();
    // Synthetic identities are NOT the approved private customer manifest.
    expect(() => requireApprovedPauseWaivers(JSON.stringify(syntheticManifest()))).toThrow(
      "not approved",
    );
  });
});
