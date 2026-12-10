import { deferLoginOnlyToken } from "../coursebuilder/login-only-deferred-work";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { isLoginOnlySuppressed } from "./login-only-suppression";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import { requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import { getAuthCourseBuilderAdapter, getAuthUserForLoginOnlyEligibility } from "../db/adapter";
import { consumeLoginOnlyToken, createLoginOnlyToken } from "./login-only-token";
import { createAuthJsAdapter } from "./auth-js-adapter";
import { createBetaAuthAdapter } from "./beta-auth-adapter";

function loginOnlyAdapter() {
  return createAuthJsAdapter(getAuthCourseBuilderAdapter());
}

async function eligibleUser(email: string, boundUserId?: string) {
  requireConstrainedAuth();
  let failed = false;
  async function read<T>(operation: () => Promise<T>): Promise<T | null> {
    try {
      return await operation();
    } catch {
      failed = true;
      return null;
    }
  }
  // Never short-circuit this sequence, even on suppression or transport errors.
  // Missing identities repeat the requested address for the second check.
  const requestedSuppressed = await read(() => isLoginOnlySuppressed(email));
  const user = await read(() => getAuthUserForLoginOnlyEligibility(email));
  const returnedSuppressed = await read(() => isLoginOnlySuppressed(user?.email ?? email));
  if (failed) console.error("[auth] Login-only identity lookup failed");
  if (
    failed ||
    requestedSuppressed ||
    returnedSuppressed ||
    !user ||
    normalizeSuppressionEmail(email) !== normalizeSuppressionEmail(user.email) ||
    (boundUserId !== undefined && user.id !== boundUserId)
  )
    return null;
  return user;
}

/** Existing users only: Auth.js may set emailVerified on first sign-in and
 * write session/token rows. No user creation, linking or other user mutation.
 */
export function getLoginOnlyAuthStorage() {
  const adapter = createBetaAuthAdapter(loginOnlyAdapter, {
    assertConfigured: requireConstrainedAuth,
    isSuppressed: isLoginOnlySuppressed,
  });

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
      const userId = user.id;
      deferLoginOnlyToken(async () => {
        // Recheck the captured issuing identity after the response. A replaced
        // or newly suppressed user must not get a token or mail.
        if (!(await eligibleUser(token.identifier, userId))) return false;
        await createLoginOnlyToken(token, userId);
        return true;
      });
      return token;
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
      isSuppressed: runtimeSuppressionCheck("send"),
    },
  );
}
