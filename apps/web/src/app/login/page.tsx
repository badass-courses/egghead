import { SkeletonBox } from "skullet/react";
import { isMembershipApex } from "../../membership-host";
import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { Button } from "@egghead/ui/button";
import { Container } from "@egghead/ui/container";
import { isEggheadFreeMode } from "../../free-mode";

import { isEmailAuthConfigured, isGithubAuthConfigured } from "../../coursebuilder/auth-config";
import { getCurrentUserFromRequest } from "../../coursebuilder/current-user";
import { signIn, signOut } from "../../server/auth";
import { signInEmailAction } from "../../server/self-service-sign-in";
import { safeCallbackPath } from "../../server/auth-callback-path";
import { NavAccountFollows } from "../nav-account-follows";
import { LoginErrorAlert } from "./login-error";
import { discountCountry } from "../../subscriptions/discount-pricing";
import { plansFromSignIn } from "../../subscriptions/pricing-discounts";
import { membershipLogin } from "../../subscriptions/individual-pricing";

// Server Actions inherit their page duration, including after() work.
export const maxDuration = 300;

export const metadata: Metadata = {
  title: "Sign in | egghead",
  description: "Sign in to your egghead account.",
  robots: { index: false, follow: false },
};

type LoginSearchParams = {
  callbackUrl?: string | string[];
  error?: string | string[];
};

const authPanelClassName =
  "mx-auto grid w-full max-w-[30rem] gap-7 rounded-[1.75rem] border border-border-strong bg-surface-grad p-5 shadow-card-deep sm:p-8";

function GithubIcon() {
  return (
    <svg aria-hidden fill="currentColor" height="20" viewBox="0 0 24 24" width="20">
      <path d="M12 2C6.48 2 2 6.58 2 12.26c0 4.54 2.87 8.39 6.84 9.75.5.1.68-.22.68-.49 0-.24-.01-.87-.01-1.7-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.49-1.11-1.49-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.9 1.57 2.34 1.12 2.91.86.09-.67.35-1.12.64-1.38-2.22-.26-4.56-1.14-4.56-5.07 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.28 2.75 1.05A9.3 9.3 0 0 1 12 6.9c.85 0 1.71.12 2.51.35 1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.94-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9 0 1.37-.01 2.47-.01 2.81 0 .27.18.59.69.49A10.04 10.04 0 0 0 22 12.26C22 6.58 17.52 2 12 2Z" />
    </svg>
  );
}

function AuthHeader({
  description,
  eyebrow,
  title,
}: {
  description: string;
  eyebrow: string;
  title: string;
}) {
  return (
    <header className="grid gap-2.5">
      <p className="eyebrow">{eyebrow}</p>
      <h1 className="text-balance text-3xl font-black tracking-tight" id="auth-title">
        {title}
      </h1>
      <p className="max-w-[42ch] text-pretty text-base text-muted-foreground">{description}</p>
    </header>
  );
}

function LoginLoadingState() {
  return (
    <section aria-busy="true" aria-labelledby="auth-loading-title" className={authPanelClassName}>
      <h1 className="sr-only" id="auth-loading-title">
        Checking your session
      </h1>
      <div aria-hidden className="grid gap-2.5">
        <SkeletonBox width="7rem" height="0.875rem" />
        <SkeletonBox width="72%" height="2.25rem" />
        <SkeletonBox width="96%" height="1rem" />
        <SkeletonBox width="62%" height="1rem" />
      </div>
      <div aria-hidden className="grid gap-4">
        <div className="grid gap-2">
          <SkeletonBox width="7rem" height="1.25rem" />
          <SkeletonBox width="100%" height="3.25rem" radius="0.75rem" />
        </div>
        <SkeletonBox width="100%" height="3rem" radius="0.75rem" />
      </div>
    </section>
  );
}

function firstSearchParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

async function signInWithGithub(callbackUrl: string) {
  "use server";

  await signIn("github", { redirectTo: safeCallbackPath(callbackUrl) });
}

async function signInWithEmail(callbackUrl: string, formData: FormData) {
  "use server";

  return signInEmailAction(callbackUrl, formData);
}

async function signOutOfEgghead() {
  "use server";

  await signOut({ redirectTo: "/" });
}

/**
 * Where to go for someone who is signed in and came for no page in particular.
 * Without access they may still pay for a plan: a team's owner without a seat, or a
 * member whose card failed. This page can't tell, and their profile can, so it
 * never offers them another plan here.
 */
function NextStep({ hasAccess }: { hasAccess: boolean }) {
  const account = "View your account and billing";
  return (
    <div className="grid gap-4 text-center">
      <Link
        className="press inline-flex items-center justify-center rounded-xl border border-yolk-shadow/40 bg-yolk-grad px-7 pt-[15px] pb-[13px] font-extrabold text-yolk-foreground shadow-btn hover:shadow-btn-hover"
        href={hasAccess ? "/courses" : "/profile"}
      >
        {hasAccess ? "Browse courses" : account}
      </Link>
      {hasAccess ? (
        <Link className="underline" href="/profile">
          {account}
        </Link>
      ) : null}
    </div>
  );
}

async function AccountState({
  callbackUrl,
  emailAuthConfigured,
  error,
  githubAuthConfigured,
}: {
  callbackUrl: string;
  emailAuthConfigured: boolean;
  error: string | undefined;
  githubAuthConfigured: boolean;
}) {
  const requestHeaders = await headers();
  const currentUser = await getCurrentUserFromRequest(
    new Request("http://egghead.local/login", { headers: requestHeaders }),
  );
  const membership = membershipLogin(callbackUrl);

  if (currentUser.user) {
    return (
      <section aria-labelledby="auth-title" className={authPanelClassName}>
        <AuthHeader
          description={
            currentUser.user.access.granted
              ? "Your membership access is active and ready to use."
              : "This account is signed in without active membership access."
          }
          eyebrow="Account ready"
          title="You're signed in"
        />

        {callbackUrl !== "/" ? (
          <a className="text-center font-bold underline" href={callbackUrl}>
            {membership ? "Continue to membership" : "Continue"}
          </a>
        ) : (
          <NextStep hasAccess={currentUser.user.access.granted} />
        )}
        <form action={signOutOfEgghead}>
          <NavAccountFollows signsOut />
          <Button className="w-full" type="submit" variant="ghost">
            Sign out
          </Button>
        </form>
      </section>
    );
  }

  const signInWithEmailAndCallback = signInWithEmail.bind(null, callbackUrl);
  const signInWithGithubAndCallback = signInWithGithub.bind(null, callbackUrl);
  const description =
    emailAuthConfigured && githubAuthConfigured
      ? "Use a secure email link, or continue with GitHub."
      : emailAuthConfigured
        ? "No password needed. We'll email you a secure sign-in link."
        : githubAuthConfigured
          ? "Use your GitHub account to continue."
          : "Sign-in is temporarily unavailable.";

  return (
    <section aria-labelledby="auth-title" className={authPanelClassName}>
      <AuthHeader description={description} eyebrow="Welcome back" title="Sign in to egghead" />

      <LoginErrorAlert error={error} />

      {membership?.signup && !isMembershipApex() ? (
        <p className="text-sm text-muted-foreground">
          Only existing accounts can receive a sign-in link here.{" "}
          <a className="underline" href={membership.signup}>
            Create an account or restart a membership on egghead.io
          </a>
          .
        </p>
      ) : null}

      {emailAuthConfigured ? (
        <form action={signInWithEmailAndCallback} className="grid gap-4">
          <label className="grid gap-2 text-sm font-extrabold" htmlFor="email">
            Email address
            <input
              aria-label="Email address"
              autoComplete="email"
              className="min-h-13 w-full min-w-0 rounded-xl border border-border-strong bg-well px-4 py-3 text-base font-semibold text-foreground shadow-well outline-none placeholder:font-semibold placeholder:text-muted-foreground/65 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
              id="email"
              inputMode="email"
              name="email"
              placeholder="you@example.com"
              required
              spellCheck={false}
              type="email"
            />
          </label>
          <Button className="w-full" type="submit" variant="yolk">
            Send my sign-in link
          </Button>
          {isMembershipApex() ? (
            <p className="text-sm text-muted-foreground">
              We only send a link to an address that has an account. New to egghead?{" "}
              <Link
                className="underline"
                href={await plansFromSignIn(callbackUrl, discountCountry(requestHeaders))}
              >
                See membership plans
              </Link>
              .
            </p>
          ) : null}
        </form>
      ) : null}

      {emailAuthConfigured && githubAuthConfigured ? (
        <div
          aria-hidden
          className="flex items-center gap-3 text-xs font-extrabold text-muted-foreground"
        >
          <span className="h-px flex-1 bg-border-strong" />
          <span>OR</span>
          <span className="h-px flex-1 bg-border-strong" />
        </div>
      ) : null}

      {githubAuthConfigured ? (
        <form action={signInWithGithubAndCallback}>
          <Button className="w-full" type="submit" variant="ghost">
            <GithubIcon />
            Continue with GitHub
          </Button>
        </form>
      ) : null}

      {!emailAuthConfigured && !githubAuthConfigured ? (
        <p className="egghead-empty-state">Please try again later.</p>
      ) : null}
    </section>
  );
}

async function ResolvedAccountState({
  searchParams,
}: {
  searchParams: Promise<LoginSearchParams>;
}) {
  const resolvedSearchParams = await searchParams;
  const callbackUrl = safeCallbackPath(resolvedSearchParams.callbackUrl);
  const emailAuthConfigured = isEmailAuthConfigured();
  const githubAuthConfigured = isGithubAuthConfigured();
  const error = firstSearchParam(resolvedSearchParams.error);

  return (
    <AccountState
      callbackUrl={callbackUrl}
      emailAuthConfigured={emailAuthConfigured}
      error={error}
      githubAuthConfigured={githubAuthConfigured}
    />
  );
}

export default function LoginPage({ searchParams }: { searchParams: Promise<LoginSearchParams> }) {
  if (isEggheadFreeMode()) redirect("/");
  return (
    <Container
      as="main"
      className="content-center gap-y-0 py-[clamp(2.5rem,8vh,6rem)]"
      size="narrow"
    >
      <Suspense fallback={<LoginLoadingState />}>
        <ResolvedAccountState searchParams={searchParams} />
      </Suspense>
    </Container>
  );
}
