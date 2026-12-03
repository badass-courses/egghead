import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import { requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import { getAuthCourseBuilderAdapter } from "../db/adapter";
import { consumeLoginOnlyToken } from "./login-only-token";
import { createAuthJsAdapter } from "./auth-js-adapter";
import { createBetaAuthAdapter } from "./beta-auth-adapter";

/** Login-only uses the same narrow existing-user facade, without OAuth linking. */
export function getLoginOnlyAuthStorage() {
  const adapter = createBetaAuthAdapter(
    () => ({
      ...createAuthJsAdapter(getAuthCourseBuilderAdapter()),
      useVerificationToken: consumeLoginOnlyToken,
    }),
    {
      assertConfigured: requireConstrainedAuth,
      isSuppressed: runtimeSuppressionCheck("send"),
    },
  );
  return {
    ...adapter,
    async createUser() {
      throw new Error("Login-only registration is closed");
    },
    async linkAccount() {
      throw new Error("Login-only account linking is closed");
    },
  };
}

/** Shared by Auth.js and its mail provider so neither bypasses strict identity checks. */
export function getBetaAuthStorage() {
  return createBetaAuthAdapter(
    () => createAuthJsAdapter(getAuthCourseBuilderAdapter(), { fixedAccountInsert: true }),
    {
      assertConfigured: () => {
        if (!isBetaAuthEnabled()) throw new Error("Beta auth writer is disabled");
        requireBetaAuthSuppressionKey();
      },
      isSuppressed: runtimeSuppressionCheck("send"),
    },
  );
}
