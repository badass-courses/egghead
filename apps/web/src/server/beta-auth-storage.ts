import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { isLoginOnlySuppressed } from "./login-only-suppression";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import { requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import { getAuthCourseBuilderAdapter } from "../db/adapter";
import { consumeLoginOnlyToken, createLoginOnlyToken } from "./login-only-token";
import { createAuthJsAdapter } from "./auth-js-adapter";
import { createBetaAuthAdapter } from "./beta-auth-adapter";

function loginOnlyAdapter() {
  return createAuthJsAdapter(getAuthCourseBuilderAdapter());
}

/** Existing users only: Auth.js may set emailVerified on first sign-in and
 * write session/token rows. No user creation, linking or other user mutation.
 */
export function getLoginOnlyAuthStorage() {
  const adapter = createBetaAuthAdapter(loginOnlyAdapter, {
    assertConfigured: requireConstrainedAuth,
    isSuppressed: isLoginOnlySuppressed,
  });
  async function eligibleUser(email: string, boundUserId?: string) {
    requireConstrainedAuth();
    try {
      if (await isLoginOnlySuppressed(email)) return null;
      const user = await loginOnlyAdapter().getUserByEmail?.(email);
      if (
        !user ||
        normalizeSuppressionEmail(email) !== normalizeSuppressionEmail(user.email) ||
        (await isLoginOnlySuppressed(user.email))
      )
        return null;
      if (boundUserId !== undefined && user.id !== boundUserId) return null;
      return user;
    } catch {
      console.error("[auth] Login-only identity lookup failed");
      return null;
    }
  }
  return {
    ...adapter,
    // Auth.js performs this lookup before the request callback. A refusal is
    // null, not an exception revealing suppression through a different page.
    getUserByEmail: eligibleUser,
    async createVerificationToken(
      token: Parameters<NonNullable<typeof adapter.createVerificationToken>>[0],
    ) {
      const user = await eligibleUser(token.identifier);
      if (!user) return token;
      try {
        return await createLoginOnlyToken(token, user.id);
      } catch {
        console.error("[auth] Login-only token persistence failed");
        return token;
      }
    },
    async useVerificationToken(token: Parameters<typeof consumeLoginOnlyToken>[0]) {
      requireConstrainedAuth();
      // Burn the exact pair BEFORE eligibility checks, even when it is refused
      // now. Only a successful one-row DELETE can ever reach a session.
      const claimed = await consumeLoginOnlyToken(token);
      return claimed && (await eligibleUser(token.identifier, claimed.userId)) ? claimed : null;
    },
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
      isSuppressed: runtimeSuppressionCheck("access"),
    },
  );
}
