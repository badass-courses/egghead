import type { Adapter } from "@auth/core/adapters";
import type { NextAuthConfig } from "next-auth";

import { GITHUB_EMAIL_UNVERIFIED_ERROR } from "./github-provider";

export type SignInAuthorizationContext = {
  account: { type: string; provider: string; providerAccountId: string } | null;
  userId: string | undefined;
  verificationRequest: boolean;
};

type CreateAuthConfigOptions = {
  adapter: Adapter;
  providers: NextAuthConfig["providers"];
  onSignIn?: (userId: string) => Promise<void>;
  onVerifiedEmailSignIn?: (email: string) => Promise<void>;
  authorizeSignIn?: (
    email: string | null | undefined,
    accountType?: string,
    context?: SignInAuthorizationContext,
  ) => Promise<boolean>;
  allowNewUsers?: boolean;
  secret?: string | undefined;
};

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
  secret,
}: CreateAuthConfigOptions) {
  return {
    adapter,
    providers,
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
        if (
          authorizeSignIn &&
          !(await authorizeSignIn(user.email, account?.type, {
            account: account ?? null,
            userId: user.id,
            verificationRequest: email?.verificationRequest === true,
          }))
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
      session: ({ session, user }) => {
        if (session.user && user.id) {
          session.user.id = user.id;
          session.user.role =
            user.role === "admin" || user.role === "contributor" ? user.role : "user";
        }

        return session;
      },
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
