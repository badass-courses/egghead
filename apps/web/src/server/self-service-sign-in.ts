import NextAuth from "next-auth";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import {
  isLoginOnlyCanary,
  requireConstrainedAuth,
  LoginOnlySignInRefused,
} from "../coursebuilder/login-only-canary";
import PostmarkProvider from "next-auth/providers/postmark";
import { authConfig, isEmailAuthConfigured } from "../coursebuilder/auth-config";
import { createPostmarkEmailProvider } from "../coursebuilder/email-provider";
import { runOwnFormEmailSignIn } from "../coursebuilder/erasure-self-service";
import { getErasureSelfService } from "../coursebuilder/self-service-runtime";
import { getEnv } from "../env";
import { signIn } from "./auth";
import { isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import { admitLoginOnlyRequest } from "../coursebuilder/login-only-response-floor";
import { withLoginOnlyDeferredWork } from "../coursebuilder/login-only-deferred-work";
import { isMembershipApex } from "../membership-host";
import { blockedPeopleBack, oldAccountsBack } from "../signup/signin-link";
import { redirect } from "next/navigation";
import { z } from "zod";
import { parseBetaAuthEmail } from "../coursebuilder/beta-auth-email-identity";
import { safeCallbackPath } from "./auth-callback-path";

/** Only signInWithEmail's validated server action calls this function. The
 * public Auth.js route keeps its ordinary config and strict token adapter.
 * There is no client-provided purpose flag or process-wide bypass state.
 */
async function withOwnFormAdmission<T>(returnPath: () => unknown, operation: () => Promise<T>) {
  const canary = isLoginOnlyCanary();
  const finish = canary ? admitLoginOnlyRequest() : undefined;
  if (canary && !finish) redirect("/login?error=EmailSignin");
  const run = async () => {
    try {
      return await operation();
    } finally {
      await finish?.();
    }
  };
  if (!canary) return run();
  // Only this form on egghead.io offers an old account, never the public Auth.js route. Off,
  // there is nothing to run, so the request does what it always did.
  if (!oldAccountsBack() || !isMembershipApex()) return withLoginOnlyDeferredWork(run);
  return withLoginOnlyDeferredWork(run, async ({ reason, email }, latestStartAt) => {
    if (reason !== "no_account" && !(reason === "blocked" && blockedPeopleBack())) return;
    const { sendBlockedAddressLink, sendOldAccountLink } = await import("../signup/old-account");
    const send = reason === "blocked" ? sendBlockedAddressLink : sendOldAccountLink;
    await send({ email, next: returnPath(), latestStartAt });
  });
}

export function signInFromOwnForm(input: { email: string; form: FormData }) {
  return withOwnFormAdmission(
    () => input.form.get("redirectTo"),
    () => checkedOwnFormSignIn(input),
  );
}

/** Action entry: admission/timer precede FormData.get, callback validation,
 * normalization and identity work. Next has already decoded the multipart body,
 * independently of membership, under its effective 1 MiB server-action limit
 * (no project override). Edge Firewall rules protect that pre-action work.
 */
export function signInEmailAction(callbackUrl: string, formData: FormData) {
  const next = () => callbackUrl;
  return withOwnFormAdmission(next, async () => {
    const emailValue = formData.get("email");
    const returnPath = safeCallbackPath(callbackUrl);
    const email = isBetaAuthEnabled()
      ? parseBetaAuthEmail(emailValue)
      : z.email().safeParse(typeof emailValue === "string" ? emailValue.trim() : emailValue);
    if (!email.success) {
      const searchParams = new URLSearchParams({ callbackUrl: returnPath, error: "EmailSignin" });
      redirect(`/login?${searchParams.toString()}`);
    }
    const form = new FormData();
    form.set("email", email.data);
    form.set("redirectTo", returnPath);
    return checkedOwnFormSignIn({ email: email.data, form });
  });
}

/**
 * The login-only configuration check first, so a missing setting refuses with
 * its alert line rather than the reviewed body's "disabled" or "secret" error.
 * The reviewed body below stays exactly as it is.
 */
function checkedOwnFormSignIn(input: { email: string; form: FormData }) {
  if (isLoginOnlyCanary()) requireConstrainedAuth();
  return performOwnFormSignIn(input);
}

async function performOwnFormSignIn(input: { email: string; form: FormData }) {
  if (!isEmailAuthConfigured()) throw new Error("Email sign-in is disabled");
  const secret = authConfig.secret;
  if (!secret) throw new Error("Email sign-in secret is missing");
  if (isLoginOnlyCanary()) {
    requireConstrainedAuth();
    try {
      return await signIn("postmark", input.form);
    } catch (error) {
      if (isRedirectError(error)) throw error;
      // Server actions rethrow Auth.js causes to their platform logger. Keep
      // that second error surface closed too, not only Auth.js own logger.
      throw new LoginOnlySignInRefused();
    }
  }
  if (isBetaAuthEnabled()) {
    // Reclaim is not part of this capability. Support must lift tombstones;
    // both initial requests and callbacks use the ordinary strict adapter.
    requireBetaAuthSuppressionKey();
    return signIn("postmark", input.form);
  }
  return runOwnFormEmailSignIn({
    email: input.email,
    service: getErasureSelfService(),
    checkEmail: async () => {
      // A separate redirect leaks the daily limit through its URL/cookie shape.
      // Use the SAME Auth.js action, but persist no token and deliver no email.
      // This private instance never leaves the form and grants no capability.
      const quiet = NextAuth({
        ...authConfig,
        adapter: {
          ...authConfig.adapter,
          createVerificationToken: async (token) => token,
        },
        providers: [
          PostmarkProvider({
            sendVerificationRequest: async () => {},
          }),
        ],
      });
      return quiet.signIn("postmark", input.form);
    },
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
