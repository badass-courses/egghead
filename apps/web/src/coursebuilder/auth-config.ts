import { createAuthJsAdapter, createBetaSessionAdapter } from "../server/auth-js-adapter";
import type { NextAuthConfig } from "next-auth";
import { existingLinkedOAuth } from "@egghead/core/erasure-identity";
import { logger } from "@coursebuilder/utils/logger";

import { getSignInCourseBuilderAdapter } from "../db/adapter";
import { getBetaAuthStorage } from "../server/beta-auth-storage";
import { normalizeBetaAuthEmail } from "./beta-auth-email-identity";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { isAuthEnabled, isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "./auth-capability";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";
import { getEnv } from "../env";
import { claimAnonymousLessonCompletions } from "../progress/anonymous-lesson-progress";
import { createAuthConfig, type SignInAuthorizationContext } from "./auth-config-factory";
import { getErasureSelfService } from "./self-service-runtime";
import { getAuthSecret } from "./auth-secret";
import { isEmailAuthEnabled } from "./email-auth";
import { isEmailDeliveryEnabled } from "./email-delivery";
import { createPostmarkEmailProvider } from "./email-provider";
import { createGithubProvider } from "./github-provider";

const LOCAL_EMAIL_FROM = "egghead development <no-reply@egghead.local>";
const authSecret = getAuthSecret();

export function isGithubAuthConfigured() {
  if (!isAuthEnabled()) return false;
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

  if (githubClientId && githubClientSecret) {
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

const adapter = createAuthJsAdapter(getSignInCourseBuilderAdapter());
const readOnlyBeta = isReadOnlyBeta();
const betaAuth = isBetaAuthEnabled();
const checkSuppression = runtimeSuppressionCheck("marketing");
const resolvedAuthConfig = createAuthConfig({
  adapter: betaAuth
    ? getBetaAuthStorage()
    : readOnlyBeta
      ? createBetaSessionAdapter(adapter)
      : adapter,
  providers: getAuthProviders(),
  ...(betaAuth ? { allowNewUsers: false } : {}),
  authorizeSignIn: async (
    email: string | null | undefined,
    accountType?: string,
    context?: SignInAuthorizationContext,
  ) => {
    if (betaAuth) {
      requireBetaAuthSuppressionKey();
      return !(await checkSuppression(email ?? ""));
    }
    if (process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]) return true;
    if (accountType === "email") {
      // The request is publicly indistinguishable for unknown/refused accounts.
      // The named token + provider facade makes it non-delivering, not a new
      // identity. A verified click still requires the exact existing account.
      if (context?.verificationRequest) return true;
      return Boolean(email && (await getSignInCourseBuilderAdapter().getUserByEmail?.(email)));
    }
    const linked = await existingLinkedOAuth({
      account: context?.account,
      userId: context?.userId,
      getLinked: async (account) => adapter.getUserByAccount?.(account),
    });
    if (!linked) console.warn("erasure_suppression: missing_key_new_user_or_link_refused count=1");
    return linked;
  },
  ...(readOnlyBeta
    ? {}
    : {
        onSignIn: async (userId: string) => {
          if (process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"])
            await claimAnonymousProgressOnSignIn(userId);
        },
        onVerifiedEmailSignIn: async (email: string) => getErasureSelfService().complete(email),
      }),
  secret: authSecret,
}) satisfies NextAuthConfig;

export const authConfig = {
  ...resolvedAuthConfig,
  ...(betaAuth
    ? {
        // Auth.js defaults include Error causes and adapter arguments. A failed
        // beta sign-in must not log credentials, link tokens or private mailboxes.
        logger: {
          error: () => console.error("[auth] Beta authentication failed"),
          warn: () => console.warn("[auth] Beta authentication warning"),
          debug: () => undefined,
        },
      }
    : {}),
} satisfies NextAuthConfig;
