import NextAuth, { type DefaultSession } from "next-auth";

import { authConfig } from "../coursebuilder/auth-config";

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

export const {
  handlers: { GET, POST },
  auth,
  signIn,
  signOut,
} = NextAuth(authConfig);
