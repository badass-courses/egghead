// The list for `--carry-bare-pro`: people Rails still gives Pro although nothing
// in the export grants them, checked one by one by a person. Each gets the same
// `rails_bare_pro_active` grant as a recently active bare `pro` holder. The
// import trusts nothing on the list: it checks each name itself. What it can't
// see is whether a plan is over at Stripe, so the list names the plans that person
// checked are over: `canceled` there, or a stand-in with a made-up number that
// never was at Stripe.
//
// Pure: no database and no clock of its own.

/**
 * How long ago the period of a plan nobody looked up must have ended. Rails can
 * still call a plan `active` while Stripe tries a failed renewal again, which
 * takes a few weeks, so this leaves room to spare.
 */
export const PLAN_OVER_DAYS = 60;

/** Rails user id to the plans of theirs a person saw are over: see the top of this file. */
export type CarryList = ReadonlyMap<string, readonly string[]>;

export type CarryRefusal =
  /** The export has no such user. */
  | "not_in_export"
  /** Grant lines without a user line: the account was deleted in Rails. */
  | "deleted_in_rails"
  /** Rails doesn't hold the `pro` role for them. */
  | "not_pro_in_rails"
  /** Never signed in, or longer ago than `--bare-pro-active-days`. */
  | "not_signed_in_lately"
  /** A plan of theirs isn't over, or nobody looked it up and that isn't plain. */
  | "plan_not_over"
  /** The list names a plan that is somebody else's. */
  | "plan_not_theirs"
  /** The import can't match or make their CourseBuilder user. */
  | "identity_unresolved"
  /** An address of theirs is on the block list, or was erased here. */
  | "erased_or_suppressed"
  /** `pnpm old-team:member` changed them, so the import leaves them alone. */
  | "changed_by_hand"
  /** Something else gives them access after this plan. */
  | "has_other_access"
  /** They would not have the grant after this plan. */
  | "not_given";

/** Why one person on the list can't be carried. Any of these fails the gate. */
export interface CarryProblem {
  readonly railsUserId: string;
  readonly reason: CarryRefusal;
  /** The plans behind `plan_not_over` and `plan_not_theirs`. */
  readonly railsAccountSubscriptionIds: readonly string[];
}

export interface CarryCheck {
  /** Everybody on the list, sorted. */
  readonly listed: readonly string[];
  /** The ones who pass here, so this import gives them the grant. */
  readonly given: ReadonlySet<string>;
  /** Every reason found here for each of the others. */
  readonly problems: readonly CarryProblem[];
  /** The ones who pass every check here but the sign-in, given or not. */
  readonly notSignedIn: readonly string[];
  /** Named plans that neither the export nor any grant knows. They open nothing. */
  readonly unknownPlans: readonly string[];
}

/** What the export and CourseBuilder's grants know about one person's plans. */
export interface CarryPlans {
  /** Theirs, and not over. */
  readonly running: readonly string[];
  /** Named for them, but somebody else's. */
  readonly notTheirs: readonly string[];
  /** Named for them, and known nowhere. */
  readonly unknown: readonly string[];
}

export function carryProblem(
  railsUserId: string,
  reason: CarryRefusal,
  railsAccountSubscriptionIds: readonly string[] = [],
): CarryProblem {
  return { railsUserId, reason, railsAccountSubscriptionIds };
}

/**
 * One person per line: `<rails user id>[ <rails plan id>...]`. Anything else is
 * refused, so a list can't be read half.
 */
export function parseCarryBarePro(text: string): CarryList {
  const lines = text.replace(/\n$/, "").split("\n");
  const wrong = lines.findIndex((line) => !/^[1-9]\d*(?: [1-9]\d*)*$/.test(line));
  if (wrong !== -1) {
    throw new Error(
      `--carry-bare-pro line ${wrong + 1}: expected a Rails user id, then the ids of their plans that a person checked are over (canceled at Stripe, or a stand-in; see access-delta.md), with single spaces`,
    );
  }
  const people = lines.map((line) => {
    const [railsUserId = "", ...planIds] = line.split(" ");
    return [railsUserId, planIds] as const;
  });
  const twice = people.findIndex(([, planIds]) => new Set(planIds).size !== planIds.length);
  if (twice !== -1) throw new Error(`--carry-bare-pro line ${twice + 1} names a plan twice`);
  const list = new Map(people);
  if (list.size !== lines.length) throw new Error("--carry-bare-pro names somebody twice");
  return list;
}

/**
 * Whether a plan is behind them for good. An open grant of it, a renewal Stripe
 * gave up on, or a period Rails has as running, says no whatever the list says.
 * Otherwise a person checked that it is over, at Stripe or as a stand-in, or it is
 * Rails' own to date and its period ended long ago.
 */
export function planIsOver(
  plan: {
    readonly seenCanceled: boolean;
    /** Null: the export doesn't have the plan. */
    readonly railsStatus: string | null;
    readonly endMs: number;
    readonly hasOpenGrant: boolean;
    /** The grant writer has this plan, so Rails' date doesn't decide. */
    readonly mapped: boolean;
    readonly exhausted: boolean;
  },
  nowMs: number,
): boolean {
  const isRunning = plan.railsStatus === "active" || plan.railsStatus === "trialing";
  if (plan.hasOpenGrant || plan.exhausted || (isRunning && plan.endMs > nowMs)) return false;
  if (plan.seenCanceled) return true;
  return (
    plan.railsStatus === "active" &&
    !plan.mapped &&
    plan.endMs < nowMs - PLAN_OVER_DAYS * 86_400_000
  );
}

/** What the export and CourseBuilder's plans say about each name, before anything is planned. */
export function checkCarried(input: {
  readonly listed: Iterable<string>;
  readonly userIds: ReadonlySet<string>;
  readonly orphanIds: ReadonlySet<string>;
  readonly blockedIds: ReadonlySet<string>;
  readonly changedByHandIds: ReadonlySet<string>;
  /** Every `pro` holder, and whether they signed in within the window. */
  readonly signedInLately: ReadonlyMap<string, boolean>;
  readonly plansOf: (railsUserId: string) => CarryPlans;
  /** Someone said yes to the people whose only problem is the sign-in. */
  readonly giveNotSignedIn: boolean;
}): CarryCheck {
  const problemsOf = (id: string): readonly CarryProblem[] => {
    if (input.orphanIds.has(id)) return [carryProblem(id, "deleted_in_rails")];
    if (!input.userIds.has(id)) return [carryProblem(id, "not_in_export")];
    if (input.blockedIds.has(id)) return [carryProblem(id, "erased_or_suppressed")];
    if (input.changedByHandIds.has(id)) return [carryProblem(id, "changed_by_hand")];
    const lately = input.signedInLately.get(id);
    if (lately === undefined) return [carryProblem(id, "not_pro_in_rails")];
    const { running, notTheirs } = input.plansOf(id);
    return [
      ...(lately ? [] : [carryProblem(id, "not_signed_in_lately")]),
      ...(running.length > 0 ? [carryProblem(id, "plan_not_over", running)] : []),
      ...(notTheirs.length > 0 ? [carryProblem(id, "plan_not_theirs", notTheirs)] : []),
    ];
  };
  const listed = [...input.listed].toSorted((a, b) => Number(a) - Number(b));
  const found = listed.map((id) => ({ id, problems: problemsOf(id) }));
  const notSignedIn = found.flatMap(({ id, problems: [first, ...others] }) =>
    first?.reason === "not_signed_in_lately" && others.length === 0 ? [id] : [],
  );
  const opened = new Set(input.giveNotSignedIn ? notSignedIn : []);
  const problems = found.flatMap((person) => (opened.has(person.id) ? [] : person.problems));
  const refused = new Set(problems.map((problem) => problem.railsUserId));
  return {
    listed,
    given: new Set(listed.filter((id) => !refused.has(id))),
    problems,
    notSignedIn,
    unknownPlans: [...new Set(listed.flatMap((id) => input.plansOf(id).unknown))].toSorted(),
  };
}
