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
  emailKeyFor,
  latestProHolders,
  normalizeEmail,
  proHoldersSignedIn,
  type CbSnapshot,
  type DeltaPlan,
  type RailsAccessExport,
} from "../apps/web/src/access/rails-access-delta";
import { usersWithAllAccess } from "../apps/web/src/access/rails-access-shadow";

/**
 * Rails says Pro, they signed in lately, and nothing gives them access after this
 * plan, or not on every account they could sign in with.
 */
export interface ActiveWithoutAccess {
  readonly railsUserId: string;
  readonly lastSignInOn: string | null;
  /** Their CourseBuilder accounts, and how many of those have access. */
  readonly accounts: number;
  readonly accountsWithAccess: number;
  /** Their plans in the export, whatever state those are in. */
  readonly railsAccountSubscriptionIds: readonly string[];
}

type Snapshot = Pick<CbSnapshot, "users" | "entitlements" | "exportEmailKeys">;

/** The carried grant itself, on that user. */
function carriedRow(row: Snapshot["entitlements"][number], given: ReadonlySet<string>) {
  return row.sourceType === BARE_PRO_ACTIVE_SOURCE_TYPE && given.has(row.sourceId);
}

function push(index: Map<string, string[]>, key: string, userId: string) {
  index.set(key, [...(index.get(key) ?? []), userId]);
}

/**
 * Every CourseBuilder account of these people: by Rails id, and by the address
 * Rails has for them. Usually one. When there are two, they may sign in with either.
 */
function accountsOf(
  railsExport: Pick<RailsAccessExport, "users">,
  snapshot: Pick<CbSnapshot, "users" | "exportEmailKeys">,
  railsUserIds: ReadonlySet<string>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const keyFor = emailKeyFor(snapshot);
  const byRailsId = new Map<string, string[]>();
  const byEmail = new Map<string, string[]>();
  for (const user of snapshot.users) {
    if (user.legacyRailsUserId !== null) push(byRailsId, user.legacyRailsUserId, user.id);
    const keys = new Set([user.email, ...user.matchedExportEmails].map((email) => keyFor(email)));
    for (const key of keys) push(byEmail, key, user.id);
  }
  const emails = new Map(railsExport.users.map((user) => [user.railsUserId, user.email]));
  return new Map(
    [...railsUserIds].map((id) => {
      const email = normalizeEmail(emails.get(id));
      const matched = email === "" ? [] : (byEmail.get(keyFor(email)) ?? []);
      return [id, new Set([...(byRailsId.get(id) ?? []), ...matched])];
    }),
  );
}

/** Which people have the carried grant, live, on an account of theirs. */
export function carriedWithGrant(
  railsExport: Pick<RailsAccessExport, "users">,
  plan: Pick<DeltaPlan, "carry">,
  after: CbSnapshot,
  nowMs: number,
): string[] {
  return carriedAccess(railsExport, plan.carry.given, after, nowMs).flatMap((person) =>
    person.byCarry ? [person.railsUserId] : [],
  );
}

function carriedAccess(
  railsExport: Pick<RailsAccessExport, "users">,
  given: ReadonlySet<string>,
  after: CbSnapshot,
  nowMs: number,
) {
  if (given.size === 0) return [];
  const accounts = accountsOf(railsExport, after, given);
  const userIds = [...accounts.values()].flatMap((ids) => Array.from(ids));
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
  return [...accounts].map(([railsUserId, ids]) => ({
    railsUserId,
    byCarry: [...ids].some((id) => byCarry.has(id)),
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
  const reasonFor = (person: ReturnType<typeof carriedAccess>[number]): CarryRefusal | null => {
    if (plan.identities.get(person.railsUserId)?.kind === "unresolved")
      return "identity_unresolved";
    if (person.byOther) return "has_other_access";
    return person.byCarry ? null : "not_given";
  };
  return [
    ...problems,
    ...carriedAccess(railsExport, given, after, nowMs).flatMap((person) => {
      const reason = reasonFor(person);
      return reason === null ? [] : [carryProblem(person.railsUserId, reason)];
    }),
  ];
}

/**
 * Everybody on the list whose address was erased or is suppressed: the one in
 * Rails, or the one of any CourseBuilder account of theirs. Without a key, or
 * without a single address, there is nothing to check, so they don't pass.
 */
export async function carrySuppressed(
  railsExport: Pick<RailsAccessExport, "users">,
  plan: Pick<DeltaPlan, "carry">,
  snapshot: Snapshot,
  check: SuppressionCheck | null,
): Promise<CarryProblem[]> {
  const listed = new Set(plan.carry.listed);
  if (listed.size === 0) return [];
  if (check === null) return [...listed].map((id) => carryProblem(id, "suppression_not_checked"));
  const userIdsOf = accountsOf(railsExport, snapshot, listed);
  const found = await Promise.all(
    railsExport.users
      .filter((user) => listed.has(user.railsUserId))
      .map(async (user) => {
        const userIds = userIdsOf.get(user.railsUserId);
        const accounts = snapshot.users.filter((account) => userIds?.has(account.id) === true);
        const emails = [user.email]
          .concat(accounts.map((account) => account.email))
          .filter(
            (email): email is string => email !== null && normalizeSuppressionEmail(email) !== "",
          );
        if (emails.length === 0) {
          return [carryProblem(user.railsUserId, "suppression_not_checked")];
        }
        const erased =
          emails.some((email) => isErasureSentinelUser(email)) ||
          accounts.some((account) => isErasureSentinelUser(account)) ||
          (await isImportIdentitySuppressed({
            identities: emails.map((email) => ({ email })),
            check,
          }));
        return erased ? [carryProblem(user.railsUserId, "erased_or_suppressed")] : [];
      }),
  );
  return found.flat();
}

/**
 * Pro holders who signed in within the window, aren't on `--carry-bare-pro`, and
 * have no live grant of any kind in `after`. It looks at everybody in the export,
 * also those the plan leaves out. Somebody with two accounts is named unless both
 * have access.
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
  const accounts = accountsOf(railsExport, after, active);
  const served = usersWithAllAccess(
    after,
    [...accounts.values()].flatMap((userIds) => Array.from(userIds)),
    nowMs,
  );
  const reach = (railsUserId: string) => {
    const userIds = [...(accounts.get(railsUserId) ?? [])];
    return {
      accounts: userIds.length,
      accountsWithAccess: userIds.filter((userId) => served.has(userId)).length,
    };
  };
  const without = new Set(
    [...active].filter((railsUserId) => {
      const { accounts: all, accountsWithAccess } = reach(railsUserId);
      return accountsWithAccess === 0 || accountsWithAccess < all;
    }),
  );
  const plans = new Map<string, string[]>();
  for (const sub of railsExport.subscriptions) {
    for (const railsUserId of new Set(sub.members.map((member) => member.railsUserId))) {
      if (!without.has(railsUserId)) continue;
      plans.set(railsUserId, [...(plans.get(railsUserId) ?? []), sub.railsAccountSubscriptionId]);
    }
  }
  const signIn = new Map(
    latestProHolders(railsExport.proHolders).map((holder) => [
      holder.railsUserId,
      holder.lastSignInOn,
    ]),
  );
  return [...without]
    .toSorted((a, b) => Number(a) - Number(b))
    .map((railsUserId) => {
      const { accounts: all, accountsWithAccess } = reach(railsUserId);
      return {
        railsUserId,
        lastSignInOn: signIn.get(railsUserId) ?? null,
        accounts: all,
        accountsWithAccess,
        railsAccountSubscriptionIds: (plans.get(railsUserId) ?? []).toSorted(),
      };
    });
}
