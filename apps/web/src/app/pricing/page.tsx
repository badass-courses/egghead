import { headers } from "next/headers";
import { discountCountry, displayDiscount } from "../../subscriptions/discount-pricing";
import Link from "next/link";
import { isMembershipApex } from "../../membership-host";
import { isEggheadFreeMode } from "../../free-mode";
import { isAuthEnabled } from "../../coursebuilder/auth-capability";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { getCurrentSubscriptionForUser, hasLibraryAccess } from "../../subscriptions/status";
import { individualPlan, individualPricing } from "../../subscriptions/individual-pricing";
import { getOwnedTeamSubscription } from "../../subscriptions/team";
import { membershipIntervalLabel } from "../../subscriptions/billing";
import { getCurrentUser } from "../../coursebuilder/current-user";
import { productionWriterRequested } from "../../subscriptions/production";
import { proOffer } from "../../subscriptions/public-offer";
import { OVER_CAPACITY_HEADING, overCapacityCopy } from "../../subscriptions/over-capacity-copy";
import { pricingPanel } from "../../subscriptions/pricing-state";
import { membershipWritesAllowed } from "../../subscriptions/write-policy";
import { subscriptionCheckoutAtRequest } from "../../subscriptions/request-checkout";
import { getActiveMembershipProducts, membershipPrices } from "../../subscriptions/catalog";
import { SubscriptionOptions, type SubscriptionOption } from "./subscription-options";
import { nativeSignupStartAvailable } from "../../signup/native-signup-runtime";
import { nativeSignupOffered } from "../../signup/native-signup-start";

export const metadata = { title: "Membership pricing | egghead" };
const subscriptionPanelClassName = "mx-auto grid w-full max-w-[44rem] gap-7";

type PricingProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function ClosedMembershipPricing({ paused = false }: { paused?: boolean }) {
  const authEnabled = isAuthEnabled();
  return (
    <section className={subscriptionPanelClassName}>
      <p className="text-center font-semibold">
        {paused ? "New membership sales are paused." : "New memberships are closed."}
        {authEnabled ? " Existing members can sign in." : ""}
      </p>
      {authEnabled ? (
        <Link className="text-center underline" href="/login">
          Sign in
        </Link>
      ) : null}
    </section>
  );
}

async function ResolvedPricingState({ searchParams }: PricingProps) {
  const checkoutAvailable = await subscriptionCheckoutAtRequest();
  // No product/price, account or Stripe reads are needed to announce closed sales.
  const individual = productionWriterRequested();
  const apex = isMembershipApex();
  if (!membershipWritesAllowed() || (individual && !checkoutAvailable))
    return <ClosedMembershipPricing paused={apex} />;
  const query = await searchParams;
  const selector = query["checkout"];
  // A classic link can come from a signup that couldn't safely proceed.
  // Offer sign-in and support without starting the same email loop again.
  const classic = apex && selector === "classic";
  if (individual && selector !== "individual" && !(apex && selector === undefined) && !classic)
    return <ClosedMembershipPricing />;
  const [products, user] = await Promise.all([getActiveMembershipProducts(), getCurrentUser()]);
  if (typeof query["session_id"] === "string")
    redirect(`/thanks/subscription?session_id=${encodeURIComponent(query["session_id"])}`);
  const [currentSubscription, teamSubscription, libraryAccess] = user?.id
    ? await Promise.all([
        getCurrentSubscriptionForUser(user.id),
        getOwnedTeamSubscription(user.id),
        hasLibraryAccess(user.id),
      ])
    : [null, null, false];
  const country =
    user?.id &&
    checkoutAvailable &&
    query["checkout"] === "individual" &&
    process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] === "1"
      ? discountCountry(await headers())
      : null;
  const options: SubscriptionOption[] = products.flatMap((product) =>
    membershipPrices(product)
      .toSorted((a, b) => (a.fields.offer?.position ?? 0) - (b.fields.offer?.position ?? 0))
      .flatMap((price) => {
        const recurring =
          price.fields.stripe?.recurring ??
          (product.fields.billingInterval
            ? { interval: product.fields.billingInterval, intervalCount: 1 }
            : null);
        if (!recurring || !product) return [];
        const currency = price.fields.stripe?.currency ?? "usd";
        const volume = proOffer(price);
        const label = volume
          ? volume === "quarterly"
            ? "Quarterly"
            : membershipIntervalLabel(recurring.interval, recurring.intervalCount)
          : (price.fields.offer?.label ??
            membershipIntervalLabel(recurring.interval, recurring.intervalCount));
        return [
          {
            productId: product.id,
            volume,
            ...(volume && country !== null
              ? { discount: displayDiscount(query, volume, country) }
              : {}),
            priceId: price.id,
            name: product.name,
            description: product.fields.description ?? null,
            currency,
            price: new Intl.NumberFormat("en-US", { style: "currency", currency }).format(
              price.unitAmount,
            ),
            unitAmount: price.unitAmount,
            billingInterval: recurring.interval,
            intervalCount: recurring.intervalCount,
            label,
          },
        ];
      }),
  );
  const requested = individual ? individualPlan(query["plan"]) : null;
  const nativeSignup = nativeSignupOffered({
    individual,
    signedIn: Boolean(user),
    enabled: !classic && nativeSignupStartAvailable(process.env),
  });
  // A Stripe subscription can be visible before delivery grants the seat.
  // An ambiguous history is never proof that it is safe to pay elsewhere.
  // A native signup form error happened before any checkout or email.
  const signupFormError =
    nativeSignup && (query["error"] === "invalid-email" || query["error"] === "unconfirmed");
  const interrupted =
    query["cancelled"] !== undefined ||
    (query["error"] !== undefined && !signupFormError) ||
    query["resume"] !== undefined;
  const checkBilling =
    individual && (query["error"] === "billing-elsewhere" || (!user && interrupted));
  const selection = requested ? options.find((option) => option.volume === requested) : null;
  const unavailablePlan = individual && query["plan"] !== undefined && !selection;
  const panel = pricingPanel({
    hasCurrentSubscription: Boolean(currentSubscription) || libraryAccess,
    optionCount: options.length,
    ownedTeamOverCapacity:
      teamSubscription !== null &&
      teamSubscription.id === currentSubscription?.id &&
      teamSubscription.capacityReviewRequired,
  });
  const notice =
    // Sol r2 a1: with native signup off, these values get main's generic notice.
    signupFormError && query["error"] === "invalid-email"
      ? "Enter a valid email address."
      : signupFormError && query["error"] === "unconfirmed"
        ? "Confirm your email address to continue."
        : query["error"] === "missing-email"
          ? "Your account needs a valid email address before checkout."
          : query["error"] === "billing-elsewhere"
            ? "You may already have an egghead subscription. Check your membership or contact support before paying again."
            : query["error"] === "checkout-pending"
              ? "Another checkout is still open or being processed. Try again shortly."
              : query["cancelled"]
                ? "Checkout cancelled. Choose a billing option to try again."
                : query["error"]
                  ? "We couldn’t start checkout. Please refresh the page and try again."
                  : null;

  return (
    <section className={subscriptionPanelClassName}>
      <header className="grid gap-3 text-center">
        <h1 className="text-balance text-4xl font-black tracking-tight">Membership</h1>
      </header>
      {notice ? (
        <output className="text-center text-sm font-semibold text-muted-foreground">
          {notice}
        </output>
      ) : null}
      {panel === "current" ? (
        <div className="grid gap-3 rounded-2xl bg-sage-wash p-5 text-center shadow-well">
          <p className="font-extrabold text-sage-foreground">Your account already has access.</p>
          <Link
            className="press inline-flex items-center justify-center rounded-xl border border-border-strong bg-surface-grad px-7 pt-[15px] pb-[13px] font-extrabold shadow-btn-ghost"
            href={teamSubscription ? "/team" : "/courses"}
          >
            {teamSubscription ? "Manage team seats" : "Browse courses"}
          </Link>
          {individual ? (
            <Link className="underline" href="/profile">
              View your account and billing
            </Link>
          ) : null}
        </div>
      ) : panel === "over-capacity" ? (
        <div className="grid gap-3 rounded-2xl bg-well p-5 text-center shadow-well">
          <p className="font-extrabold">{OVER_CAPACITY_HEADING}</p>
          <p className="font-semibold text-muted-foreground">
            {overCapacityCopy(teamSubscription?.capacityAccessKept === true).pricingBody}
          </p>
          <Link
            className="press inline-flex items-center justify-center rounded-xl border border-border-strong bg-surface-grad px-7 pt-[15px] pb-[13px] font-extrabold shadow-btn-ghost"
            href="/team"
          >
            Choose who keeps a seat
          </Link>
        </div>
      ) : panel === "closed" ? (
        <ClosedMembershipPricing />
      ) : checkBilling ? (
        <div className="grid gap-3 text-center">
          <Link className="underline" href="/profile">
            Check your membership
          </Link>
          <Link className="underline" href="/checkout/support">
            Get help with a payment
          </Link>
        </div>
      ) : unavailablePlan ? (
        <p className="text-center">
          That billing option is unavailable.{" "}
          <Link className="underline" href={individualPricing()}>
            See available plans
          </Link>
        </p>
      ) : panel === "options" ? (
        <div aria-label="Subscription options" className="mx-auto w-full max-w-[32rem]">
          <SubscriptionOptions
            key={selection?.priceId ?? "default"}
            individual={individual || country !== null}
            // Native signup replaces the new-account handoff to egghead.io.
            allowClassic={!apex && !user && !interrupted && !nativeSignup}
            nativeSignup={nativeSignup}
            checkoutAvailable={checkoutAvailable}
            configured
            options={options}
            defaultPriceId={selection?.priceId ?? products.at(0)?.price?.id}
            signedIn={Boolean(user)}
          />
        </div>
      ) : (
        <div className="grid gap-3 rounded-2xl bg-well p-6 text-center shadow-well">
          <h2 className="text-xl font-black">Membership options are unavailable.</h2>
          <p className="font-semibold text-muted-foreground">
            No active recurring membership prices are configured. Please try again later.
          </p>
        </div>
      )}
    </section>
  );
}

export default function PricingPage(props: PricingProps) {
  if (isEggheadFreeMode()) redirect("/courses");
  return (
    <Container
      as="main"
      className="content-center gap-y-0 py-[clamp(2.5rem,8vh,6rem)]"
      size="narrow"
    >
      <Suspense
        fallback={
          <section aria-busy="true" className={subscriptionPanelClassName}>
            <p className="text-center font-bold text-muted-foreground">Checking your membership…</p>
          </section>
        }
      >
        <ResolvedPricingState {...props} />
      </Suspense>
    </Container>
  );
}
