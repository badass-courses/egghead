import { PendingAction } from "../../loading-states";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { parseSignInLinkSecret } from "../../../signup/link-code";
import { oldAccountsBack, signInLinkNext } from "../../../signup/signin-link";
import { LinkBehindHash } from "./link-behind-hash";
import { LinkHeading, NoLink, ONE_MORE_STEP, SignInButton } from "./sign-in-button";

export const metadata = {
  title: "Finish signing in | egghead",
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** The button, or what to do without a link, from the link in the URL: request data,
 * so it renders under Suspense (Cache Components; PR 172 beta build).
 */
async function SignInLinkAction({ searchParams }: Props) {
  const query = await searchParams;
  // Only links sent before the code went behind the `#`.
  const secret = parseSignInLinkSecret(query["t"]);
  const next = signInLinkNext(query["next"]);
  if (secret) return <SignInButton name="t" next={next} value={secret} />;
  return <LinkBehindHash next={next} oldAccounts={oldAccountsBack()} over={<NoLink />} />;
}

/**
 * The page a native-signup sign-in email opens. A GET never reads or burns the
 * link, so mail scanners and previews cannot use it up; only the button does.
 */
export default function SignInLinkPage({ searchParams }: Props) {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-4 text-center">
        <Suspense
          fallback={
            <>
              <LinkHeading>{ONE_MORE_STEP}</LinkHeading>
              <PendingAction label="Checking your sign-in link" />
            </>
          }
        >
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
