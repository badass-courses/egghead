/** What a member whose last payment failed reads above Manage Membership and
 * cancel. The cancel on that page is immediate (the cancel-only portal profile),
 * and a canceled plan grants nobody. The person may still have access another
 * way (lifetime, staff, someone else's team), so the notice describes the plan,
 * not their access. `team` comes from the same plan the summary describes.
 * It names the plan's own buttons, because a card added elsewhere on Stripe's page
 * isn't always the one Stripe charges for the plan. When the bank wants the member to
 * confirm, a new card doesn't pay the open invoice, so that button comes first.
 * With a cancel already scheduled Stripe still tries the card, and its period is
 * the unpaid one. So that notice gives no date.
 * Null when the plan isn't past due. */
export function pastDueNotice(
  billing: {
    pastDue: boolean;
    cancelAtPeriodEnd: boolean;
    team: boolean;
    supportCancels?: boolean;
  } | null,
): string | null {
  if (!billing?.pastDue) return null;
  if (billing.cancelAtPeriodEnd)
    return "Your membership is set to end. Your last payment didn’t go through, and Stripe may still try your card again. If you don’t want to pay it, email support@egghead.io and we’ll end your membership.";
  const pay =
    "To pay, choose Manage Membership and open the plan. If you see Confirm payment, choose that. If not, choose Update payment method.";
  if (billing.supportCancels)
    return `You have more than one plan, and at least one payment didn’t go through. ${pay} To cancel, email support@egghead.io.`;
  const consequence = billing.team
    ? "Canceling ends the team membership right away, for everyone on it."
    : "Canceling ends this membership right away.";
  return `Your last payment didn’t go through. ${pay} Or cancel below. ${consequence}`;
}
