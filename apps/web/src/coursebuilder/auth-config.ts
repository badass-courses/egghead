import { createAuthJsAdapter, createBetaSessionAdapter } from "../server/auth-js-adapter";
import type { NextAuthConfig } from "next-auth";
import { logger } from "@coursebuilder/utils/logger";

import { getCourseBuilderAdapter, getAuthCourseBuilderAdapter } from "../db/adapter";
import { getBetaAuthStorage, getLoginOnlyAuthStorage } from "../server/beta-auth-storage";
import { isLoginOnlyCanary, requireConstrainedAuth } from "./login-only-canary";
import { normalizeBetaAuthEmail } from "./beta-auth-email-identity";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { isAuthEnabled, isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "./auth-capability";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";
import { getEnv } from "../env";
import { claimAnonymousLessonCompletions } from "../progress/anonymous-lesson-progress";
import { createAuthConfig } from "./auth-config-factory";
import { getErasureSelfService } from "./self-service-runtime";
import { getAuthSecret } from "./auth-secret";
import { isEmailAuthEnabled } from "./email-auth";
import { isEmailDeliveryEnabled } from "./email-delivery";
import { createPostmarkEmailProvider } from "./email-provider";
import { createGithubProvider } from "./github-provider";

const LOCAL_EMAIL_FROM = "egghead development <no-reply@egghead.local>";
const authSecret = getAuthSecret();

export function isGithubAuthConfigured() {
  if (!isAuthEnabled() || isLoginOnlyCanary()) return false;
  const githubClientId = getEnv("GITHUB_CLIENT_ID");
  const githubClientSecret = getEnv("GITHUB_CLIENT_SECRET");

  return Boolean(githubClientId && githubClientSecret);
}

export function isEmailAuthConfigured() {
  if (!isAuthEnabled()) return false;
  const postmarkApiKey = getEnv("POSTMARK_API_KEY");
  const postmarkFromEmail = getEnv("POSTMARK_FROM_EMAIL");

  return isEmailAuthEnabled({
    deliveryEnabled: isEmailDeliveryEnabled(getEnv("SEND_EMAILS")),
    postmarkApiKey,
    postmarkFromEmail,
    runtime: getEggheadRuntime(),
  });
}

function getAuthProviders(): NextAuthConfig["providers"] {
  if (!isAuthEnabled()) return [];
  const githubClientId = getEnv("GITHUB_CLIENT_ID");
  const githubClientSecret = getEnv("GITHUB_CLIENT_SECRET");
  const postmarkApiKey = getEnv("POSTMARK_API_KEY");
  const postmarkFromEmail = getEnv("POSTMARK_FROM_EMAIL");
  const providers: NextAuthConfig["providers"] = [];

  if (!isLoginOnlyCanary() && githubClientId && githubClientSecret) {
    providers.push(
      createGithubProvider({
        clientId: githubClientId,
        clientSecret: githubClientSecret,
        ...(isBetaAuthEnabled() ? { normalizeIdentifier: normalizeBetaAuthEmail } : {}),
      }),
    );
  }

  if (isEmailAuthConfigured()) {
    providers.push(
      createPostmarkEmailProvider({
        apiKey: postmarkApiKey,
        from: postmarkFromEmail ?? LOCAL_EMAIL_FROM,
      }),
    );
  }

  return providers;
}

async function claimAnonymousProgressOnSignIn(userId: string) {
  try {
    await claimAnonymousLessonCompletions(userId);
  } catch (error) {
    logger.error(
      error instanceof Error ? error : new Error("Unknown anonymous lesson progress claim failure"),
      { operation: "claimAnonymousLessonCompletions" },
    );
  }
}

// Constrained storage opens its primary writer lazily after configuration guards.
const adapter = createAuthJsAdapter(
  isBetaAuthEnabled() || isLoginOnlyCanary()
    ? getCourseBuilderAdapter()
    : getAuthCourseBuilderAdapter(),
);
const readOnlyBeta = isReadOnlyBeta();
const betaAuth = isBetaAuthEnabled();
const loginOnly = isLoginOnlyCanary();
const loginOnlyStorage = loginOnly ? getLoginOnlyAuthStorage() : undefined;
const checkSuppression = runtimeSuppressionCheck("access");
const resolvedAuthConfig = createAuthConfig({
  adapter:
    loginOnlyStorage ??
    (betaAuth ? getBetaAuthStorage() : readOnlyBeta ? createBetaSessionAdapter(adapter) : adapter),
  providers: getAuthProviders(),
  ...(loginOnlyStorage
    ? {
        allowNewUsers: false,
        authorizeSignIn: async (email: string | null | undefined, phase) => {
          requireConstrainedAuth();
          // Initial requests acknowledge every identity identically. Storage
          // and delivery independently refuse ineligible identities silently.
          return (
            phase === "request" ||
            Boolean(email && (await loginOnlyStorage.getUserByEmail?.(email)))
          );
        },
      }
    : betaAuth
      ? {
          allowNewUsers: false,
          authorizeSignIn: async (email: string | null | undefined) => {
            requireBetaAuthSuppressionKey();
            return !(await checkSuppression(email ?? ""));
          },
        }
      : {}),
  ...(readOnlyBeta || loginOnly
    ? {}
    : {
        onSignIn: claimAnonymousProgressOnSignIn,
        onVerifiedEmailSignIn: async (email: string) => getErasureSelfService().complete(email),
      }),
  secret: authSecret,
}) satisfies NextAuthConfig;

export const authConfig = {
  ...resolvedAuthConfig,
  ...(betaAuth || loginOnly
    ? {
        // Auth.js defaults include Error causes and adapter arguments. A failed
        // constrained sign-in must not log credentials, links or private mailboxes.
        logger: {
          error: () =>
            console.error(
              loginOnly ? "[auth] Sign-in failed" : "[auth] Beta authentication failed",
            ),
          warn: () =>
            console.warn(
              loginOnly ? "[auth] Sign-in warning" : "[auth] Beta authentication warning",
            ),
          debug: () => undefined,
        },
      }
    : {}),
} satisfies NextAuthConfig;
