import NextAuth from "next-auth";
import { redirect } from "next/navigation";
import { authConfig, isEmailAuthConfigured } from "../coursebuilder/auth-config";
import { createPostmarkEmailProvider } from "../coursebuilder/email-provider";
import { runOwnFormEmailSignIn } from "../coursebuilder/erasure-self-service";
import { getErasureSelfService } from "../coursebuilder/self-service-runtime";
import { getEnv } from "../env";
import { signIn } from "./auth";

/** Only signInWithEmail's validated server action calls this function. The
 * public Auth.js route keeps its ordinary config and strict token adapter.
 * There is no client-provided purpose flag or process-wide bypass state.
 */
export async function signInFromOwnForm(input: { email: string; form: FormData }) {
  if (!isEmailAuthConfigured()) throw new Error("Email sign-in is disabled");
  const secret = authConfig.secret;
  if (!secret) throw new Error("Email sign-in secret is missing");
  return runOwnFormEmailSignIn({
    email: input.email,
    service: getErasureSelfService(),
    checkEmail: async () => redirect("/check-your-email"),
    signIn: async (allowance) => {
      if (!allowance) return signIn("postmark", input.form);
      // This request's instance alone can persist its one allowed token. GET,
      // public POST, invites and lifecycle sends still use the global adapter.
      const scoped = NextAuth({
        ...authConfig,
        adapter: { ...authConfig.adapter, createVerificationToken: allowance.issue },
        providers: [
          createPostmarkEmailProvider(
            {
              apiKey: getEnv("POSTMARK_API_KEY"),
              from: getEnv("POSTMARK_FROM_EMAIL") ?? "egghead <no-reply@egghead.local>",
            },
            { kind: "self_service", allowance, secret },
          ),
        ],
      });
      return scoped.signIn("postmark", input.form);
    },
  });
}
