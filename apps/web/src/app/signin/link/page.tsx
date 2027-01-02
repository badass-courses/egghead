import { PendingAction } from "../../loading-states";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { getCurrentUser } from "../../../coursebuilder/current-user";
import { parseSignInLinkSecret } from "../../../signup/link-code";
import { oldAccountsBack, signInLinkNext } from "../../../signup/signin-link";
import { NotKept } from "../../not-kept";
import { LinkBehindHash } from "./link-behind-hash";
import { LinkHeading, NoLink, ONE_MORE_STEP, SignInButton } from "./sign-in-button";

export const metadata = {
  title: "Finish signing in | egghead",
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Null for everybody whose session isn't good any more, and when it can't be read. Nothing is
 * read from the database without a session cookie, so a mail scanner costs nothing. The address
 * may not stay in any cache: see routing/personal-pages.ts. */
async function signedInAddress() {
  const user = await getCurrentUser();
  return (user?.id && user.email?.trim()) || null;
}

/** The button, or what to do without a link, from the link in the URL: request data,
 * so it renders under Suspense (Cache Components; PR 172 beta build).
 */
async function SignInLinkAction({ searchParams }: Props) {
  const query = await searchParams;
  // Only links sent before the code went behind the `#`.
  const secret = parseSignInLinkSecret(query["t"]);
  const to = { next: signInLinkNext(query["next"]), signedInAs: await signedInAddress() };
  return (
    <>
      {to.signedInAs === null ? null : <NotKept />}
      {secret ? (
        <SignInButton {...to} name="t" value={secret} />
      ) : (
        <LinkBehindHash {...to} oldAccounts={oldAccountsBack()} over={<NoLink />} />
      )}
    </>
  );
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
