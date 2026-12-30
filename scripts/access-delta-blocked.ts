// What a person has to know about the people an import leaves alone because they
// are on the block list, and a second look that the plan really does.
import { isEmptiedAccount, isEmptiedAddress } from "../apps/web/src/access/blocked-people";
import { changedByHand } from "../apps/web/src/access/old-team-mark";
import {
  accountsOf,
  opPerson,
  opRow,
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
  /** Those of them that other people are on too. Ending one would hit those people. */
  readonly runningPlansWithOthers: readonly string[];
  /** Their seats on a plan like that which Rails doesn't show as theirs. */
  readonly seatsOnRunningPlans: readonly string[];
  /** Those of them for which Rails shows no owner at all. */
  readonly seatsWithoutOwner: readonly string[];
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
  const withOthers = new Set<string>();
  const ownerless = new Set<string>();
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
    const plan = `plan:${sub.railsAccountSubscriptionId}`;
    const isAlone = new Set(sub.members.map((member) => member.railsUserId)).size === 1;
    if (!isAlone) withOthers.add(plan);
    if (!sub.members.some((member) => member.hasOwnerRole)) ownerless.add(plan);
    // Also an owner without a seat: they may be the one paying.
    for (const member of sub.members)
      add(member.hasOwnerRole || isAlone ? running : seats, member.railsUserId, plan);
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
  return railsUserIds.map((railsUserId) => {
    const runningPlans = listOf(running, railsUserId);
    const seatsOnRunningPlans = listOf(seats, railsUserId);
    return {
      railsUserId,
      runningPlans,
      runningPlansWithOthers: runningPlans.filter((plan) => withOthers.has(plan)),
      seatsOnRunningPlans,
      seatsWithoutOwner: seatsOnRunningPlans.filter((plan) => ownerless.has(plan)),
      managedSubscriptionIds: listOf(managed, railsUserId),
      openGrants: listOf(open, railsUserId),
      activePro: lately.get(railsUserId) === true,
    };
  });
}

/** Keys of the ops for these people or accounts, or that close or change a row or seat of theirs. */
export function opsTouching(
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
      return isTheirs(userId, railsUserId) || rows.has(opRow(op)?.id ?? "");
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
  /** Ops that touch somebody `pnpm old-team:member` changed. There must be none either. */
  readonly onChangedByHand: readonly string[];
}

/** An account here that somebody blocked could be, with everybody in the export who could. */
export interface BlockedAccount {
  readonly cbUserId: string;
  readonly railsUserIds: readonly string[];
  /** Somebody who isn't blocked could be it too. */
  readonly isShared: boolean;
}
export function accountsOfBlocked(
  railsExport: Pick<RailsAccessExport, "users">,
  snapshot: CbSnapshot,
): readonly BlockedAccount[] {
  const blocked = new Set(snapshot.blocked.railsUserIds);
  if (blocked.size === 0) return [];
  const linkedTo = new Map(snapshot.users.map((user) => [user.id, user.legacyRailsUserId]));
  const owners = new Map<string, string[]>();
  const everybody = new Set([...railsExport.users.map((user) => user.railsUserId), ...blocked]);
  for (const [railsUserId, userIds] of accountsOf(railsExport, snapshot, everybody)) {
    for (const userId of userIds) {
      const owner = linkedTo.get(userId) ?? null;
      if (owner === null || owner === railsUserId)
        owners.set(userId, [...(owners.get(userId) ?? []), railsUserId]);
    }
  }
  return [...owners]
    .filter(([, people]) => people.some((id) => blocked.has(id)))
    .map(([cbUserId, railsUserIds]) => ({
      cbUserId,
      railsUserIds,
      isShared: railsUserIds.some((id) => !blocked.has(id)),
    }));
}

const bringsPlaceholder = (op: DeltaOp) =>
  (op.kind === "user_create" && isEmptiedAddress(op.user.email)) ||
  (op.kind === "user_email_update" && isEmptiedAddress(op.email));

/** By the mark alone. Whom Rails deleted isn't held, so ops may touch what is theirs: of
 * two Rails ids, only the deleted one is left out. */
function opsOnChangedByHand(
  railsExport: Pick<RailsAccessExport, "orphanRailsUserIds">,
  ops: readonly DeltaOp[],
  snapshot: CbSnapshot,
): readonly string[] {
  const deleted = new Set(railsExport.orphanRailsUserIds);
  const linkedTo = new Map(snapshot.users.map((user) => [user.id, user.legacyRailsUserId]));
  const theirs = snapshot.memberships.flatMap((row) => {
    if (!changedByHand(row.fields)) return [];
    const named = [row.fields["legacyRailsUserId"], linkedTo.get(row.userId)];
    const railsUserIds = named.filter((id) => typeof id === "string");
    const living = railsUserIds.filter((id) => !deleted.has(id));
    // Somebody the old site never had has no Rails id at all.
    if (living.length === 0 && railsUserIds.length > 0) return [];
    return [{ userId: row.userId, railsUserIds: living }];
  });
  if (theirs.length === 0) return [];
  const ofDeleted = new Set(opsTouching(ops, snapshot, new Set(), deleted));
  return opsTouching(
    ops,
    snapshot,
    new Set(theirs.map((person) => person.userId)),
    new Set(theirs.flatMap((person) => person.railsUserIds)),
  ).filter((key) => !ofDeleted.has(key));
}

/** Written apart from the plan's own hold, so a slip there shows here. */
export function blockedOps(
  railsExport: Pick<RailsAccessExport, "users" | "orphanRailsUserIds">,
  ops: readonly DeltaOp[],
  snapshot: CbSnapshot,
): BlockedOps {
  const blocked = new Set(snapshot.blocked.railsUserIds);
  const theirs = accountsOfBlocked(railsExport, snapshot);
  const own = new Set(theirs.flatMap((account) => (account.isShared ? [] : [account.cbUserId])));

  const emptiedPeople = new Set(
    railsExport.users.flatMap((user) => (isEmptiedAddress(user.email) ? [user.railsUserId] : [])),
  );
  const emptiedAccounts = new Set(
    snapshot.users.flatMap((user) => (isEmptiedAccount(user) ? [user.id] : [])),
  );
  const onEmptied = new Set(opsTouching(ops, snapshot, emptiedAccounts, emptiedPeople));
  return {
    onBlocked: blocked.size === 0 ? [] : opsTouching(ops, snapshot, own, blocked),
    onShared: theirs
      .filter((account) => account.isShared)
      .map(({ cbUserId, railsUserIds }) => ({
        cbUserId,
        railsUserIds,
        opKeys: opsTouching(ops, snapshot, new Set([cbUserId]), new Set()),
      })),
    onEmptied: ops
      .filter((op) => onEmptied.has(op.key) || bringsPlaceholder(op))
      .map((op) => op.key),
    onChangedByHand: opsOnChangedByHand(railsExport, ops, snapshot),
  };
}

/** Somebody blocked whose Pro access differs before and after the plan, and since when. */
export interface AccessChange {
  readonly railsUserId: string;
  readonly at: string;
}
/** The same for an account that could also be somebody else's. */
export interface SharedAccessChange {
  readonly cbUserId: string;
  readonly railsUserIds: readonly string[];
  readonly at: string;
}
export interface BlockedAccess {
  readonly gains: readonly AccessChange[];
  readonly losses: readonly AccessChange[];
  readonly sharedGains: readonly SharedAccessChange[];
}

const isoTime = (moment: number) => new Date(moment).toISOString();

/**
 * Pro access of the blocked people before and after the plan, from any row, also a
 * team's own through a seat they still have. Looked at now and at each end date from
 * now on: between two of those nothing changes, because no grant has a start.
 */
export function blockedAccess(
  accounts: readonly BlockedAccount[],
  before: CbSnapshot,
  after: CbSnapshot,
  nowMs: number,
): BlockedAccess {
  const userIds = accounts.map((account) => account.cbUserId);
  if (userIds.length === 0) return { gains: [], losses: [], sharedGains: [] };
  const wanted = new Set(userIds);
  const around = (state: CbSnapshot): CbSnapshot => {
    const memberships = state.memberships.filter((row) => wanted.has(row.userId));
    const teams = new Set(memberships.map((row) => row.organizationId));
    return {
      ...state,
      memberships,
      entitlements: state.entitlements.filter(
        (row) =>
          (row.userId !== null && wanted.has(row.userId)) ||
          (row.organizationId !== null && teams.has(row.organizationId)),
      ),
    };
  };
  const [was, will] = [around(before), around(after)];
  const ends = [...was.entitlements, ...will.entitlements].flatMap((row) =>
    row.expiresAt === null ? [] : [Date.parse(row.expiresAt)],
  );
  const moments = [...new Set([nowMs, ...ends])]
    .filter((moment) => moment >= nowMs)
    .toSorted((a, b) => a - b);
  const gains = new Map<string, number>();
  const losses = new Map<string, number>();
  for (const moment of moments) {
    const had = usersWithAllAccess(was, userIds, moment);
    const has = usersWithAllAccess(will, userIds, moment);
    for (const userId of userIds) {
      if (had.has(userId) === has.has(userId)) continue;
      const changes = has.has(userId) ? gains : losses;
      if (!changes.has(userId)) changes.set(userId, moment);
    }
  }
  // Somebody with two accounts is listed once, from the first change. An account that
  // isn't shared belongs to blocked people only.
  const changeList = (changes: ReadonlyMap<string, number>) => {
    const first = new Map<string, number>();
    for (const { cbUserId, railsUserIds, isShared } of accounts) {
      const moment = changes.get(cbUserId);
      if (moment === undefined || isShared) continue;
      for (const id of railsUserIds) first.set(id, Math.min(moment, first.get(id) ?? moment));
    }
    return [...first].map(([railsUserId, moment]) => ({ railsUserId, at: isoTime(moment) }));
  };
  return {
    gains: changeList(gains),
    losses: changeList(losses),
    sharedGains: accounts.flatMap(({ cbUserId, railsUserIds, isShared }) => {
      const moment = gains.get(cbUserId);
      return isShared && moment !== undefined
        ? [{ cbUserId, railsUserIds, at: isoTime(moment) }]
        : [];
    }),
  };
}
