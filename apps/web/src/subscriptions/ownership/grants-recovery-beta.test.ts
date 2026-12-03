import { afterEach, expect, it, vi } from "vitest";
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});
it("read-only beta registers no Inngest functions, including recovery", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  const { isReadOnlyBeta } = await import("../../runtime");
  expect(isReadOnlyBeta()).toBe(true);
  const { inngestConfig } = await import("../../inngest/config");
  expect(inngestConfig.functions).toEqual([]);
});
