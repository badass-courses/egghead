// The list for `--carry-bare-pro`: people Rails still gives Pro although nothing
// in the export grants them, checked one by one by a person. Each gets the same
// `rails_bare_pro_active` grant as a recently active bare `pro` holder. The
// import trusts nothing on the list: it checks each name itself.
//
// Pure: no database and no clock of its own.

import type { RailsSubscription } from "./rails-access-delta";

export type CarryRefusal =
  /** The export has no such user. */
  | "not_in_export"
  /** Grant lines without a user line: the account was deleted in Rails. */
  | "deleted_in_rails"
  /** Rails doesn't hold the `pro` role for them. */
  | "not_pro_in_rails"
  /** Never signed in, or longer ago than `--bare-pro-active-days`. */
  | "not_signed_in_lately"
  /** A plan of theirs is mapped or on the exhausted list, and Rails doesn't show it as over and settled. */
  | "plan_not_over"
  /** The import can't match or make their CourseBuilder user. */
  | "identity_unresolved"
  /** Their address was erased, or is suppressed. */
  | "erased_or_suppressed"
  /** The suppression key isn't set, so nobody's address can be checked. */
  | "suppression_not_checked"
  /** Something else gives them access after this plan. */
  | "has_other_access"
  /** They would not have the grant after this plan. */
  | "not_given";

/** Why one person on the list can't be carried. Any of these fails the gate. */
export interface CarryProblem {
  readonly railsUserId: string;
  readonly reason: CarryRefusal;
  /** The plans behind `plan_not_over`. */
  readonly railsAccountSubscriptionIds: readonly string[];
}

export interface CarryCheck {
  /** Everybody on the list, sorted. */
  readonly listed: readonly string[];
  /** The ones this import gives the grant. */
  readonly given: ReadonlySet<string>;
  readonly problems: readonly CarryProblem[];
}

export function carryProblem(
  railsUserId: string,
  reason: CarryRefusal,
  railsAccountSubscriptionIds: readonly string[] = [],
): CarryProblem {
  return { railsUserId, reason, railsAccountSubscriptionIds };
}

/** One Rails user id per line. Anything else is refused, so a list can't be read half. */
export function parseCarryBarePro(text: string): string[] {
  const lines = text.replace(/\n$/, "").split("\n");
  const wrong = lines.findIndex((line) => !/^[1-9]\d*$/.test(line));
  if (wrong !== -1) {
    throw new Error(`--carry-bare-pro line ${wrong + 1}: expected one Rails user id and no more`);
  }
  if (new Set(lines).size !== lines.length) {
    throw new Error("--carry-bare-pro names somebody twice");
  }
  return lines;
}

/**
 * Rails shows this plan as over and settled: active, with its period behind it,
 * and no grant of the plan is open. A missing date or an open retry says nothing
 * of the kind, and neither does a plan the export doesn't have.
 */
export function planIsOver(
  sub: Pick<RailsSubscription, "status"> | undefined,
  endMs: number,
  hasOpenGrant: boolean,
  nowMs: number,
): boolean {
  return sub?.status === "active" && endMs <= nowMs && !hasOpenGrant;
}

/** What the export and CourseBuilder's plans say about each name, before anything is planned. */
export function checkCarried(input: {
  readonly listed: ReadonlySet<string>;
  readonly userIds: ReadonlySet<string>;
  readonly orphanIds: ReadonlySet<string>;
  /** Every `pro` holder, and whether they signed in within the window. */
  readonly signedInLately: ReadonlyMap<string, boolean>;
  /** The plans of this person that aren't over, among those Rails doesn't decide alone. */
  readonly runningPlans: (railsUserId: string) => readonly string[];
}): CarryCheck {
  const problemOf = (id: string): CarryProblem | null => {
    if (input.orphanIds.has(id)) return carryProblem(id, "deleted_in_rails");
    if (!input.userIds.has(id)) return carryProblem(id, "not_in_export");
    const lately = input.signedInLately.get(id);
    if (lately === undefined) return carryProblem(id, "not_pro_in_rails");
    if (!lately) return carryProblem(id, "not_signed_in_lately");
    const plans = input.runningPlans(id);
    return plans.length > 0 ? carryProblem(id, "plan_not_over", plans) : null;
  };
  const listed = [...input.listed].toSorted((a, b) => Number(a) - Number(b));
  const problems = listed.flatMap((id) => problemOf(id) ?? []);
  const refused = new Set(problems.map((problem) => problem.railsUserId));
  return { listed, given: new Set(listed.filter((id) => !refused.has(id))), problems };
}
