// Active Pro holders and what an import leaves them with. Both checks read the
// grants as they are after the plan, apart from the rules that chose them.
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import {
  carryProblem,
  type CarryProblem,
  type CarryRefusal,
} from "../apps/web/src/access/bare-pro-carry";
import { isEmptiedAddress } from "../apps/web/src/access/blocked-people";
import {
  BARE_PRO_ACTIVE_SOURCE_TYPE,
  accountsOf,
  latestProHolders,
  ownAccounts,
  proHoldersSignedIn,
  type CbSnapshot,
  type DeltaPlan,
  type RailsAccessExport,
} from "../apps/web/src/access/rails-access-delta";
import { usersWithAllAccess } from "../apps/web/src/access/rails-access-shadow";

/** Rails says Pro, they signed in lately, and an account of theirs has no access after this plan. */
export interface ActiveWithoutAccess {
  readonly railsUserId: string;
  readonly lastSignInOn: string | null;
  /** Their CourseBuilder accounts, and how many of those have access. */
  readonly accounts: number;
  readonly accountsWithAccess: number;
  /** Their plans in the export, whatever state those are in. */
  readonly railsAccountSubscriptionIds: readonly string[];
}

/** Which people on `--carry-bare-pro` have their grant, live, on an account of theirs. */
export function carriedWithGrant(
  railsExport: Pick<RailsAccessExport, "users">,
  plan: Pick<DeltaPlan, "carry" | "identities">,
  after: CbSnapshot,
  nowMs: number,
): string[] {
  return carriedAccess(railsExport, plan, new Set(plan.carry.listed), after, nowMs).flatMap(
    (person) => (person.byCarry ? [person.railsUserId] : []),
  );
}

function carriedAccess(
  railsExport: Pick<RailsAccessExport, "users">,
  plan: Pick<DeltaPlan, "identities">,
  people: ReadonlySet<string>,
  after: CbSnapshot,
  nowMs: number,
) {
  if (people.size === 0) return [];
  // To refuse somebody, any account that could be theirs counts. To say that they
  // have their grant, only one that is, and only the row made for them.
  const accounts = accountsOf(railsExport, after, people, plan.identities);
  const own = ownAccounts(accounts, after);
  const isCarried = (row: CbSnapshot["entitlements"][number]) =>
    row.sourceType === BARE_PRO_ACTIVE_SOURCE_TYPE && people.has(row.sourceId);
  const carried = after.entitlements.filter(isCarried);
  const byOther = usersWithAllAccess(
    { ...after, entitlements: after.entitlements.filter((row) => !isCarried(row)) },
    [...accounts.values()].flatMap((ids) => Array.from(ids)),
    nowMs,
  );
  const hasGrant = (railsUserId: string) =>
    usersWithAllAccess(
      {
        ...after,
        memberships: [],
        entitlements: carried.filter((row) => row.sourceId === railsUserId),
      },
      [...(own.get(railsUserId) ?? [])],
      nowMs,
    ).size > 0;
  // An account emptied by an erasure keeps no address that could be on the block list.
  const emptied = new Set([
    ...railsExport.users
      .filter((user) => isEmptiedAddress(user.email))
      .map((user) => user.railsUserId),
    ...after.users
      .filter((user) => isErasureSentinelUser(user) || isEmptiedAddress(user.email))
      .map((user) => user.id),
  ]);
  return [...accounts].map(([railsUserId, ids]) => ({
    railsUserId,
    emptied: [railsUserId, ...ids].some((id) => emptied.has(id)),
    byCarry: hasGrant(railsUserId),
    byOther: [...ids].some((id) => byOther.has(id)),
  }));
}

/**
 * Everybody on `--carry-bare-pro` who can't be carried: what the plan refused,
 * and what only shows once it is applied. The grant they got doesn't count as
 * other access, so a run after the apply finds the same.
 */
export function carryProblems(
  railsExport: Pick<RailsAccessExport, "users">,
  plan: Pick<DeltaPlan, "carry" | "identities">,
  after: CbSnapshot,
  nowMs: number,
): CarryProblem[] {
  const { given, problems } = plan.carry;
  const people = carriedAccess(railsExport, plan, given, after, nowMs);
  const reasonFor = (person: ReturnType<typeof carriedAccess>[number]): CarryRefusal | null => {
    if (plan.identities.get(person.railsUserId)?.kind === "unresolved")
      return "identity_unresolved";
    if (person.emptied) return "erased_or_suppressed";
    if (person.byOther) return "has_other_access";
    return person.byCarry ? null : "not_given";
  };
  return [
    ...problems,
    ...people.flatMap((person) => {
      const reason = reasonFor(person);
      return reason === null ? [] : [carryProblem(person.railsUserId, reason)];
    }),
  ];
}

/**
 * Pro holders who signed in within the window, and what they have in `after` from
 * any live grant at all. It looks at everybody in the export, also those the plan
 * leaves out.
 */
export function activeAccess(
  railsExport: RailsAccessExport,
  plan: Pick<DeltaPlan, "carry" | "identities">,
  after: CbSnapshot,
  nowMs: number,
  activeDays?: number,
): {
  /** No access on any account, and not on `--carry-bare-pro`. */
  readonly without: readonly ActiveWithoutAccess[];
  /** Access on one account of theirs and none on another, also for people on the list. */
  readonly partly: readonly ActiveWithoutAccess[];
} {
  const onList = new Set(plan.carry.listed);
  const active = new Set(
    [...proHoldersSignedIn(railsExport.proHolders, nowMs, activeDays)].flatMap(([id, lately]) =>
      lately ? [id] : [],
    ),
  );
  const accounts = ownAccounts(accountsOf(railsExport, after, active, plan.identities), after);
  const served = usersWithAllAccess(
    after,
    [...accounts.values()].flatMap((userIds) => Array.from(userIds)),
    nowMs,
  );
  const plans = new Map<string, string[]>();
  for (const sub of railsExport.subscriptions) {
    for (const railsUserId of new Set(sub.members.map((member) => member.railsUserId))) {
      if (!active.has(railsUserId)) continue;
      plans.set(railsUserId, [...(plans.get(railsUserId) ?? []), sub.railsAccountSubscriptionId]);
    }
  }
  const signIn = new Map(
    latestProHolders(railsExport.proHolders).map((holder) => [
      holder.railsUserId,
      holder.lastSignInOn,
    ]),
  );
  const people = [...accounts]
    .map(([railsUserId, userIds]) => ({
      railsUserId,
      lastSignInOn: signIn.get(railsUserId) ?? null,
      accounts: userIds.size,
      accountsWithAccess: [...userIds].filter((userId) => served.has(userId)).length,
      railsAccountSubscriptionIds: (plans.get(railsUserId) ?? []).toSorted(),
    }))
    .toSorted((a, b) => Number(a.railsUserId) - Number(b.railsUserId));
  return {
    without: people.filter(
      (person) => person.accountsWithAccess === 0 && !onList.has(person.railsUserId),
    ),
    partly: people.filter(
      (person) => person.accountsWithAccess > 0 && person.accountsWithAccess < person.accounts,
    ),
  };
}
