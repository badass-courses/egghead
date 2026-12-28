// What a person has to know about the people an import leaves alone because they
// are on the block list, and a second look that the plan really does.
import {
  accountsOf,
  opPerson,
  proHoldersSignedIn,
  railsTimestampToIso,
  subscriptionPaidThrough,
  type CbSnapshot,
  type DeltaOp,
  type RailsAccessExport,
} from "../apps/web/src/access/rails-access-delta";

export interface BlockedPerson {
  readonly railsUserId: string;
  /**
   * What Rails says is paid beyond the export's date, and that they may be paying
   * themselves: `plan:<id>` or `legacy_subscription:<id>`.
   */
  readonly runningPlans: readonly string[];
  /** Managed teams they are on that are paid beyond it. The team pays there, not they. */
  readonly managedSubscriptionIds: readonly string[];
  /** Rails calls them pro, and they signed in within the window. */
  readonly activePro: boolean;
}

export function blockedPeople(
  railsExport: RailsAccessExport,
  snapshot: Pick<CbSnapshot, "blocked">,
  nowMs: number,
  activeDays?: number,
): BlockedPerson[] {
  const { railsUserIds } = snapshot.blocked;
  if (railsUserIds.length === 0) return [];
  const blocked = new Set(railsUserIds);
  const running = new Map<string, Set<string>>();
  const managed = new Map<string, Set<string>>();
  const add = (to: Map<string, Set<string>>, railsUserId: string, plan: string) => {
    if (!blocked.has(railsUserId)) return;
    to.set(railsUserId, (to.get(railsUserId) ?? new Set<string>()).add(plan));
  };
  const isAhead = (date: string | null | undefined) => {
    const iso = railsTimestampToIso(date);
    return iso !== null && Date.parse(iso) > nowMs;
  };
  for (const sub of railsExport.subscriptions) {
    if (!subscriptionPaidThrough(sub, nowMs) && !isAhead(sub.currentPeriodEnd)) continue;
    // Also an owner without a seat: they may be the one paying.
    for (const member of sub.members)
      add(running, member.railsUserId, `plan:${sub.railsAccountSubscriptionId}`);
  }
  for (const grant of railsExport.backingGrants) {
    if (!isAhead(grant.currentPeriodEnd)) continue;
    if (grant.source === "managed_subscription")
      add(managed, grant.railsUserId, grant.railsSourceId);
    else add(running, grant.railsUserId, `${grant.source}:${grant.railsSourceId}`);
  }
  const lately = proHoldersSignedIn(railsExport.proHolders, nowMs, activeDays);
  return railsUserIds.map((railsUserId) => ({
    railsUserId,
    runningPlans: [...(running.get(railsUserId) ?? [])].toSorted(),
    managedSubscriptionIds: [...(managed.get(railsUserId) ?? [])].toSorted(),
    activePro: lately.get(railsUserId) === true,
  }));
}

/** The row or seat an op writes, if it writes one. */
const rowOf = (op: DeltaOp) =>
  "entitlementId" in op
    ? op.entitlementId
    : "membershipId" in op
      ? op.membershipId
      : "entitlement" in op
        ? op.entitlement.id
        : "membership" in op
          ? op.membership.id
          : null;

/**
 * Keys of the ops that touch somebody blocked: an op for them, or one that closes or
 * changes a row or a seat of theirs. There must be none. Written apart from the
 * plan's own hold, so a slip there shows here.
 */
export function opsOnBlocked(
  railsExport: Pick<RailsAccessExport, "users">,
  ops: readonly DeltaOp[],
  snapshot: CbSnapshot,
): string[] {
  const blocked = new Set(snapshot.blocked.railsUserIds);
  if (blocked.size === 0) return [];
  const linkedTo = new Map(snapshot.users.map((user) => [user.id, user.legacyRailsUserId]));
  const accounts = new Set(
    [...accountsOf(railsExport, snapshot, blocked).values()]
      .flatMap((userIds) => Array.from(userIds))
      .filter((userId) => blocked.has(linkedTo.get(userId) ?? "") || !linkedTo.get(userId)),
  );
  const isTheirs = (userId: string | null, railsUserId: unknown) =>
    (userId !== null && accounts.has(userId)) ||
    (typeof railsUserId === "string" && blocked.has(railsUserId));
  const rows = new Set([
    ...snapshot.entitlements
      .filter((row) => isTheirs(row.userId, row.metadata["railsUserId"]))
      .map((row) => row.id),
    ...snapshot.memberships
      .filter((row) => isTheirs(row.userId, row.fields["legacyRailsUserId"]))
      .map((row) => row.id),
  ]);
  return ops
    .filter((op) => {
      const { userId, railsUserId } = opPerson(op);
      return isTheirs(userId, railsUserId) || rows.has(rowOf(op) ?? "");
    })
    .map((op) => op.key);
}
