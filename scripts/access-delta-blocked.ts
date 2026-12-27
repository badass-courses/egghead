// What a person has to know about the people an import leaves alone because they
// are on the block list, and a second look that the plan really does.
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { isEmptiedAddress } from "../apps/web/src/access/blocked-people";
import {
  accountsOf,
  opPerson,
  ownAccounts,
  proHoldersSignedIn,
  railsTimestampToIso,
  subscriptionPaidThrough,
  type CbSnapshot,
  type DeltaOp,
  type RailsAccessExport,
} from "../apps/web/src/access/rails-access-delta";
import { usersWithAllAccess } from "../apps/web/src/access/rails-access-shadow";

export interface BlockedPerson {
  readonly railsUserId: string;
  /**
   * What Rails says is paid beyond the export's date, and that they may be paying
   * themselves: `plan:<id>` that they own or have alone, or `legacy_subscription:<id>`.
   */
  readonly runningPlans: readonly string[];
  /** Their seats on a colleague's plan like that. Ending it would hit the colleague. */
  readonly seatsOnRunningPlans: readonly string[];
  /** Managed teams they are on that are paid beyond it. The team pays there, not they. */
  readonly managedSubscriptionIds: readonly string[];
  /** Other grants and purchases without an end, or with one ahead. For information. */
  readonly openGrants: readonly string[];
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
  const seats = new Map<string, Set<string>>();
  const managed = new Map<string, Set<string>>();
  const open = new Map<string, Set<string>>();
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
    const isAlone = new Set(sub.members.map((member) => member.railsUserId)).size === 1;
    // Also an owner without a seat: they may be the one paying.
    for (const member of sub.members)
      add(
        member.hasOwnerRole || isAlone ? running : seats,
        member.railsUserId,
        `plan:${sub.railsAccountSubscriptionId}`,
      );
  }
  const isOpen = (date: string | null) => date === null || isAhead(date);
  for (const grant of railsExport.backingGrants) {
    if (!isAhead(grant.currentPeriodEnd)) {
      if (grant.currentPeriodEnd === null && isOpen(grant.expiresAt))
        add(open, grant.railsUserId, `${grant.source}:${grant.railsSourceId}`);
    } else if (grant.source === "managed_subscription")
      add(managed, grant.railsUserId, grant.railsSourceId);
    else add(running, grant.railsUserId, `${grant.source}:${grant.railsSourceId}`);
  }
  for (const purchase of railsExport.purchases) {
    if (isOpen(purchase.expiresAt))
      add(
        open,
        purchase.railsUserId,
        `purchase:${purchase.sellableType ?? "unknown"}:${purchase.sellableId ?? "unknown"}`,
      );
  }
  const lately = proHoldersSignedIn(railsExport.proHolders, nowMs, activeDays);
  const listOf = (from: Map<string, Set<string>>, railsUserId: string) => {
    // Owning a plan says more than the seat on it.
    const own = from === seats ? running.get(railsUserId) : undefined;
    return [...(from.get(railsUserId) ?? [])].filter((plan) => !own?.has(plan)).toSorted();
  };
  return railsUserIds.map((railsUserId) => ({
    railsUserId,
    runningPlans: listOf(running, railsUserId),
    seatsOnRunningPlans: listOf(seats, railsUserId),
    managedSubscriptionIds: listOf(managed, railsUserId),
    openGrants: listOf(open, railsUserId),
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

/** Keys of the ops for these people or accounts, or that close or change a row or seat of theirs. */
function opsTouching(
  ops: readonly DeltaOp[],
  snapshot: CbSnapshot,
  accounts: ReadonlySet<string>,
  railsUserIds: ReadonlySet<string>,
): string[] {
  const isTheirs = (userId: string | null, railsUserId: unknown) =>
    (userId !== null && accounts.has(userId)) ||
    (typeof railsUserId === "string" && railsUserIds.has(railsUserId));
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

/** An account linked to nobody that somebody blocked and somebody else could both be. */
export interface SharedAccount {
  readonly cbUserId: string;
  readonly railsUserIds: readonly string[];
  /** What the plan does with it. The gate fails on any. */
  readonly opKeys: readonly string[];
}

export interface BlockedOps {
  /** Ops that touch somebody blocked. There must be none. */
  readonly onBlocked: readonly string[];
  /** Accounts a person has to give to one of the two. */
  readonly onShared: readonly SharedAccount[];
  /** Ops for an account an erasure emptied, or with the address it leaves. */
  readonly onEmptied: readonly string[];
}

/** Written apart from the plan's own hold, so a slip there shows here. */
export function blockedOps(
  railsExport: Pick<RailsAccessExport, "users">,
  ops: readonly DeltaOp[],
  snapshot: CbSnapshot,
): BlockedOps {
  const blocked = new Set(snapshot.blocked.railsUserIds);
  const linkedTo = new Map(snapshot.users.map((user) => [user.id, user.legacyRailsUserId]));
  const owners = new Map<string, string[]>();
  if (blocked.size > 0) {
    const everybody = new Set(railsExport.users.map((user) => user.railsUserId));
    for (const [railsUserId, userIds] of accountsOf(railsExport, snapshot, everybody)) {
      for (const userId of userIds) {
        const owner = linkedTo.get(userId) ?? null;
        if (owner === null || owner === railsUserId)
          owners.set(userId, [...(owners.get(userId) ?? []), railsUserId]);
      }
    }
  }
  const theirs = [...owners].filter(([, people]) => people.some((id) => blocked.has(id)));
  const isShared = (people: readonly string[]) => people.some((id) => !blocked.has(id));
  const own = new Set(theirs.flatMap(([userId, people]) => (isShared(people) ? [] : [userId])));

  const emptiedPeople = new Set(
    railsExport.users.flatMap((user) => (isEmptiedAddress(user.email) ? [user.railsUserId] : [])),
  );
  const emptiedAccounts = new Set(
    snapshot.users.flatMap((user) =>
      isEmptiedAddress(user.email) || isErasureSentinelUser(user) ? [user.id] : [],
    ),
  );
  const isForEmptied = (op: DeltaOp) => {
    const { userId, railsUserId } = opPerson(op);
    const written =
      op.kind === "user_create" ? op.user.email : op.kind === "user_email_update" ? op.email : null;
    return (
      (userId !== null && emptiedAccounts.has(userId)) ||
      (railsUserId !== null && emptiedPeople.has(railsUserId)) ||
      isEmptiedAddress(written)
    );
  };
  return {
    onBlocked: blocked.size === 0 ? [] : opsTouching(ops, snapshot, own, blocked),
    onShared: theirs
      .filter(([, people]) => isShared(people))
      .map(([cbUserId, railsUserIds]) => ({
        cbUserId,
        railsUserIds,
        opKeys: opsTouching(ops, snapshot, new Set([cbUserId]), new Set()),
      })),
    onEmptied: ops.filter(isForEmptied).map((op) => op.key),
  };
}

/** Somebody blocked whose Pro access differs before and after the plan, and since when. */
export interface AccessChange {
  readonly railsUserId: string;
  readonly at: string;
}

const changeList = (changes: ReadonlyMap<string, number>): AccessChange[] =>
  [...changes].map(([railsUserId, moment]) => ({
    railsUserId,
    at: new Date(moment).toISOString(),
  }));

/**
 * Pro access of the blocked people before and after the plan, from any row, also a
 * team's own through a seat they still have. Looked at now, just before each end
 * date, and after the last one: between two of those nothing changes.
 */
export function blockedAccess(
  railsExport: Pick<RailsAccessExport, "users">,
  before: CbSnapshot,
  after: CbSnapshot,
  nowMs: number,
): { readonly gains: readonly AccessChange[]; readonly losses: readonly AccessChange[] } {
  const people = new Set(before.blocked.railsUserIds);
  const accounts = ownAccounts(accountsOf(railsExport, before, people), before);
  const railsIdOf = new Map(
    [...accounts].flatMap(([railsUserId, userIds]) =>
      [...userIds].map((userId) => [userId, railsUserId] as const),
    ),
  );
  const userIds = [...railsIdOf.keys()];
  if (userIds.length === 0) return { gains: [], losses: [] };
  const around = (state: CbSnapshot): CbSnapshot => {
    const memberships = state.memberships.filter((row) => railsIdOf.has(row.userId));
    const teams = new Set(memberships.map((row) => row.organizationId));
    return {
      ...state,
      memberships,
      entitlements: state.entitlements.filter(
        (row) =>
          (row.userId !== null && railsIdOf.has(row.userId)) ||
          (row.organizationId !== null && teams.has(row.organizationId)),
      ),
    };
  };
  const [was, will] = [around(before), around(after)];
  const ends = [...was.entitlements, ...will.entitlements].flatMap((row) =>
    row.expiresAt === null ? [] : [Date.parse(row.expiresAt)],
  );
  const moments = [...new Set([nowMs, ...ends.map((end) => end - 1), Math.max(nowMs, ...ends) + 1])]
    .filter((moment) => moment >= nowMs)
    .toSorted((a, b) => a - b);
  const gains = new Map<string, number>();
  const losses = new Map<string, number>();
  for (const moment of moments) {
    const had = usersWithAllAccess(was, userIds, moment);
    const has = usersWithAllAccess(will, userIds, moment);
    for (const [userId, railsUserId] of railsIdOf) {
      if (had.has(userId) === has.has(userId)) continue;
      const changes = has.has(userId) ? gains : losses;
      if (!changes.has(railsUserId)) changes.set(railsUserId, moment);
    }
  }
  return { gains: changeList(gains), losses: changeList(losses) };
}
