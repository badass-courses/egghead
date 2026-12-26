/** What a suppressed address's row says when it was lifted for one Rails account. */
export type AccountLift = {
  liftedAt: string;
  railsReturnedAt: string;
  railsReturnedUserId: string;
  reErasedAt: string | null;
};

/**
 * Whether a lifted address is open to this Rails account. The access bridge and the
 * mail about a member's own plan ask the same question. A lift for another account
 * opens nothing, and neither does an address that was erased again after it came back.
 * Every unreadable or future time refuses.
 */
export function liftedForAccount(lift: AccountLift, railsUserId: string, now: number): boolean {
  const lifted = Date.parse(lift.liftedAt);
  const returned = Date.parse(lift.railsReturnedAt);
  const erased = lift.reErasedAt === null ? null : Date.parse(lift.reErasedAt);
  return (
    lift.railsReturnedUserId === railsUserId &&
    Number.isFinite(lifted) &&
    lifted <= now &&
    Number.isFinite(returned) &&
    returned <= now &&
    (erased === null || (Number.isFinite(erased) && erased < lifted && erased < returned))
  );
}
