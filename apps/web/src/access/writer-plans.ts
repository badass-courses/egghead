// Whose date wins. The grant writer hears about a mapped plan from Stripe
// directly; the import reads Rails, which can be a renewal behind. So for a plan
// with a `GrantSubscriptionMap` row the writer's date stands, and the import only
// lists what Rails says differently. A plan whose renewal Stripe gave up on (the
// exhausted list) never gets a new grant or a later end, mapped or not.
//
// Pure: no database and no clock of its own.

import type {
  CbEntitlement,
  ExpectedEntitlement,
  JsonRecord,
  RailsSubscription,
} from "./rails-access-delta";

/**
 * A person's ruling on one plan, after checking it in Stripe: `rails` takes
 * Rails' answer, even an earlier end or a close; `writer` leaves the plan as the
 * grant writer has it and accepts that somebody has no access.
 */
export type PlanRuling = "rails" | "writer";

export interface WriterPlanOptions {
  /** Rails account subscription ids whose renewal Stripe gave up on. */
  readonly exhausted: ReadonlySet<string>;
  readonly rulings: ReadonlyMap<string, PlanRuling>;
}

export const NO_WRITER_PLAN_OPTIONS: WriterPlanOptions = {
  exhausted: new Set(),
  rulings: new Map(),
};

type PlanRow = Pick<
  CbEntitlement,
  "id" | "sourceType" | "sourceId" | "expiresAt" | "deletedAt" | "userId" | "organizationId"
> & { readonly metadata: JsonRecord };

export interface WriterPlans {
  readonly mapped: ReadonlySet<string>;
  readonly exhausted: ReadonlySet<string>;
  readonly rulings: ReadonlyMap<string, PlanRuling>;
  /** The writer's date wins: mapped, and nobody ruled for Rails. */
  readonly writerWins: (planId: string) => boolean;
  /** Rails' date alone doesn't decide this plan. */
  readonly special: (planId: string) => boolean;
  /** The row is not deleted and hasn't ended. */
  readonly isOpen: (row: Pick<PlanRow, "deletedAt" | "expiresAt"> | undefined) => boolean;
  /** The latest end among a plan's open grants. Null: none open, or none with an end. */
  readonly planEnd: (planId: string) => string | null;
  /** Rulings for plans that are neither mapped nor exhausted: a typo or an old name. */
  readonly unusedRulings: readonly string[];
}

export function writerPlans(
  rows: readonly PlanRow[],
  sourceType: string,
  mappedSourceIds: readonly string[],
  options: WriterPlanOptions,
  nowMs: number,
): WriterPlans {
  const mapped = new Set(mappedSourceIds);
  const { exhausted, rulings } = options;
  const isOpen: WriterPlans["isOpen"] = (row) =>
    row !== undefined &&
    row.deletedAt === null &&
    (row.expiresAt === null || Date.parse(row.expiresAt) > nowMs);
  const ends = new Map<string, string>();
  for (const row of rows) {
    if (row.sourceType !== sourceType || row.expiresAt === null || !isOpen(row)) continue;
    const before = ends.get(row.sourceId);
    if (before === undefined || Date.parse(row.expiresAt) > Date.parse(before)) {
      ends.set(row.sourceId, row.expiresAt);
    }
  }
  return {
    mapped,
    exhausted,
    rulings,
    isOpen,
    writerWins: (planId) => mapped.has(planId) && rulings.get(planId) !== "rails",
    special: (planId) => mapped.has(planId) || exhausted.has(planId),
    planEnd: (planId) => ends.get(planId) ?? null,
    unusedRulings: [...rulings.keys()]
      .filter((planId) => !mapped.has(planId) && !exhausted.has(planId))
      .toSorted(),
  };
}

export type PlanDifferenceOutcome =
  /** Rails has another date. The open grant keeps its own. */
  | "grant_date_kept"
  /** Rails' period is over, or it stopped paying. The open grant stays. */
  | "open_past_rails_period"
  /** The export doesn't have this plan. The open grant stays. */
  | "open_not_in_export"
  /** A missing or ended grant got the date of the same plan's open grant. */
  | "given_plan_date"
  /** Rails would give this grant, and no grant of the plan is open: not given. */
  | "not_given";

/** One grant the import leaves differently from what Rails says. */
export interface PlanDifference {
  readonly railsAccountSubscriptionId: string;
  readonly entitlementId: string;
  readonly outcome: PlanDifferenceOutcome;
  /** Stripe gave up on this plan's renewal. */
  readonly exhausted: boolean;
  /** Null when the export doesn't have the plan. */
  readonly railsStatus: string | null;
  readonly railsEndsAt: string | null;
  /** The grant's end after this plan. Null: no grant, or one without an end. */
  readonly grantEndsAt: string | null;
}

export interface WriterDatesInput {
  /** What Rails alone would give. */
  readonly entitlements: ReadonlyMap<string, ExpectedEntitlement>;
  /** The team's own row of each plan Rails doesn't show as paid. */
  readonly unpaidTeamIds: ReadonlySet<string>;
  /** The person still has a seat on a plan Rails doesn't show as paid, maybe under another id. */
  readonly seatedUnpaid: (row: CbEntitlement) => boolean;
  /** The export's plans that have an account. */
  readonly subscriptions: ReadonlyMap<string, Pick<RailsSubscription, "status">>;
  /** Rails' own period end per plan, as ISO. */
  readonly railsEnd: (planId: string) => string | null;
  readonly rows: readonly CbEntitlement[];
  readonly sourceType: string;
  readonly plans: WriterPlans;
  /** Rows other rules decide: teams CourseBuilder owns, and accounts deleted in Rails. */
  readonly decidedElsewhere: (row: CbEntitlement | ExpectedEntitlement) => boolean;
}

export interface WriterDates {
  /** What to give, with the writer's dates in. */
  readonly entitlements: Map<string, ExpectedEntitlement>;
  /** Grants Rails would give that are not given. */
  readonly notGiven: readonly ExpectedEntitlement[];
  /** Grants to give with the end of the plan's open grants, by row id. */
  readonly planDated: ReadonlySet<string>;
  /** Grants that aren't given, or that end before Rails says they do: Rails' version of each. */
  readonly lessThanRails: readonly ExpectedEntitlement[];
  /** Rows Rails no longer backs that stay, and whether they still give access. */
  readonly kept: ReadonlyMap<string, "open" | "ended">;
  readonly differences: readonly PlanDifference[];
}

function sameMoment(a: string | null, b: string | null) {
  return a === b || (a !== null && b !== null && Date.parse(a) === Date.parse(b));
}

function withEnd(row: ExpectedEntitlement, end: string | null, periodEnd: unknown) {
  return Object.assign({}, row, {
    expiresAt: end,
    metadata: Object.assign({}, row.metadata, { currentPeriodEnd: periodEnd }),
  });
}

/** One person on one plan, whatever the id of their seat. */
function personOn(row: Pick<CbEntitlement, "sourceId" | "metadata">): string {
  return JSON.stringify([row.sourceId, row.metadata["railsUserId"]]);
}

/** Put the writer's dates into what Rails would give, and keep what only the writer may close. */
export function writerDates(input: WriterDatesInput): WriterDates {
  const { plans, rows, sourceType } = input;
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const entitlements = new Map(input.entitlements);
  const notGiven: ExpectedEntitlement[] = [];
  const planDated = new Set<string>();
  const lessThanRails: ExpectedEntitlement[] = [];
  const noteEarlier = (row: ExpectedEntitlement, end: string | null) => {
    if (end !== null && (row.expiresAt === null || Date.parse(end) < Date.parse(row.expiresAt)))
      lessThanRails.push(row);
  };
  const kept = new Map<string, "open" | "ended">();
  const differences: PlanDifference[] = [];
  const differs = (
    planId: string,
    entitlementId: string,
    outcome: PlanDifferenceOutcome,
    grantEndsAt: string | null,
  ) =>
    differences.push({
      railsAccountSubscriptionId: planId,
      entitlementId,
      outcome,
      exhausted: plans.exhausted.has(planId),
      railsStatus: input.subscriptions.get(planId)?.status ?? null,
      railsEndsAt: input.railsEnd(planId),
      grantEndsAt,
    });

  for (const row of input.entitlements.values()) {
    const planId = row.sourceId;
    if (row.sourceType !== sourceType || !plans.special(planId)) continue;
    const existing = rowById.get(row.id);
    if (input.decidedElsewhere(row) || (existing !== undefined && input.decidedElsewhere(existing)))
      continue;
    const exhausted = plans.exhausted.has(planId);
    const railsWins = plans.rulings.get(planId) === "rails";
    // Ruled for Rails, and Stripe is still collecting or paid: Rails' answer as it is.
    if (railsWins && !exhausted) continue;
    if (existing !== undefined && plans.isOpen(existing)) {
      const railsIsEarlier =
        row.expiresAt !== null &&
        (existing.expiresAt === null || Date.parse(row.expiresAt) < Date.parse(existing.expiresAt));
      // Exhausted and ruled for Rails: an earlier end counts, a later one never does.
      if (railsWins && railsIsEarlier) continue;
      if (sameMoment(row.expiresAt, existing.expiresAt)) continue;
      entitlements.set(
        row.id,
        withEnd(row, existing.expiresAt, existing.metadata["currentPeriodEnd"] ?? null),
      );
      noteEarlier(row, existing.expiresAt);
      differs(planId, row.id, "grant_date_kept", existing.expiresAt);
      continue;
    }
    const end = exhausted ? null : plans.planEnd(planId);
    if (end === null) {
      entitlements.delete(row.id);
      notGiven.push(row);
      lessThanRails.push(row);
      if (existing?.deletedAt === null) kept.set(row.id, "ended");
      differs(planId, row.id, "not_given", null);
      continue;
    }
    planDated.add(row.id);
    if (sameMoment(row.expiresAt, end)) continue;
    entitlements.set(row.id, withEnd(row, end, end));
    noteEarlier(row, end);
    differs(planId, row.id, "given_plan_date", end);
  }

  // Their seat has a row that isn't given. One under an older seat id stays then.
  const withoutGrant = new Set(notGiven.filter((row) => row.userId !== null).map(personOn));
  for (const row of rows) {
    const planId = row.sourceId;
    if (
      row.sourceType !== sourceType ||
      row.deletedAt !== null ||
      !plans.mapped.has(planId) ||
      input.entitlements.has(row.id) ||
      input.decidedElsewhere(row)
    )
      continue;
    const inExport = input.subscriptions.has(planId);
    // In the export and paid, or the person's seat is gone: Rails decides who sits in a team.
    const seated =
      input.unpaidTeamIds.has(row.id) ||
      input.seatedUnpaid(row) ||
      (row.userId !== null && withoutGrant.has(personOn(row)));
    if (inExport && !seated) continue;
    if (!plans.isOpen(row)) {
      // Never delete it: the writer can only move the end of a row that is there.
      kept.set(row.id, "ended");
      continue;
    }
    if (!plans.writerWins(planId)) continue;
    kept.set(row.id, "open");
    differs(
      planId,
      row.id,
      inExport ? "open_past_rails_period" : "open_not_in_export",
      row.expiresAt,
    );
  }
  return {
    entitlements,
    notGiven,
    planDated,
    lessThanRails,
    kept,
    differences: differences.toSorted(
      (a, b) =>
        Number(a.railsAccountSubscriptionId) - Number(b.railsAccountSubscriptionId) ||
        (a.entitlementId < b.entitlementId ? -1 : a.entitlementId > b.entitlementId ? 1 : 0),
    ),
  };
}
