import { afterEach, beforeEach, expect, it, vi } from "vitest";
const request = vi.hoisted(() => ({ connection: vi.fn(async () => {}) }));
vi.mock("next/server", () => ({ connection: request.connection }));
import { subscriptionCheckoutAtRequest } from "../../src/subscriptions/request-checkout";
beforeEach(() => {
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "synthetic-webhook");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
it("the same imported pricing gate sees an environment change on the next request", async () => {
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
  expect(await subscriptionCheckoutAtRequest()).toBe(false);
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "1");
  expect(await subscriptionCheckoutAtRequest()).toBe(true);
  expect(request.connection).toHaveBeenCalledTimes(2);
});
it("the environment is read after the connection boundary, never during module/build evaluation", async () => {
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
  request.connection.mockImplementationOnce(async () => {
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "1");
  });
  expect(await subscriptionCheckoutAtRequest()).toBe(true);
});
