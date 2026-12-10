import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { isLoginOnlySuppressed } from "./login-only-suppression";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import { requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import { getAuthCourseBuilderAdapter } from "../db/adapter";
import { consumeLoginOnlyToken, LOGIN_ONLY_TOKEN_MAX_AGE_SECONDS } from "./login-only-token";
import { createAuthJsAdapter } from "./auth-js-adapter";
import { createBetaAuthAdapter } from "./beta-auth-adapter";

function loginOnlyAdapter() {
  return createAuthJsAdapter(getAuthCourseBuilderAdapter());
}

/** Login-only uses the same narrow existing-user facade, without OAuth linking. */
export function getLoginOnlyAuthStorage() {
  const adapter = createBetaAuthAdapter(loginOnlyAdapter, {
    assertConfigured: requireConstrainedAuth,
    isSuppressed: isLoginOnlySuppressed,
  });
  async function eligibleUser(email: string, issuedAt?: number) {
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
      if (issuedAt !== undefined) {
        // The published adapter returns createdAt, but Auth.js's AdapterUser
        // type omits it. Missing/invalid dates cannot prove prior existence.
        const creation = z.object({ createdAt: z.date() }).safeParse(user);
        // Refuse equality too: timestamp(3) cannot order that tie.
        if (!creation.success || creation.data.createdAt.getTime() >= issuedAt) return null;
      }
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
      if (!(await eligibleUser(token.identifier))) return token;
      try {
        const storage = loginOnlyAdapter();
        if (!storage.createVerificationToken) throw new Error("Auth token storage is unavailable");
        return await storage.createVerificationToken(token);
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
      return claimed &&
        (await eligibleUser(
          token.identifier,
          // expires is timestamp(0), which MySQL may round UP. Use a full
          // second's lower bound, never let that rounding admit a replacement.
          claimed.expires.getTime() - LOGIN_ONLY_TOKEN_MAX_AGE_SECONDS * 1000 - 1000,
        ))
        ? claimed
        : null;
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
