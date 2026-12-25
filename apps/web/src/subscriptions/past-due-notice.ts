/** What a member whose last payment failed reads above Manage Membership and
 * cancel. The cancel on that page is immediate (the cancel-only portal profile),
 * and a canceled plan grants nobody. The person may still have access another
 * way (lifetime, staff, someone else's team), so the notice describes the plan,
 * not their access. `team` comes from the same plan the summary describes.
 * Null when the plan isn't past due or a cancel is already scheduled. */
export function pastDueNotice(
  billing: {
    pastDue: boolean;
    cancelAtPeriodEnd: boolean;
    team: boolean;
    supportCancels?: boolean;
  } | null,
): string | null {
  if (!billing?.pastDue || billing.cancelAtPeriodEnd) return null;
  if (billing.supportCancels)
    return "You have more than one plan, and at least one payment did not go through. Update your card under Manage Membership, or email support@egghead.io to cancel.";
  const consequence = billing.team
    ? "Canceling ends the team membership right away, for everyone on it."
    : "Canceling ends this membership right away.";
  return `Your last payment did not go through. Update your card under Manage Membership, or cancel below. ${consequence}`;
}
