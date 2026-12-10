import NextAuth, { type DefaultSession, type NextAuthConfig } from "next-auth";

import { authConfig } from "../coursebuilder/auth-config";
import { isLoginOnlyCanary } from "../coursebuilder/login-only-canary";
import { withLoginOnlyRequestPhase } from "../coursebuilder/login-only-deferred-work";

declare module "next-auth" {
  interface Session extends DefaultSession {
    user: {
      id: string;
      role: "admin" | "contributor" | "user";
    } & DefaultSession["user"];
  }

  interface User {
    role?: "admin" | "contributor" | "user";
  }
}

export const authOptions = authConfig satisfies NextAuthConfig;

export const {
  handlers: { GET, POST },
  auth,
  signIn,
  signOut: requestSignOut,
} = NextAuth(authOptions);

// Trusted server-action entry; never a fallback inside a DB getter.
export const signOut = new Proxy(requestSignOut, {
  apply(target, receiver, args) {
    const operation = () => Reflect.apply(target, receiver, args);
    return isLoginOnlyCanary() ? withLoginOnlyRequestPhase(operation) : operation();
  },
});
