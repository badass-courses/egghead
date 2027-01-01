import { contentReturnPath } from "@egghead/core/content-return";
import { membershipDestination } from "@egghead/core/membership-offer";
import { z } from "zod";
import { withLoginOnlyRequestPhase } from "../coursebuilder/login-only-deferred-work";
import { sendEmail } from "../coursebuilder/email-delivery";
import { getAuthMysqlPool, type AuthSqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { getEnv } from "../env";
import { issueSignInLink, signInLinksAvailable } from "./signin-link";
import { runtimeSignInOrigin } from "./signin-origin";
import { signupEmail } from "./signup-emails";
import type { OutboundEmail } from "../coursebuilder/email-delivery";
import { withLinkCode } from "./link-code";

/** Fixed lines: never an address, user id, token or cause. */
export const SIGNUP_WELCOME_SKIPPED = "[signup] Native signup welcome skipped";
/** Thrown to the worker, without the alert token: only the logged line alerts. */
export const SIGNUP_WELCOME_ERROR = "[signup] Native signup welcome failed";
export const SIGNUP_WELCOME_FAILURE = SIGNUP_WELCOME_ERROR + " alert=signup-welcome-failed";

export type WelcomeOutcome = "sent" | "skipped";

export type NativeSignupWelcomeDeps = {
  /** Sign-in links live in the auth facade, which only constrained auth opens. */
  readonly authEnabled: () => boolean;
  readonly userEmail: (userId: string) => Promise<string | null>;
  readonly issueSignInLink: (input: {
    readonly userId: string;
    readonly now: Date;
  }) => Promise<string>;
  readonly send: (email: OutboundEmail) => Promise<void>;
  /** The origin the link is built on: the one the click check uses. */
  readonly signInOrigin: () => Promise<string>;
  readonly from: () => string;
  readonly now: () => Date;
};

/** The lesson the buyer came from: only the address Stripe's page led back to has it.
 * Undefined for anything else, and never an error, so it can't cost anyone the mail. */
export function paidReturn(session: unknown): string | undefined {
  const paid = z.object({ success_url: z.string() }).safeParse(session);
  if (!paid.success || !URL.canParse(paid.data.success_url)) return undefined;
  const { origin, pathname, searchParams } = new URL(paid.data.success_url);
  const lessons = searchParams.getAll("returnTo");
  if (!membershipDestination(origin) || pathname !== "/signup/thanks" || lessons.length !== 1)
    return undefined;
  return contentReturnPath(lessons[0]) ?? undefined;
}

/** Where the welcome click lands: the sign-in button, then the team roster, the lesson
 * they came from, or home. No email in the URL. */
export function welcomeSignInUrl(origin: string, secret: string, team = false, returnTo?: string) {
  const url = new URL("/signin/link", origin);
  url.searchParams.set("next", team ? "/team" : (contentReturnPath(returnTo) ?? "/"));
  return withLinkCode(url.href, secret);
}

/**
 * After the seat is saved, send the new member one transactional sign-in
 * link: token only, no marketing or lifecycle hooks. Outside constrained auth
 * the facade cannot issue it, so log a fixed line and finish; the buyer can
 * still sign in from the login page. A failure throws a value-free error so
 * the durable step retries. Sending is the last call, so a retry can leave an
 * unused link behind (it expires) but only resends after an ambiguous send.
 */
export async function sendNativeSignupWelcome(
  userId: string,
  deps: NativeSignupWelcomeDeps = runtimeNativeSignupWelcomeDeps(),
  team = false,
  returnTo?: string,
): Promise<WelcomeOutcome> {
  if (!deps.authEnabled()) {
    console.info(SIGNUP_WELCOME_SKIPPED);
    return "skipped";
  }
  try {
    const email = await deps.userEmail(userId);
    if (!email) {
      console.info(SIGNUP_WELCOME_SKIPPED);
      return "skipped";
    }
    const secret = await deps.issueSignInLink({ userId, now: deps.now() });
    await deps.send(
      signupEmail({
        kind: "welcome",
        to: email,
        from: deps.from(),
        url: welcomeSignInUrl(await deps.signInOrigin(), secret, team, returnTo),
      }),
    );
    return "sent";
  } catch {
    console.error(SIGNUP_WELCOME_FAILURE);
    throw new Error(SIGNUP_WELCOME_ERROR);
  }
}

/** The worker's welcome step: only a native signup's announced seat sends one. */
export async function welcomeAnnouncedSignup(
  rows: {
    readonly userId: string;
    readonly signup?: "native" | undefined;
    readonly team?: boolean | undefined;
    readonly returnTo?: string | undefined;
  },
  run: (name: string, work: () => Promise<WelcomeOutcome>) => Promise<WelcomeOutcome>,
  send: (userId: string) => Promise<WelcomeOutcome> = (id) =>
    sendNativeSignupWelcome(id, undefined, rows.team === true, rows.returnTo),
): Promise<WelcomeOutcome | "not-native"> {
  if (rows.signup !== "native") return "not-native";
  return run("send native signup welcome", () => send(rows.userId));
}

const userRows = z.array(z.object({ id: z.string().min(1), email: z.string() }));

/** The user's address through the facade's reviewed `userById` statement. */
export async function userEmailById(
  client: Pick<AuthSqlPool, "execute">,
  userId: string,
): Promise<string | null> {
  const [rows] = await client.execute(AUTH_QUERY_FINGERPRINTS.userById, [userId]);
  const users = userRows.parse(rows).filter((user) => user.id === userId);
  return users.length === 1 ? (users[0]?.email ?? null) : null;
}

/** The facade's request pool, used only inside a request phase this call owns. */
export function runtimeNativeSignupWelcomeDeps(): NativeSignupWelcomeDeps {
  return {
    authEnabled: signInLinksAvailable,
    userEmail: (userId) =>
      withLoginOnlyRequestPhase(() => userEmailById(getAuthMysqlPool("request"), userId)),
    issueSignInLink: (input) =>
      withLoginOnlyRequestPhase(() => issueSignInLink(getAuthMysqlPool("request"), input)),
    send: async (email) => {
      await sendEmail(email, { apiKey: getEnv("POSTMARK_API_KEY") });
    },
    signInOrigin: runtimeSignInOrigin,
    from: () => getEnv("POSTMARK_FROM_EMAIL") ?? "egghead <no-reply@egghead.local>",
    now: () => new Date(),
  };
}
