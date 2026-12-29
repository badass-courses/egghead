import { afterEach, expect, test, vi } from "vitest";
import { discountCountry } from "../../src/subscriptions/discount-pricing";

const headers = new Headers({ "x-vercel-ip-country": "US" });

function rehearsal() {
  vi.stubEnv("EGGHEAD_LOCAL_COUNTRY", "SK");
  vi.stubEnv("EGGHEAD_LOCAL_MEMBERSHIP", "true");
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("VERCEL", undefined);
  vi.stubEnv("VERCEL_ENV", undefined);
}
afterEach(() => vi.unstubAllEnvs());

test("a local rehearsal can choose its country", () => {
  rehearsal();
  expect(discountCountry(headers)).toBe("SK");
});

test.each([
  ["VERCEL", "1"],
  ["VERCEL_ENV", "preview"],
  ["NODE_ENV", "production"],
  ["EGGHEAD_RUNTIME", "production"],
  ["EGGHEAD_RUNTIME", "beta"],
  ["EGGHEAD_LOCAL_MEMBERSHIP", undefined],
])("deployed regional pricing ignores the override (%s=%s)", (name, value) => {
  rehearsal();
  vi.stubEnv(name, value);
  expect(discountCountry(headers)).toBe("US");
});
