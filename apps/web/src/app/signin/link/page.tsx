import { PendingAction } from "../../loading-states";
import Link from "next/link";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { parseSignInLinkSecret } from "../../../signup/link-code";
import { oldAccountsBack, signInLinkNext } from "../../../signup/signin-link";
import { LinkBehindHash } from "./link-behind-hash";
import { SignInButton } from "./sign-in-button";

export const metadata = {
  title: "Sign in | egghead",
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** The button, or the expired note, from the link in the URL: request data,
 * so it renders under Suspense (Cache Components; PR 172 beta build).
 */
async function SignInLinkAction({ searchParams }: Props) {
  const query = await searchParams;
  // Only links sent before the code went behind the `#`.
  const secret = parseSignInLinkSecret(query["t"]);
  const next = signInLinkNext(query["next"]);
  if (secret) return <SignInButton name="t" next={next} value={secret} />;
  const over = (
    <>
      <p className="font-semibold text-muted-foreground">
        This link has expired or was already used.
      </p>
      <Link className="underline" href="/login">
        Sign in another way
      </Link>
    </>
  );
  return <LinkBehindHash next={next} oldAccounts={oldAccountsBack()} over={over} />;
}

/**
 * The page a native-signup sign-in email opens. A GET never reads or burns the
 * link, so mail scanners and previews cannot use it up; only the button does.
 */
export default function SignInLinkPage({ searchParams }: Props) {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-4 text-center">
        <h1 className="text-balance text-3xl font-black tracking-tight">Sign in to egghead</h1>
        <Suspense fallback={<PendingAction label="Checking your sign-in link" />}>
          <SignInLinkAction searchParams={searchParams} />
        </Suspense>
        {/* Without scripts the button never replaces the line above. */}
        <noscript>
          <p>Turn on JavaScript in your browser to sign in with this link.</p>
        </noscript>
      </section>
    </Container>
  );
}
