import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { checkoutSupportReference } from "../../../subscriptions/alerts";

export const metadata = {
  title: "Thanks for subscribing | egghead",
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const SESSION = /^cs_(test_|live_)?[A-Za-z0-9]+$/;

/** The Support line, from the session in the URL: request data, so it renders
 * under Suspense (Cache Components; PR 172 beta build).
 */
async function SupportLine({ searchParams }: Props) {
  const query = await searchParams;
  const sessionId = typeof query["session_id"] === "string" ? query["session_id"] : "";
  const reference = SESSION.test(sessionId) ? checkoutSupportReference(sessionId) : null;
  const support = reference
    ? `mailto:support@egghead.io?subject=Membership%20access%20${reference}`
    : "mailto:support@egghead.io";
  return (
    <>
      <p className="text-sm font-semibold text-muted-foreground">
        You don’t need to pay again.
        {reference ? (
          <>
            {" "}
            If you need help, give Support reference <code>{reference}</code>.
          </>
        ) : null}
      </p>
      <a className="font-extrabold underline underline-offset-4" href={support}>
        Email support
      </a>
    </>
  );
}

/** Where a paid guest lands (Sol r2 pay p8). The signed webhook creates the
 * account, never this page, and a payment can still be parked for Support, so
 * this keeps the pilot's payment-without-access wording: no sign-in promise,
 * no need to pay again, and a Support reference. The page reads nothing and
 * signs nobody in; the reference is a hash of the session id.
 */
export default function SignupThanksPage({ searchParams }: Props) {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-3 text-center">
        <h1 className="text-balance text-3xl font-black tracking-tight">Thanks for subscribing.</h1>
        <p className="font-semibold text-muted-foreground">We’re activating your membership.</p>
        <Suspense
          fallback={
            <p className="text-sm font-semibold text-muted-foreground">
              You don’t need to pay again.
            </p>
          }
        >
          <SupportLine searchParams={searchParams} />
        </Suspense>
      </section>
    </Container>
  );
}
