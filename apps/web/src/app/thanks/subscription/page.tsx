import { NotKept } from "../../not-kept";
import { SkeletonBox } from "skullet/react";
import { contentReturnPath } from "@egghead/core/content-return";
import { checkoutConfirmation, checkoutSessionId } from "../../../subscriptions/confirmation-path";
import { isMembershipApex } from "../../../membership-host";
import { MEMBERSHIP_ORIGIN } from "@egghead/core/membership-offer";
import { subscriptionCheckoutReady } from "../../../subscriptions/configuration";
import { individualPricing } from "../../../subscriptions/individual-pricing";
import Link from "next/link";
import { isEggheadFreeMode } from "../../../free-mode";
import { Suspense } from "react";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { Container } from "@egghead/ui/container";
import { getCurrentUser } from "../../../coursebuilder/current-user";
import { getMembershipServices } from "../../../subscriptions/catalog";
import { checkoutSupportReference } from "../../../subscriptions/alerts";

import { getCurrentSubscriptionForUser, hasCheckoutSeat } from "../../../subscriptions/status";
import { getOwnedTeamSubscription } from "../../../subscriptions/team";
import { formatMembershipCost, getMembershipBillingSummary } from "../../../subscriptions/billing";
import { MembershipStatusRefresh } from "./membership-status-refresh";

export const metadata = {
  title: "Thanks for subscribing | egghead",
  robots: { index: false, follow: false },
};
const panel =
  "mx-auto grid w-full max-w-[38rem] gap-6 rounded-[1.75rem] border border-border-strong bg-surface-grad p-6 text-center shadow-card-deep sm:p-9";
type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function money(amount: number, currency: string) {
  return formatMembershipCost(amount, currency, 1) ?? "—";
}

async function SubscriptionThanks({ searchParams }: Props) {
  await connection();
  const query = await searchParams;
  const returnTo = contentReturnPath(query["returnTo"]);
  const hasSession = query["session_id"] !== undefined;
  const sessionId = checkoutSessionId(query["session_id"]);
  const confirmation = checkoutConfirmation(sessionId, returnTo);
  const user = await getCurrentUser();
  if (!user?.id) {
    const callbackUrl = sessionId ? confirmation : "/profile";
    redirect(`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`);
  }
  const [current, teamCandidate, billing] = await Promise.all([
    getCurrentSubscriptionForUser(user.id),
    getOwnedTeamSubscription(user.id),
    getMembershipBillingSummary(user.id),
  ]);
  const services = getMembershipServices();
  const session =
    services && sessionId
      ? await services.payments.stripe.checkout.sessions
          .retrieve(sessionId, { expand: ["invoice"] })
          .catch(() => null)
      : null;
  const ownedSession =
    session &&
    services &&
    session.id === sessionId &&
    session.client_reference_id === user.id &&
    session.metadata?.["userId"] === user.id &&
    Boolean(session.metadata["productId"]) &&
    session.livemode === services.configuration.live &&
    session.mode === "subscription"
      ? session
      : null;
  const product =
    ownedSession && services
      ? await services.adapter.getProduct(ownedSession.metadata?.["productId"] ?? "", false)
      : null;
  const complete = ownedSession?.status === "complete";
  const paid =
    complete &&
    (ownedSession.payment_status === "paid" ||
      ownedSession.payment_status === "no_payment_required");
  // An existing team seat cannot confirm a different subscription purchase.
  const purchasedId =
    typeof ownedSession?.subscription === "string"
      ? ownedSession.subscription
      : ownedSession?.subscription?.id;
  const teamOrder = ownedSession?.metadata?.["egghead_team"] === "team-volume-v1";
  const matchingTeam =
    teamCandidate &&
    teamCandidate.stripeSubscriptionId === purchasedId &&
    teamCandidate.ownerId === user.id &&
    teamCandidate.ownerHasSeat;
  const subscription = !hasSession
    ? current
    : paid &&
        purchasedId &&
        current &&
        (!teamOrder ||
          (matchingTeam &&
            current.id === teamCandidate?.id &&
            ownedSession?.payment_status === "paid")) &&
        (await hasCheckoutSeat(user.id, current.id, purchasedId))
      ? current
      : null;
  const teamSubscription =
    subscription && subscription.id === teamCandidate?.id ? teamCandidate : null;
  const reference = sessionId && paid && !subscription ? checkoutSupportReference(sessionId) : null;
  const awaitingConfirmation =
    !subscription && hasSession && (!ownedSession || complete || teamOrder);
  const title = subscription
    ? teamSubscription
      ? "Your team is ready."
      : "Welcome to egghead."
    : paid
      ? "Thanks for subscribing."
      : complete
        ? "Your payment is processing."
        : "We couldn’t confirm your checkout.";
  const invoice =
    ownedSession && typeof ownedSession.invoice === "object" ? ownedSession.invoice : null;
  const description = subscription
    ? teamSubscription
      ? `Your team has ${teamSubscription.totalSeats} full-library seats.`
      : "Your membership is active and the full egghead library is ready for you."
    : paid
      ? "Your checkout is complete. We’re activating your membership."
      : complete
        ? "Stripe is still confirming your payment. Your membership is not active yet."
        : awaitingConfirmation
          ? "Refresh this page or contact Support before starting another checkout."
          : "Return to pricing to choose a membership.";
  const nextLink = awaitingConfirmation
    ? {
        href: reference
          ? `mailto:support@egghead.io?subject=Membership%20access%20${reference}`
          : "mailto:support@egghead.io",
        text: "Email support",
      }
    : teamSubscription
      ? { href: "/team", text: "Assign team seats" }
      : subscription
        ? sessionId && returnTo
          ? {
              href: returnTo,
              text: returnTo.startsWith("/lessons/") ? "Back to lesson" : "Continue learning",
            }
          : { href: "/courses", text: "Browse courses" }
        : {
            href:
              process.env["EGGHEAD_RUNTIME"] === "production" &&
              (process.env["NEXT_PUBLIC_APP_URL"] === MEMBERSHIP_ORIGIN ||
                (returnTo && isMembershipApex())) &&
              subscriptionCheckoutReady()
                ? individualPricing(null, "start", returnTo)
                : "/pricing",
            text: "Back to pricing",
          };
  return (
    <section aria-labelledby="subscription-thanks-heading" className={panel}>
      <div>
        <h1
          id="subscription-thanks-heading"
          className="text-balance text-4xl font-black tracking-tight"
        >
          {title}
        </h1>
        <p className="mt-3 text-pretty font-semibold text-muted-foreground">{description}</p>
      </div>
      {subscription && billing ? (
        <p className="text-sm font-semibold text-muted-foreground">
          {billing.cost} · {billing.billingInterval}.{" "}
          {billing.cancelAtPeriodEnd ? "Access through" : "Renews"}{" "}
          {new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(
            billing.renewsAt,
          )}
          .
        </p>
      ) : null}
      {reference ? (
        <div className="grid gap-3">
          <MembershipStatusRefresh />
          <p className="text-sm font-semibold text-muted-foreground">
            You don’t need to pay again. If you need help, give Support reference{" "}
            <code>{reference}</code>.
          </p>
        </div>
      ) : null}
      {invoice ? (
        <section
          aria-labelledby="invoice-heading"
          className="grid gap-5 rounded-2xl border border-border bg-well p-5 text-left shadow-well"
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 id="invoice-heading" className="text-lg font-black">
                Invoice {invoice.number}
              </h2>
              <p className="mt-1 text-sm font-semibold text-muted-foreground">
                {new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(
                  new Date(invoice.created * 1000),
                )}
              </p>
            </div>
            <span className="rounded-full bg-sage-wash px-3 py-1 text-sm font-extrabold text-sage-foreground">
              {invoice.status === "paid" ? "Paid" : "Payment pending"}
            </span>
          </div>
          {invoice.customer_email ? (
            <p className="break-all text-sm font-semibold text-muted-foreground">
              Billed to {invoice.customer_email}
            </p>
          ) : null}
          <ul className="grid gap-3 border-y border-border py-4">
            {invoice.lines.data.map((line) => {
              const quantity = line.quantity && line.quantity > 0 ? line.quantity : 1;
              return (
                <li key={line.id} className="flex justify-between gap-4 text-sm font-semibold">
                  <span>
                    {quantity} × {product?.name ?? "Egghead membership"}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {money(line.amount / quantity, invoice.currency)}
                  </span>
                </li>
              );
            })}
          </ul>
          <dl className="grid gap-2 text-sm">
            <div className="flex justify-between gap-4">
              <dt>Total</dt>
              <dd className="font-bold tabular-nums">{money(invoice.total, invoice.currency)}</dd>
            </div>
            <div className="flex justify-between gap-4 text-base font-extrabold">
              <dt>Amount paid</dt>
              <dd className="tabular-nums">{money(invoice.amount_paid, invoice.currency)}</dd>
            </div>
          </dl>
          <div className="flex flex-wrap gap-5 text-sm font-extrabold">
            {invoice.hosted_invoice_url ? (
              <a
                href={invoice.hosted_invoice_url}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-4"
              >
                View invoice
              </a>
            ) : null}
            {invoice.invoice_pdf ? (
              <a
                href={invoice.invoice_pdf}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-4"
              >
                Download invoice PDF
              </a>
            ) : null}
          </div>
        </section>
      ) : subscription && billing?.invoicePdfUrl ? (
        <a
          href={billing.invoicePdfUrl}
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-4"
        >
          Download invoice PDF
        </a>
      ) : complete ? (
        <p className="text-sm font-semibold text-muted-foreground">
          Your invoice is being prepared.{" "}
          <a className="underline underline-offset-4" href={confirmation}>
            Refresh invoice
          </a>
        </p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Link
          href="/profile"
          className="press inline-flex items-center justify-center rounded-xl border border-border-strong bg-surface-grad px-6 py-3 font-extrabold text-foreground shadow-btn-ghost"
        >
          Your account
        </Link>
        <Link
          href={nextLink.href}
          className="press inline-flex items-center justify-center rounded-xl border border-yolk-shadow/40 bg-yolk-grad px-7 pt-[15px] pb-[13px] font-extrabold text-yolk-foreground shadow-btn hover:shadow-btn-hover"
        >
          {nextLink.text}
        </Link>
      </div>
    </section>
  );
}

export default function SubscriptionThanksPage(props: Props) {
  if (isEggheadFreeMode()) redirect("/courses");
  return (
    <Container
      as="main"
      className="content-center gap-y-0 py-[clamp(2.5rem,8vh,6rem)]"
      size="narrow"
    >
      <NotKept />
      <Suspense
        fallback={
          <section aria-busy="true" className={panel}>
            <p className="font-bold text-muted-foreground">Checking your membership…</p>
            <SkeletonBox width="100%" height="3rem" radius="0.75rem" />
          </section>
        }
      >
        <SubscriptionThanks {...props} />
      </Suspense>
    </Container>
  );
}
