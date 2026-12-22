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
