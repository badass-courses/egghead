import {
  currentKeptDiscount,
  loadPricingDiscounts,
} from "../../../subscriptions/pricing-discounts";
import { contentReturnPath } from "@egghead/core/content-return";
import { PendingDetails } from "../../loading-states";
import { getMembershipDatabase } from "../../../subscriptions/database";
import { discountCountry, displayDiscount } from "../../../subscriptions/discount-pricing";
import { resolveDiscount } from "@egghead/discounts/catalog";
import {
  hasSignupQuote,
  quotedLinkLostOffer,
  reviewSignupQuote,
} from "../../../signup/native-signup-intent-store";
import { currentSignupDiscount, signupDiscountEnabled } from "../../../signup/signup-discount";
import { headers } from "next/headers";
import { parseTeamSelection } from "@egghead/core/team-offer";
import { ContinueToPaymentButton, SubmitButton } from "../../pricing/submit-button";
import { TeamFields, TeamTotal } from "../../pricing/team-review";
import { nativeSignupStartAvailable } from "../../../signup/native-signup-runtime";
import {
  currentTeamQuote,
  reviewTerms,
  teamCountry,
  teamEntryReady,
} from "../../../subscriptions/team-review";
import { TEAM_PRICING, teamPricing } from "../../../subscriptions/team-pricing";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { getCurrentUser } from "../../../coursebuilder/current-user";
import { isEggheadFreeMode } from "../../../free-mode";
import { getActiveMembershipProducts, membershipPrices } from "../../../subscriptions/catalog";
import { subscriptionCheckoutReady } from "../../../subscriptions/configuration";
import { discountQuery } from "@egghead/core/membership-offer";
import { individualPlan, individualPricing } from "../../../subscriptions/individual-pricing";
import { proOffer, proSeatCents } from "../../../subscriptions/public-offer";
import { isNativeSignupEnabled } from "../../../signup/signup-route";
import { continueNativeSignupCheckout } from "./actions";

// Server Actions inherit their page duration, including after() work.
export const maxDuration = 300;

export const metadata = {
  title: "Continue to checkout | egghead",
  robots: { index: false, follow: false },
};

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
  if (
    query["checkout"] !== undefined ||
    query["quantity"] !== undefined ||
    query["seats"] !== undefined
  ) {
    const choice = parseTeamSelection({ interval: query["plan"], quantity: query["quantity"] });
    if (
      query["checkout"] !== "team" ||
      !choice ||
      query["seats"] !== undefined ||
      query["interval"] !== undefined
    )
      redirect(TEAM_PRICING + "&error=invalid-seats");
    const pricing = teamPricing(choice);
    if (
      !teamEntryReady() ||
      !nativeSignupStartAvailable(process.env) ||
      (await getCurrentUser())?.id
    )
      redirect(pricing);
    const token = query["t"];
    if (typeof token !== "string" || !token || query["expired"] !== undefined)
      redirect(pricing + "&error=expired");
    const quote = currentTeamQuote(choice, teamCountry(await headers()));
    const products = await getActiveMembershipProducts();
    if (
      !quote ||
      !products.some((product) =>
        membershipPrices(product).some((price) => proOffer(price) === choice.interval),
      )
    )
      redirect(pricing + "&error=changed");
    const review = reviewTerms(quote);
    return (
      <>
        <h1 className="text-3xl font-black">Review your team plan</h1>
        <TeamTotal review={review} />
        <form action={continueNativeSignupCheckout}>
          <input name="t" type="hidden" value={token} />
          <TeamFields review={review} />
          <SubmitButton>Continue to payment</SubmitButton>
        </form>
        <Link className="underline" href={pricing}>
          Change seats or billing interval
        </Link>
      </>
    );
  }
  const plan = individualPlan(query["plan"]);
  const returnTo = contentReturnPath(query["returnTo"]);
  if (!subscriptionCheckoutReady()) redirect(individualPricing(plan, "start", returnTo));
  const country = discountCountry(await headers());
  const pricing =
    individualPricing(plan, "start", returnTo) +
    discountQuery(await currentKeptDiscount(query, plan, country));
  if (!isNativeSignupEnabled(process.env)) redirect(pricing);
  if ((await getCurrentUser())?.id) redirect(pricing);
  const token = typeof query["t"] === "string" ? query["t"] : null;
  if (!token || query["expired"] !== undefined)
    return (
      <>
        <h1 className="text-balance text-3xl font-black tracking-tight">This link has expired</h1>
        <p className="font-semibold text-muted-foreground">
          Links work once and only for a short time. Start again from pricing and we&rsquo;ll send
          you a fresh one.
        </p>
        <Link className="underline" href={pricing}>
          Back to pricing
        </Link>
      </>
    );
  const changed = pricing + "&error=offer-changed";
  const discounted = hasSignupQuote(token);
  const quote =
    discounted && signupDiscountEnabled()
      ? await reviewSignupQuote(getMembershipDatabase(), token, new Date())
      : null;
  // A discounted link sent while this guest's team checkout held the row never
  // stored its offer. Show the current one for its selection, as pricing does;
  // the click checks it again before anything closes and emails a new link.
  // Read only: mail scanners open these links.
  const catalog =
    discounted && !quote && signupDiscountEnabled() && plan
      ? (await quotedLinkLostOffer(getMembershipDatabase(), token, new Date()))
        ? await loadPricingDiscounts()
        : null
      : null;
  const lost = catalog && plan ? displayDiscount(query, plan, country, catalog) : null;
  const current = lost && lost !== "unavailable" ? lost : null;
  const terms = quote
    ? await currentSignupDiscount(quote, plan, country)
    : current && plan
      ? resolveDiscount(current.selection, plan, country, catalog)
      : null;
  if (discounted && !terms) redirect(changed);
  const offers = (await getActiveMembershipProducts()).flatMap((product) =>
    membershipPrices(product).flatMap((price) => {
      const volume = proOffer(price);
      return volume ? [{ priceId: price.id, volume }] : [];
    }),
  );
  const chosen = offers.find((offer) => offer.volume === plan) ?? offers.at(0);
  if (terms && chosen?.volume !== terms.interval) redirect(changed);
  if (!chosen) redirect(pricing);
  const quotedCents = terms?.total ?? proSeatCents(chosen.volume, 1);
  const total = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    quotedCents / 100,
  );
  const cadence = { monthly: "month", quarterly: "3 months", annual: "year" }[chosen.volume];
  const regular = terms
    ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
        terms.subtotal / 100,
      )
    : "";
  return (
    <>
      <h1 className="text-balance text-3xl font-black tracking-tight">egghead membership</h1>
      <p className="font-semibold text-muted-foreground">
        {PLAN_LABEL[chosen.volume]}, {total}
        {terms ? " today" : ""}. You&rsquo;ll pay on Stripe&rsquo;s secure checkout.
      </p>
      {terms ? (
        <p>
          {terms.duration.kind === "once"
            ? `Then ${regular} every ${cadence}.`
            : terms.duration.kind === "forever"
              ? `Renews at ${total} every ${cadence}.`
              : `${total} every ${cadence} for the first ${terms.duration.months} months, then ${regular} every ${cadence}.`}
        </p>
      ) : null}
      <form action={continueNativeSignupCheckout}>
        <input name="t" type="hidden" value={token} />
        <input name="plan" type="hidden" value={chosen.volume} />
        <input name="priceId" type="hidden" value={chosen.priceId} />
        <input name="quotedCents" type="hidden" value={quotedCents} />
        {returnTo ? <input name="returnTo" type="hidden" value={returnTo} /> : null}
        {terms ? <input name="keptDiscount" type="hidden" value={terms.selection} /> : null}
        {current ? (
          <>
            <input name="discountSelection" type="hidden" value={current.selection} />
            <input name="discountKey" type="hidden" value={current.key} />
          </>
        ) : null}
        <ContinueToPaymentButton />
      </form>
    </>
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
