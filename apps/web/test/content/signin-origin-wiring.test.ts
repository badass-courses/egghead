import { MEMBERSHIP_APEX } from "@egghead/core/membership-offer";
import { expect, it, vi } from "vitest";
import { runtimeSignupStartDeps } from "../../src/signup/native-signup-runtime";
import { runtimeNativeSignupWelcomeDeps } from "../../src/signup/native-signup-welcome";
import { runtimeSignInOrigin } from "../../src/signup/signin-origin";

// The start deps open the membership client up front; nothing here queries it.
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: () => ({}),
  getMembershipSqlClient: () => ({}),
}));

// PR 231: every emailed sign-in link and both POST checks read one origin
// source, so a link and the check on its click can't fall back differently.
// The checks' defaults are proven by the auth canary's round trips.
it("every production sign-in link builder uses the one origin source", () => {
  expect(runtimeSignupStartDeps().signInOrigin).toBe(runtimeSignInOrigin);
  expect(runtimeNativeSignupWelcomeDeps().signInOrigin).toBe(runtimeSignInOrigin);
});

const sells = (runtime: string, url: string) => {
  vi.stubEnv("EGGHEAD_RUNTIME", runtime);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", url);
  return runtimeSignupStartDeps().classicSells();
};
it("the classic checkout sells everywhere except production egghead.io", () => {
  try {
    expect(sells("production", MEMBERSHIP_APEX)).toBe(false);
    expect(sells("production", "https://beta.example.invalid")).toBe(true);
    expect(sells("beta", MEMBERSHIP_APEX)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});
