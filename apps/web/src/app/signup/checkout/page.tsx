import { Suspense } from "react";
import { redirect } from "next/navigation";
import { Container } from "@egghead/ui/container";
import { isEggheadFreeMode } from "../../../free-mode";
import { PendingDetails } from "../../loading-states";
import { type SignupLinkQuery, signupCheckoutReview } from "./review";
import { ReviewBehindHash } from "./review-behind-hash";

// Server Actions inherit their page duration, including after() work.
export const maxDuration = 300;

export const metadata = {
  title: "Continue to checkout | egghead",
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<SignupLinkQuery> };

function Panel({ children }: { children: React.ReactNode }) {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-4 text-center">{children}</section>
    </Container>
  );
}

/** Under Suspense, since it reads the request (Cache Components; PR 172 beta build). */
async function SignupCheckoutBody({ searchParams }: Props) {
  const query = await searchParams;
  // Only links sent before the code went behind the `#` have it in the address.
  const token = typeof query["t"] === "string" ? query["t"] : null;
  return token || query["expired"] !== undefined ? (
    signupCheckoutReview(query, token)
  ) : (
    <ReviewBehindHash query={query} />
  );
}

/**
 * The page a continue-to-checkout email opens. A GET can review a quote but never consumes the
 * link, so mail scanners and link previews cannot use it up; only the button
 * (a POST) does.
 */
export default function SignupCheckoutPage({ searchParams }: Props) {
  if (isEggheadFreeMode()) redirect("/courses");
  return (
    <Panel>
      <Suspense fallback={<PendingDetails label="Loading checkout details" />}>
        <SignupCheckoutBody searchParams={searchParams} />
      </Suspense>
    </Panel>
  );
}
