import { afterEach, expect, it, vi } from "vitest";

// The real generic delivery function and suppression predicate run; only the
// empty synthetic ledger transport is replaced. No provider or DB connection.
vi.mock("../db/adapter", () => ({
  getEggheadDatabase: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  }),
}));
afterEach(() => vi.unstubAllEnvs());
it("generic email:contract retains enabled, disabled and missing-provider-key checks", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("VERCEL", undefined);
  vi.stubEnv("VERCEL_ENV", undefined);
  vi.stubEnv("VERCEL_PROJECT_NAME", undefined);
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", undefined);
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-generic-contract-key");
  await expect(import("../../../../scripts/email-delivery-contract")).resolves.toBeDefined();
});
