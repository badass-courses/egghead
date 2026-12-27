// Active Pro holders and what an import leaves them with. Both checks read the
// grants as they are after the plan, apart from the rules that chose them.
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import {
  isImportIdentitySuppressed,
  normalizeSuppressionEmail,
  type SuppressionCheck,
} from "@egghead/core/erasure-suppression";
import {
  carryProblem,
  type CarryProblem,
  type CarryRefusal,
} from "../apps/web/src/access/bare-pro-carry";
import {
  BARE_PRO_ACTIVE_SOURCE_TYPE,
  proHoldersSignedIn,
  resolveIdentities,
  type CbSnapshot,
  type DeltaPlan,
  type RailsAccessExport,
} from "../apps/web/src/access/rails-access-delta";
import { usersWithAllAccess } from "../apps/web/src/access/rails-access-shadow";

/** Rails says Pro, they signed in lately, and nothing gives them access after this plan. */
export interface ActiveWithoutAccess {
  readonly railsUserId: string;
  readonly lastSignInOn: string | null;
  /** Their plans in the export, whatever state those are in. */
  readonly railsAccountSubscriptionIds: readonly string[];
}

type Snapshot = Pick<CbSnapshot, "users" | "entitlements">;

/** The carried grant itself, on that user. */
function carriedRow(row: Snapshot["entitlements"][number], given: ReadonlySet<string>) {
  return row.sourceType === BARE_PRO_ACTIVE_SOURCE_TYPE && given.has(row.sourceId);
}

/**
 * Everybody on `--carry-bare-pro` who can't be carried: what the plan refused,
 * and what only shows once it is applied. The grant they got doesn't count as
 * other access, so a run after the apply finds the same.
 */
export function carryProblems(
  plan: Pick<DeltaPlan, "carry" | "identities">,
  after: CbSnapshot,
  nowMs: number,
): CarryProblem[] {
  const { given, problems } = plan.carry;
  if (given.size === 0) return [...problems];
  // Somebody the plan holds has no identity in it, but maybe a linked user.
  const linked = new Map(after.users.map((user) => [user.legacyRailsUserId, user.id] as const));
  const people = [...given].map((railsUserId) => {
    const outcome = plan.identities.get(railsUserId);
    const unresolved = outcome?.kind === "unresolved";
    const userId = unresolved ? null : (outcome?.userId ?? linked.get(railsUserId) ?? null);
    return { railsUserId, userId, unresolved };
  });
  const userIds = people.flatMap(({ userId }) => (userId === null ? [] : [userId]));
  const access = (own: boolean) =>
    usersWithAllAccess(
      {
        ...after,
        entitlements: after.entitlements.filter((row) => carriedRow(row, given) === own),
      },
      userIds,
      nowMs,
    );
  const byCarry = access(true);
  const byOther = access(false);
  const reasonFor = (person: (typeof people)[number]): CarryRefusal | null => {
    if (person.unresolved) return "identity_unresolved";
    if (person.userId !== null && byOther.has(person.userId)) return "has_other_access";
    return person.userId !== null && byCarry.has(person.userId) ? null : "not_given";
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
 * Everybody on the list whose address was erased or is suppressed: the one in
 * Rails, or the one of their CourseBuilder user. Null: there is no key to check with.
 */
export async function carrySuppressed(
  railsExport: Pick<RailsAccessExport, "users">,
  plan: Pick<DeltaPlan, "carry" | "identities">,
  snapshot: Snapshot,
  check: SuppressionCheck | null,
): Promise<CarryProblem[]> {
  const listed = new Set(plan.carry.listed);
  if (listed.size === 0) return [];
  if (check === null) return [...listed].map((id) => carryProblem(id, "suppression_not_checked"));
  const found = await Promise.all(
    railsExport.users
      .filter((user) => listed.has(user.railsUserId))
      .map(async (user) => {
        const outcome = plan.identities.get(user.railsUserId);
        const userId =
          outcome === undefined || outcome.kind === "unresolved" ? null : outcome.userId;
        const accounts = snapshot.users.filter(
          (account) => account.legacyRailsUserId === user.railsUserId || account.id === userId,
        );
        const emails = [user.email]
          .concat(accounts.map((account) => account.email))
          .filter(
            (email): email is string => email !== null && normalizeSuppressionEmail(email) !== "",
          );
        const erased =
          emails.some((email) => isErasureSentinelUser(email)) ||
          accounts.some((account) => isErasureSentinelUser(account)) ||
          (emails.length > 0 &&
            (await isImportIdentitySuppressed({
              identities: emails.map((email) => ({ email })),
              check,
            })));
        return erased ? [carryProblem(user.railsUserId, "erased_or_suppressed")] : [];
      }),
  );
  return found.flat();
}

/** Somebody on the list with a plan Rails calls `past_due` or `unpaid`. */
export interface CarriedUnpaid {
  readonly railsUserId: string;
  readonly plans: readonly {
    readonly railsAccountSubscriptionId: string;
    readonly status: string;
  }[];
}

/**
 * Everybody on `--carry-bare-pro` whose plan Rails still wants money for, however
 * old it is. Not a refusal in itself: whoever approves the list has to see it.
 */
export function carriedUnpaid(
  railsExport: Pick<RailsAccessExport, "subscriptions">,
  listed: readonly string[],
): CarriedUnpaid[] {
  const unpaid = railsExport.subscriptions.filter(
    (sub) => sub.status === "past_due" || sub.status === "unpaid",
  );
  return listed.flatMap((railsUserId) => {
    const plans = unpaid
      .filter((sub) => sub.members.some((member) => member.railsUserId === railsUserId))
      .map(({ railsAccountSubscriptionId, status }) => ({ railsAccountSubscriptionId, status }));
    return plans.length > 0 ? [{ railsUserId, plans }] : [];
  });
}

/**
 * Pro holders who signed in within the window, aren't on `--carry-bare-pro`, and
 * have no live grant of any kind once this plan is applied. It looks at everybody
 * in the export, also those the plan leaves out, and matches them to a
 * CourseBuilder user by Rails id or by email.
 */
export function activeWithoutAccess(
  railsExport: RailsAccessExport,
  listed: readonly string[],
  after: CbSnapshot,
  nowMs: number,
  activeDays?: number,
): ActiveWithoutAccess[] {
  const onList = new Set(listed);
  const active = new Set(
    [...proHoldersSignedIn(railsExport.proHolders, nowMs, activeDays)].flatMap(([id, lately]) =>
      lately && !onList.has(id) ? [id] : [],
    ),
  );
  const accounts = new Map<string, Set<string>>();
  const add = (railsUserId: string, userId: string) => {
    if (!active.has(railsUserId)) return;
    accounts.set(railsUserId, (accounts.get(railsUserId) ?? new Set<string>()).add(userId));
  };
  for (const user of after.users) {
    if (user.legacyRailsUserId !== null) add(user.legacyRailsUserId, user.id);
  }
  for (const [railsUserId, outcome] of resolveIdentities(railsExport, after)) {
    if (outcome.kind !== "unresolved") add(railsUserId, outcome.userId);
  }
  const served = usersWithAllAccess(
    after,
    [...accounts.values()].flatMap((userIds) => Array.from(userIds)),
    nowMs,
  );
  const without = new Set(
    [...active].filter((id) => ![...(accounts.get(id) ?? [])].some((userId) => served.has(userId))),
  );
  const plans = new Map<string, string[]>();
  for (const sub of railsExport.subscriptions) {
    for (const railsUserId of new Set(sub.members.map((member) => member.railsUserId))) {
      if (!without.has(railsUserId)) continue;
      plans.set(railsUserId, [...(plans.get(railsUserId) ?? []), sub.railsAccountSubscriptionId]);
    }
  }
  const signIn = new Map(
    railsExport.proHolders.map((holder) => [holder.railsUserId, holder.lastSignInOn]),
  );
  return [...without]
    .toSorted((a, b) => Number(a) - Number(b))
    .map((railsUserId) => ({
      railsUserId,
      lastSignInOn: signIn.get(railsUserId) ?? null,
      railsAccountSubscriptionIds: (plans.get(railsUserId) ?? []).toSorted(),
    }));
}
