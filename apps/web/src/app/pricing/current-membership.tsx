import { membershipDestination } from "@egghead/core/membership-offer";
import type { AccessEvaluation } from "../../access/evaluate";
import Link from "next/link";
import { getMemberBilling } from "../../subscriptions/billing";
import { getTeamMembershipForUser, type OwnedTeamSubscription } from "../../subscriptions/team";

const date = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const primary =
  "press inline-flex min-h-12 items-center justify-center rounded-xl border border-yolk-shadow/40 bg-yolk-grad px-6 py-3 font-extrabold text-yolk-foreground shadow-btn hover:shadow-btn-hover";

type Team = Pick<OwnedTeamSubscription, "totalSeats" | "ownerHasSeat"> | null;

function membershipCopy(
  access: AccessEvaluation | null,
  team: Team,
  manager: string,
  teammate: boolean,
  ownsPlan: boolean,
): [title: string, description: string, separateAccess?: boolean] {
  if (team) {
    return [
      "Egghead Pro for teams",
      team.totalSeats && (ownsPlan || access?.granted)
        ? `Your team plan includes ${team.totalSeats} seats.`
        : "Manage your team and review its billing status.",
    ];
  }
  if (
    teammate ||
    access?.sourceTypes?.includes("rails_managed_subscription") ||
    access?.importedTeamSeat
  ) {
    return [
      "Team membership",
      `Your team provides access to the full library. ${manager} manages team billing.`,
      true,
    ];
  }
  if (access?.entitlementTypes?.includes("egghead_lifetime_access"))
    return [
      "Lifetime membership",
      "Your lifetime access includes the full library with no recurring charge.",
      true,
    ];
  if (access?.entitlementTypes?.includes("egghead_staff_special_access"))
    return ["Complimentary membership", "You have complimentary access to the full library.", true];
  if (access?.sourceTypes?.includes("rails_gift"))
    return [
      "Gift membership",
      "Someone gave you access to the full library. This gift won’t renew automatically.",
      true,
    ];
  return [
    "Egghead Pro",
    ownsPlan
      ? "Your membership includes the full egghead library."
      : "Your account already has access.",
  ];
}

export async function CurrentMembership({
  userId,
  team,
  access,
  returnTo,
}: {
  userId: string;
  team: Team;
  access: AccessEvaluation | null;
  returnTo: string | null | undefined;
}) {
  const [billing, seat] = await Promise.all([
    getMemberBilling(userId, { includeLastPayment: true }),
    getTeamMembershipForUser(userId).catch(() => null),
  ]);
  const teammate = seat && seat.ownerId !== userId ? seat : null;
  const owned = billing && billing !== "unavailable" && billing.running ? billing : null;
  const history = membershipDestination(process.env["NEXT_PUBLIC_APP_URL"])?.portalInvoices;
  const portal = owned && history ? await import("../profile/actions") : null;
  const manager = teammate?.ownerName?.trim() || "Your team owner";
  const [title, description, separateAccess] = membershipCopy(
    access,
    team,
    manager,
    Boolean(teammate),
    Boolean(owned),
  );
  const payment = owned?.lastPayment;
  const end = owned?.renewsAt;
  const status = owned?.pastDue
    ? "Payment due"
    : owned?.cancelAtPeriodEnd
      ? "Not renewing"
      : owned || (!team && access?.granted)
        ? "Active"
        : null;
  const learn = (
    <Link
      className={owned || team ? "font-extrabold underline underline-offset-4" : primary}
      href={returnTo || "/courses"}
    >
      {returnTo ? "Continue learning" : "Browse courses"}
    </Link>
  );

  return (
    <div className="grid gap-6 rounded-2xl border border-border-strong bg-surface-grad p-5 shadow-btn-ghost sm:p-8">
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-2xl font-black tracking-tight">{title}</h2>
          {status ? (
            <span
              className={
                owned?.pastDue
                  ? "text-sm font-extrabold text-rust"
                  : "rounded-full bg-sage-wash px-3 py-1 text-sm font-extrabold text-sage-foreground"
              }
            >
              {status}
            </span>
          ) : null}
        </div>
        <p className="font-semibold text-muted-foreground">{description}</p>
      </div>
      {owned ? (
        <div className="grid gap-3">
          {separateAccess ? <h3 className="font-extrabold">Your separate subscription</h3> : null}
          <dl className="divide-y divide-border border-y border-border [&>div]:flex [&>div]:flex-wrap [&>div]:justify-between [&>div]:gap-x-4 [&>div]:py-3 [&_dt]:font-semibold [&_dt]:text-muted-foreground [&_dd]:font-extrabold [&_dd]:tabular-nums">
            {owned.billingInterval ? (
              <div>
                <dt>Billing cycle</dt>
                <dd>{owned.billingInterval}</dd>
              </div>
            ) : null}
            {payment ? (
              <div>
                <dt>Last payment</dt>
                <dd>
                  {payment.amount} on {date.format(payment.paidAt)}
                </dd>
              </div>
            ) : null}
            {end && !owned.pastDue ? (
              <div>
                <dt>{owned.cancelAtPeriodEnd ? "Access through" : "Next renewal"}</dt>
                <dd>{date.format(end)}</dd>
              </div>
            ) : null}
          </dl>
          {owned.oldPlan ? (
            <p>You may also have an older plan. Check your profile for details.</p>
          ) : null}
        </div>
      ) : billing === "unavailable" ? (
        <p>
          We couldn’t load your billing details.{" "}
          <Link className="underline" href="/checkout/support">
            Get help with billing
          </Link>
        </p>
      ) : null}
      <div className="flex flex-col items-center gap-5 sm:flex-row sm:flex-wrap">
        {owned ? (
          <Link className={primary} href="/profile#membership-heading">
            Manage membership
          </Link>
        ) : null}
        {team ? (
          <Link className={owned ? "font-extrabold underline" : primary} href="/team">
            Manage team seats
          </Link>
        ) : null}
        {team?.ownerHasSeat === false && !access?.granted ? null : learn}
        {!owned ? (
          <Link className="font-bold underline" href="/profile">
            View your account and billing
          </Link>
        ) : null}
      </div>
      {portal ? (
        <form action={portal.manageMembership}>
          <button
            className="cursor-pointer text-sm font-bold text-muted-foreground underline underline-offset-4 hover:text-foreground"
            type="submit"
          >
            View payment history in Stripe
          </button>
        </form>
      ) : null}
    </div>
  );
}
