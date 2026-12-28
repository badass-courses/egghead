import type { Adapter } from "@auth/core/adapters";
import type { NextAuthConfig } from "next-auth";
import { signInEmailRefusal } from "@egghead/core/email-identity";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";

import { normalizeBetaAuthEmail } from "./beta-auth-email-identity";
import {
  GITHUB_EMAIL_UNVERIFIED_ERROR,
  GITHUB_NO_MEMBER_ERROR,
  githubMemberError,
} from "./github-provider";
import { reportSignInEmailRefused } from "./sign-in-email-refusal";

type CreateAuthConfigOptions = {
  adapter: Adapter;
  providers: NextAuthConfig["providers"];
  onSignIn?: (userId: string) => Promise<void>;
  onVerifiedEmailSignIn?: (email: string) => Promise<void>;
  authorizeSignIn?: (
    email: string | null | undefined,
    phase: "request" | "callback",
  ) => Promise<boolean>;
  allowNewUsers?: boolean;
  /** Refuse a GitHub sign-in that `findMember` did not decide. */
  githubMembersOnly?: boolean;
  secret?: string | undefined;
};

/**
 * Auth.js's own normalizer folds a full-width address into its plain twin, so
 * the refusal in `signIn` would never see what was typed. Ours keeps it, and
 * always wins: Auth.js lets `options` beat every other field of a provider,
 * and calls a provider function first, so that is done here.
 */
function keepTypedEmail(entry: NextAuthConfig["providers"][number]) {
  const provider = typeof entry === "function" ? entry() : entry;
  if (provider.type !== "email") return entry;
  return {
    ...provider,
    options: { ...provider.options, normalizeIdentifier: normalizeBetaAuthEmail },
  };
}

/**
 * Build the egghead Auth.js config from its parts.
 *
 * Kept free of database and env imports so the account-linking contract can
 * run the real callbacks against a test adapter.
 */
export function createAuthConfig({
  adapter,
  providers,
  onSignIn,
  onVerifiedEmailSignIn,
  authorizeSignIn,
  allowNewUsers,
  githubMembersOnly,
  secret,
}: CreateAuthConfigOptions) {
  return {
    adapter,
    providers: providers.map(keepTypedEmail),
    events: {
      signIn: async ({ user }) => {
        if (!user.id || !onSignIn) return;
        await onSignIn(user.id);
      },
    },
    callbacks: {
      /**
       * A GitHub identity with no verified email may still sign in by its
       * linked GitHub id. Without that link there is nothing safe to match
       * or create, so the user gets a specific `/login` message.
       */
      signIn: async ({ account, profile, user, email }) => {
        // The database compares emails accent-insensitively, so a look-alike
        // (accented, `ß`, full-width, IDN) address is refused before any token
        // or mail. The request gets Auth.js's own check-your-email redirect,
        // the same as any other request; a link click is refused.
        // `providerAccountId` is the requested email; `user` may be its twin.
        const refusal =
          account?.type === "email" ? signInEmailRefusal(account.providerAccountId) : null;
        if (account && refusal) {
          const request = email?.verificationRequest === true;
          reportSignInEmailRefused(request ? "request" : "callback", refusal);
          return request
            ? `/api/auth/verify-request?${new URLSearchParams({ provider: account.provider, type: "email" })}`
            : false;
        }
        // Existing-member mode already decided who this GitHub account is.
        // `user` is a separate read of the link, so it must be that member too.
        // With no decision on the profile, that mode refuses as well.
        const memberError = account?.provider === "github" ? githubMemberError(profile) : undefined;
        if (memberError !== undefined || (githubMembersOnly && account?.provider === "github")) {
          if (memberError) return `/login?error=${memberError}`;
          const same =
            memberError === null &&
            user.email &&
            profile?.email &&
            normalizeSuppressionEmail(user.email) === normalizeSuppressionEmail(profile.email);
          return same ? true : `/login?error=${GITHUB_NO_MEMBER_ERROR}`;
        }
        if (
          authorizeSignIn &&
          !(await authorizeSignIn(
            user.email,
            email?.verificationRequest === true ? "request" : "callback",
          ))
        )
          return false;
        if (allowNewUsers === false && account?.type !== "email") {
          if (!account) return false;
          const linked = await adapter.getUserByAccount?.({
            provider: account.provider,
            providerAccountId: account.providerAccountId,
          });
          if (!linked && (!user.email || !(await adapter.getUserByEmail?.(user.email))))
            return false;
        }
        // Auth.js calls this branch only AFTER consuming and verifying the link.
        // Its initial token-request callback has verificationRequest=true.
        if (account?.type === "email" && email?.verificationRequest !== true && user.email) {
          await onVerifiedEmailSignIn?.(user.email);
        }
        if (account?.provider !== "github" || profile?.email) return true;

        const linkedUser = await adapter.getUserByAccount?.({
          provider: account.provider,
          providerAccountId: account.providerAccountId,
        });

        return linkedUser ? true : `/login?error=${GITHUB_EMAIL_UNVERIFIED_ERROR}`;
      },
      /**
       * The browser and `auth()` both read this answer. Auth.js passes in whole
       * stored rows, so name each value the site uses; the rest stays here.
       * Always return `user`: without it, `auth()` falls back to the whole row.
       */
      session: ({ session, user }) => ({
        user: {
          id: user.id,
          name: user.name ?? null,
          email: user.email,
          image: user.image ?? null,
          role: user.role === "admin" || user.role === "contributor" ? user.role : "user",
        },
        expires: session.expires,
      }),
    },
    pages: {
      error: "/login",
      signIn: "/login",
      verifyRequest: "/check-your-email",
    },
    ...(secret ? { secret } : {}),
    trustHost: true,
  } satisfies NextAuthConfig;
}
