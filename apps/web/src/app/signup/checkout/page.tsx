import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { getCurrentUser } from "../../../coursebuilder/current-user";
import { isEggheadFreeMode } from "../../../free-mode";
import { getActiveMembershipProducts, membershipPrices } from "../../../subscriptions/catalog";
import { subscriptionCheckoutReady } from "../../../subscriptions/configuration";
import { individualPlan, individualPricing } from "../../../subscriptions/individual-pricing";
import { proOffer, proSeatCents } from "../../../subscriptions/public-offer";
import { isNativeSignupEnabled } from "../../../signup/signup-route";
import { continueNativeSignupCheckout } from "./actions";

export const metadata = { title: "Continue to checkout | egghead" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const PLAN_LABEL = { monthly: "Monthly", quarterly: "Quarterly", annual: "Yearly" } as const;

function Panel({ children }: { children: React.ReactNode }) {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-4 text-center">{children}</section>
    </Container>
  );
}

/** Everything that reads the request (the link, the session, the catalogue),
 * under Suspense (Cache Components; PR 172 beta build).
 */
async function SignupCheckoutBody({ searchParams }: Props) {
  const query = await searchParams;
  const plan = individualPlan(query["plan"]);
  if (!subscriptionCheckoutReady() || !isNativeSignupEnabled(process.env))
    redirect(individualPricing(plan));
  if ((await getCurrentUser())?.id) redirect(individualPricing(plan));
  const token = typeof query["t"] === "string" ? query["t"] : null;
  if (!token || query["expired"] !== undefined)
    return (
      <>
        <h1 className="text-balance text-3xl font-black tracking-tight">This link has expired</h1>
        <p className="font-semibold text-muted-foreground">
          Links work once and only for a short time. Start again from pricing and we&rsquo;ll send
          you a fresh one.
        </p>
        <Link className="underline" href={individualPricing(plan)}>
          Back to pricing
        </Link>
      </>
    );
  const offers = (await getActiveMembershipProducts()).flatMap((product) =>
    membershipPrices(product).flatMap((price) => {
      const volume = proOffer(price);
      return volume ? [{ priceId: price.id, volume }] : [];
    }),
  );
  const chosen = offers.find((offer) => offer.volume === plan) ?? offers.at(0);
  if (!chosen) redirect(individualPricing(plan));
  const quotedCents = proSeatCents(chosen.volume, 1);
  const total = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    quotedCents / 100,
  );
  return (
    <>
      <h1 className="text-balance text-3xl font-black tracking-tight">egghead membership</h1>
      <p className="font-semibold text-muted-foreground">
        {PLAN_LABEL[chosen.volume]}, {total}. You&rsquo;ll pay on Stripe&rsquo;s secure checkout.
      </p>
      <form action={continueNativeSignupCheckout}>
        <input name="t" type="hidden" value={token} />
        <input name="plan" type="hidden" value={chosen.volume} />
        <input name="priceId" type="hidden" value={chosen.priceId} />
        <input name="quotedCents" type="hidden" value={quotedCents} />
        <button
          className="w-full rounded-md bg-foreground px-4 py-3 font-bold text-background"
          type="submit"
        >
          Continue to payment
        </button>
      </form>
    </>
  );
}

/**
 * The page a continue-to-checkout email opens. A GET never reads or burns the
 * link, so mail scanners and link previews cannot use it up; only the button
 * (a POST) does.
 */
export default function SignupCheckoutPage({ searchParams }: Props) {
  if (isEggheadFreeMode()) redirect("/courses");
  return (
    <Panel>
      <Suspense fallback={<p className="font-semibold text-muted-foreground">Loading…</p>}>
        <SignupCheckoutBody searchParams={searchParams} />
      </Suspense>
    </Panel>
  );
}
