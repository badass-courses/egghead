import Link from "next/link";
import { isEggheadFreeMode } from "../../free-mode";
import { isAuthEnabled } from "../../coursebuilder/auth-capability";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import {
  getCurrentSubscriptionForUser,
  hasImportedSubscriptionAccess,
} from "../../subscriptions/status";
import { getOwnedTeamSubscription } from "../../subscriptions/team";
import { membershipIntervalLabel } from "../../subscriptions/billing";
import { getCurrentUser } from "../../coursebuilder/current-user";
import { productionWriterRequested } from "../../subscriptions/production";
import { proOffer } from "../../subscriptions/public-offer";
import { pricingPanel } from "../../subscriptions/pricing-state";
import { membershipWritesAllowed } from "../../subscriptions/write-policy";
import { subscriptionCheckoutAtRequest } from "../../subscriptions/request-checkout";
import { getActiveMembershipProducts, membershipPrices } from "../../subscriptions/catalog";
import { SubscriptionOptions, type SubscriptionOption } from "./subscription-options";

export const metadata = { title: "Membership pricing | egghead" };
const subscriptionPanelClassName = "mx-auto grid w-full max-w-[44rem] gap-7";

type PricingProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function ClosedMembershipPricing() {
  const authEnabled = isAuthEnabled();
  return (
    <section className={subscriptionPanelClassName}>
      <p className="text-center font-semibold">
        New memberships are closed.{authEnabled ? " Existing members can sign in." : ""}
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
  if (
    !membershipWritesAllowed() ||
    (individual && (!checkoutAvailable || (await searchParams)["checkout"] !== "individual"))
  )
    return <ClosedMembershipPricing />;
  const [products, user, query] = await Promise.all([
    getActiveMembershipProducts(),
    getCurrentUser(),
    searchParams,
  ]);
  if (typeof query["session_id"] === "string")
    redirect(`/thanks/subscription?session_id=${encodeURIComponent(query["session_id"])}`);
  const [currentSubscription, teamSubscription, importedAccess] = user?.id
    ? await Promise.all([
        getCurrentSubscriptionForUser(user.id),
        getOwnedTeamSubscription(user.id),
        hasImportedSubscriptionAccess(user.id),
      ])
    : [null, null, false];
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
  const panel = pricingPanel({
    hasCurrentSubscription: Boolean(currentSubscription) || importedAccess,
    optionCount: options.length,
    ownedTeamPaused:
      teamSubscription !== null &&
      teamSubscription.id === currentSubscription?.id &&
      teamSubscription.capacityReviewRequired,
  });
  const notice =
    query["error"] === "missing-email"
      ? "Your account needs a valid email address before checkout."
      : query["error"] === "billing-elsewhere"
        ? "You may already have an egghead subscription. Check your account at egghead.io or contact support before buying again."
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
          <p className="font-extrabold text-sage-foreground">Your membership is active.</p>
          <Link
            className="press inline-flex items-center justify-center rounded-xl border border-border-strong bg-surface-grad px-7 pt-[15px] pb-[13px] font-extrabold shadow-btn-ghost"
            href={teamSubscription ? "/team" : "/courses"}
          >
            {teamSubscription ? "Manage team seats" : "Browse courses"}
          </Link>
        </div>
      ) : panel === "paused" ? (
        <div className="grid gap-3 rounded-2xl bg-well p-5 text-center shadow-well">
          <p className="font-extrabold">Your team&rsquo;s access is paused.</p>
          <p className="font-semibold text-muted-foreground">
            Your team has more members than paid seats. Choose who keeps a seat to restore access.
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
      ) : panel === "options" ? (
        <div aria-label="Subscription options" className="mx-auto w-full max-w-[32rem]">
          <SubscriptionOptions
            individual={individual}
            checkoutAvailable={checkoutAvailable}
            configured
            options={options}
            defaultPriceId={products.at(0)?.price?.id}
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
