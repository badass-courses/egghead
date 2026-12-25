/** What a member whose last payment failed reads above Manage Membership and
 * cancel. The cancel on that page is immediate (the cancel-only portal profile),
 * and a canceled plan grants nobody, so the notice says access ends at once:
 * for a team owner, for every seat too. Null when the plan isn't past due or a
 * cancel is already scheduled. */
export function pastDueNotice(
  billing: { pastDue: boolean; cancelAtPeriodEnd: boolean } | null,
  team: boolean,
): string | null {
  if (!billing?.pastDue || billing.cancelAtPeriodEnd) return null;
  const consequence = team
    ? "Canceling ends access right away for you and your whole team."
    : "Canceling ends your access right away.";
  return `Your last payment did not go through. Update your card under Manage Membership, or cancel below. ${consequence}`;
}
