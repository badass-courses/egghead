import { SkeletonBox } from "skullet/react";
import { contentReturnPath, returnQuery } from "@egghead/core/content-return";
import { checkoutConfirmation } from "../../subscriptions/confirmation-path";
import { loadPricingDiscounts } from "../../subscriptions/pricing-discounts";
import { discountCountry, keptDiscount, pricesFor } from "../../subscriptions/discount-pricing";
import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { SHARE_PICTURE } from "../../content/share-picture";
import { MembershipPicker } from "./membership-picker";
import { TEAM_PRICING, TEAM_INQUIRY } from "../../subscriptions/team-pricing";
import { teamCountry, teamEntryReady, teamRates } from "../../subscriptions/team-review";
import { isMembershipApex } from "../../membership-host";
import { isEggheadFreeMode } from "../../free-mode";
import { isAuthEnabled } from "../../coursebuilder/auth-capability";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { getCurrentSubscriptionForUser, hasLibraryAccess } from "../../subscriptions/status";
import { discountQuery } from "@egghead/core/membership-offer";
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
import { TeamOptions, SubscriptionOptions, type SubscriptionOption } from "./subscription-options";
import { nativeSignupStartAvailable } from "../../signup/native-signup-runtime";
import { nativeSignupOffered } from "../../signup/native-signup-start";

const title = "Membership pricing";
const description = "Plans and prices for an egghead membership, for yourself or your team.";

export const metadata: Metadata = {
  title: `${title} | egghead`,
  description,
  alternates: { canonical: "https://egghead.io/pricing" },
  openGraph: {
    title,
    description,
    url: "https://egghead.io/pricing",
    type: "website",
    images: [SHARE_PICTURE],
  },
};

const subscriptionPanelClassName = "mx-auto grid w-full max-w-[44rem] gap-7";

type PricingProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function ClosedMembershipPricing({
  returnTo,
  team = false,
  paused = false,
}: {
  returnTo?: string | null;
  team?: boolean;
  paused?: boolean;
}) {
  const authEnabled = isAuthEnabled();
  return (
    <section className={subscriptionPanelClassName}>
      <p className="text-center font-semibold">
        {paused ? "New membership sales are paused." : "New memberships are closed."}
        {authEnabled ? " Existing members can sign in." : ""}
      </p>
      {team ? (
        <p className="text-center">
          Team checkout is paused.{" "}
          <a className="underline" href={TEAM_INQUIRY}>
            Contact us about team plans
          </a>
        </p>
      ) : null}
      {authEnabled ? (
        <Link
          className="text-center underline"
          href={returnTo ? "/login?callbackUrl=" + encodeURIComponent(returnTo) : "/login"}
        >
          Sign in
        </Link>
      ) : null}
    </section>
  );
}

/** A repeated `error` counts too: they may have paid elsewhere, whatever else went wrong. */
const saysBillingElsewhere = (error: string | string[] | undefined) =>
  [error].flat().includes("billing-elsewhere");

function pricingNotice(
  query: Awaited<PricingProps["searchParams"]>,
  team: boolean,
  signupFormError: boolean,
  guestOfferChanged: boolean,
  /** What really stands below the notice: the plans, the email form of a signed-out
   * buyer, the link back to pricing, or a payment problem. */
  below: {
    readonly plans: boolean;
    readonly email: boolean;
    readonly startAgain: boolean;
    readonly paymentProblem: boolean;
    /** The card itself says that discounts couldn't be checked. */
    readonly discountsUnread: boolean;
  },
) {
  // With a payment problem there is no checkout to try again. Paying twice is still a risk.
  const error =
    below.paymentProblem && !saysBillingElsewhere(query["error"]) ? undefined : query["error"];
  if (team) {
    if (error === "changed")
      return below.plans
        ? "Your quote has changed. Review the new total before continuing."
        : "Your quote has changed.";
    if (error === "invalid-seats") return null;
    if (error === "expired")
      return below.email
        ? "This link has expired. Confirm your email again for a new link."
        : "This link has expired.";
    if (query["expired"])
      return below.plans
        ? "Your previous checkout has closed. Review your team plan to continue."
        : "Your previous checkout has closed.";
    if (query["cancelled"])
      return below.plans
        ? "Checkout cancelled. Review your team and billing interval before continuing."
        : "Checkout cancelled.";
  }
  if (guestOfferChanged && below.discountsUnread) return null;
  if (guestOfferChanged)
    return below.plans
      ? "Your offer has changed or expired. Review the current price and confirm your email again to continue."
      : "Your offer has changed or expired.";
  if (signupFormError)
    return error === "invalid-email"
      ? "Enter a valid email address."
      : "Confirm your email address to continue.";
  if (error === "missing-email") return "Your account needs a valid email address before checkout.";
  if (saysBillingElsewhere(error))
    return "You may already have an egghead subscription. Check your membership or contact support before paying again.";
  if (error === "checkout-pending")
    return `Another checkout is still open or being processed. Try again in a few minutes${
      below.startAgain ? ", or start again from pricing" : ""
    }.`;
  if (error === "checkout-retry")
    return "We couldn’t start checkout just now. Please try again in a few minutes.";
  if (query["cancelled"])
    return below.plans
      ? "Checkout cancelled. Choose a billing option to try again."
      : "Checkout cancelled.";
  // The error is in the address, so refreshing the page would only show it again.
  if (error)
    return `We couldn’t start checkout. Please try again ${
      below.startAgain ? "from pricing" : "in a few minutes"
    }.`;
  return null;
}

async function ResolvedPricingState({ searchParams }: PricingProps) {
  const checkoutAvailable = await subscriptionCheckoutAtRequest();
  // No product/price, account or Stripe reads are needed to announce closed sales.
  const query = await searchParams;
  const returnTo = contentReturnPath(query["returnTo"]);
  const team = query["checkout"] === "team";
  const individual = productionWriterRequested();
  const apex = isMembershipApex();
  const selector = query["checkout"];
  const teamsOpen = checkoutAvailable && teamEntryReady();
  if (!membershipWritesAllowed() || (individual && !checkoutAvailable))
    return <ClosedMembershipPricing returnTo={returnTo} paused={apex} team={team} />;
  if (team && !teamsOpen) return <ClosedMembershipPricing team />;
  // An old classic link means plain pricing. It can't loop: on the apex, no
  // signup email points here (native-signup-start.ts).
  const plain = selector === undefined || selector === "classic";
  const forOne = selector === "individual" || (teamsOpen && plain);
  if (!team && individual && !forOne && !(apex && plain)) return <ClosedMembershipPricing />;
  if (typeof query["session_id"] === "string")
    redirect(checkoutConfirmation(query["session_id"], returnTo));
  const [products, user] = await Promise.all([getActiveMembershipProducts(), getCurrentUser()]);
  const [currentSubscription, teamSubscription, libraryAccess] = user?.id
    ? await Promise.all([
        getCurrentSubscriptionForUser(user.id),
        getOwnedTeamSubscription(user.id),
        hasLibraryAccess(user.id),
      ])
    : [null, null, false];
  const nativeSignup = nativeSignupOffered({
    individual: individual || team,
    signedIn: Boolean(user),
    enabled: nativeSignupStartAvailable(process.env),
  });
  const discountsAvailable =
    checkoutAvailable && process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] === "1";
  const guestDiscountsAvailable = discountsAvailable && !team && nativeSignup;
  const country =
    (discountsAvailable && user?.id && forOne) || guestDiscountsAvailable
      ? discountCountry(await headers())
      : null;
  // A failed read withholds the offer. It never falls back to full price.
  const discounts = country === null ? null : await loadPricingDiscounts();
  const teamRegion = team ? teamCountry(await headers()) : "";
  const hint = query["plan"] ?? query["interval"];
  const requested = team ? individualPlan(hint) : individual ? individualPlan(query["plan"]) : null;
  // They had this price and lost their session. It ended before they were back, or it
  // doesn't hold where they are now: the usual price has a button, this address none.
  // After a failed read nobody knows, so the address keeps it for the next try.
  if (
    query["resume"] !== undefined &&
    (query["coupon"] ?? query["ppp"]) !== undefined &&
    requested &&
    country !== null &&
    discounts !== null &&
    pricesFor(query, requested, country, discounts).discount === "unavailable"
  )
    redirect(individualPricing(requested, "resume", returnTo));
  const kept = country === null ? undefined : keptDiscount(query, requested, country, discounts);
  // Back from Stripe with a discount that ended meanwhile: the usual price, and a button.
  const ended = query["cancelled"] !== undefined && requested !== null && !kept;
  const chosen = ended ? { ...query, coupon: undefined, ppp: undefined } : query;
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
            ...(volume && country !== null ? pricesFor(chosen, volume, country, discounts) : {}),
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
  const raw =
    query["quantity"] ?? query["seats"] ?? (query["error"] === "invalid-seats" ? "" : "2");
  const seats =
    typeof raw === "string" && !(query["quantity"] !== undefined && query["seats"] !== undefined)
      ? raw
      : "";

  const plans = team
    ? options.flatMap((option) => {
        const rates = option.volume ? teamRates(option.volume, teamRegion) : null;
        return rates ? [rates] : [];
      })
    : [];
  const initialPlan =
    query["interval"] !== undefined && query["plan"] !== undefined
      ? null
      : hint === undefined
        ? (plans.at(0)?.interval ?? null)
        : requested;
  // A Stripe subscription can be visible before delivery grants the seat.
  // An ambiguous history is never proof that it is safe to pay elsewhere.
  // A native signup form error happened before any checkout or email.
  const signupFormError =
    nativeSignup && (query["error"] === "invalid-email" || query["error"] === "unconfirmed");
  const discountsUnread = country !== null && discounts === null;
  const guestOfferChanged = guestDiscountsAvailable && query["error"] === "offer-changed";
  const interrupted =
    query["cancelled"] !== undefined ||
    (query["error"] !== undefined && !signupFormError && !guestOfferChanged) ||
    query["resume"] !== undefined;
  const checkBilling = team
    ? query["error"] !== undefined &&
      !signupFormError &&
      !["invalid-seats", "changed", "expired", "checkout-retry"].includes(String(query["error"]))
    : individual && (saysBillingElsewhere(query["error"]) || (!user && interrupted));
  // A guest pays only through an emailed link, and its click finds or finishes the
  // checkout they already have. This one's link is spent, so show the way to a new one.
  const startAgain =
    nativeSignup &&
    !team &&
    interrupted &&
    !saysBillingElsewhere(query["error"]) &&
    query["resume"] === undefined;
  const selection = requested ? options.find((option) => option.volume === requested) : null;
  const unavailablePlan = !team && individual && query["plan"] !== undefined && !selection;
  const panel = pricingPanel({
    hasCurrentSubscription:
      Boolean(currentSubscription) || libraryAccess || (team && Boolean(teamSubscription)),
    optionCount: team ? plans.length : options.length,
    ownedTeamOverCapacity:
      teamSubscription !== null &&
      teamSubscription.id === currentSubscription?.id &&
      teamSubscription.capacityReviewRequired,
    // With access of another kind (a gift, lifetime) they have what they came for.
    paymentProblem: currentSubscription?.status === "past_due" && !libraryAccess,
  });
  // These show their own way on, and neither the plans nor the links.
  const settled =
    panel === "current" ||
    panel === "over-capacity" ||
    panel === "payment-problem" ||
    panel === "closed";
  const showsPlans = panel === "options" && !checkBilling && !unavailablePlan;
  const notice = pricingNotice(query, team, signupFormError, guestOfferChanged, {
    plans: showsPlans,
    email: showsPlans && nativeSignup && !query["resume"],
    startAgain: startAgain && checkBilling && !settled,
    paymentProblem: panel === "payment-problem",
    discountsUnread,
  });

  return (
    <section className={subscriptionPanelClassName}>
      <header className="grid gap-3 text-center">
        <h1 className="text-balance text-4xl font-black tracking-tight">Membership</h1>
        {/* The team page would only tell a team's owner that they have access. */}
        {showsPlans && teamsOpen && !teamSubscription ? (
          <MembershipPicker
            team={team}
            otherPlan={
              team
                ? individualPricing(requested, "start", returnTo)
                : TEAM_PRICING + (requested ? "&plan=" + requested : "") + returnQuery(returnTo)
            }
          />
        ) : null}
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
            href={teamSubscription ? "/team" : (libraryAccess && returnTo) || "/courses"}
          >
            {teamSubscription
              ? "Manage team seats"
              : libraryAccess && returnTo
                ? "Continue learning"
                : "Browse courses"}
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
      ) : panel === "payment-problem" ? (
        <div className="grid gap-3 rounded-2xl bg-well p-5 text-center shadow-well">
          <p className="font-extrabold">Your membership has a payment problem.</p>
          {/* The profile asks Stripe, so it can say how to pay this plan. */}
          <Link
            className="press inline-flex items-center justify-center rounded-xl border border-border-strong bg-surface-grad px-7 pt-[15px] pb-[13px] font-extrabold shadow-btn-ghost"
            href="/profile"
          >
            Check your membership
          </Link>
        </div>
      ) : panel === "closed" ? (
        <ClosedMembershipPricing />
      ) : checkBilling ? (
        <div className="grid gap-3 text-center">
          {startAgain ? (
            <Link
              className="underline"
              href={individualPricing(requested, "start", returnTo) + discountQuery(kept)}
            >
              Back to pricing
            </Link>
          ) : null}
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
          <Link className="underline" href={individualPricing(null, "start", returnTo)}>
            See available plans
          </Link>
        </p>
      ) : panel === "options" && team ? (
        <TeamOptions
          key={JSON.stringify([initialPlan, seats])}
          initialPlan={initialPlan}
          plans={plans}
          seats={seats}
          signedIn={Boolean(user)}
          nativeSignup={nativeSignup && !query["resume"]}
        />
      ) : panel === "options" ? (
        <div aria-label="Subscription options" className="mx-auto w-full max-w-[32rem]">
          <SubscriptionOptions
            key={selection?.priceId ?? "default"}
            returnTo={returnTo}
            individual={individual || country !== null}
            // Native signup replaces the new-account handoff to egghead.io.
            allowClassic={!apex && !teamsOpen && !user && !interrupted && !nativeSignup}
            nativeSignup={nativeSignup}
            checkoutAvailable={checkoutAvailable}
            configured
            options={options}
            defaultPriceId={selection?.priceId ?? products.at(0)?.price?.id}
            regionalPicked={query["ppp"] === "1"}
            discountsUnread={discountsUnread}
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
            <SkeletonBox width="100%" height="3rem" radius="0.75rem" />
          </section>
        }
      >
        <ResolvedPricingState {...props} />
      </Suspense>
    </Container>
  );
}
