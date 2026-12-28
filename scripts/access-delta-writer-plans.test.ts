// The grant writer's date wins over the import for a mapped plan, and a plan
// whose renewal Stripe gave up on never gets access back from Rails. Pure tests;
// the MySQL suite in access-delta.test.ts applies the same four cases.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  PLAN_END,
  type CbEntitlement,
  type CbSnapshot,
} from "../apps/web/src/access/rails-access-delta";
import {
  gateInputsDiff,
  parsePlan,
  serializePlan,
} from "../apps/web/src/access/rails-access-delta-plan";
import { exhaustedPlanIds } from "../apps/web/src/access/access-bridge-model";
import { mappedPlanIds } from "../apps/web/src/access/rails-access-delta-store";
import { NO_WRITER_PLAN_OPTIONS } from "../apps/web/src/access/writer-plans";
import {
  analysisForUsers,
  analyze,
  applyRefusals,
  defaultGateInputs,
  paidWithoutAccess,
} from "./access-delta-run";
import {
  at,
  DAY,
  EMPTY,
  hasPro,
  isLive,
  NOW,
  PERSON,
  railsExport,
  receipt,
  run,
  type Line,
  type Run,
} from "./access-delta-scenario.fixtures";
import { backingGrant, ids, member, subscription } from "./access-delta.fixtures";

const PLAN = "9501";
const ACCOUNT = "7501";
const SECOND = "302";
const THIRD = "303";
const HOUR = 1 / 24;
const teamRow = ids.subOrgEntitlement(PLAN, ACCOUNT);
const seatRow = (seat = "8501") => ids.seatEntitlement(PLAN, seat);

type Seat = readonly [seat: string, person: string];
const own: Seat = ["8501", PERSON];
const second: Seat = ["8502", SECOND];
const plan = (status: string, ends: string, seats: readonly Seat[] = [own]): Line =>
  subscription(
    PLAN,
    ACCOUNT,
    status,
    seats.length,
    ends,
    seats.map(([seat, person]) => member(seat, person, { member: true, owner: seat === "8501" })),
  );
/** Another person's own plan, so an export without `PLAN` still has a subscription in it. */
const elsewhere: Line = subscription("9601", "7601", "active", 1, at(40), [
  member("8601", THIRD, { member: true, owner: true }),
]);

const edit = (
  snapshot: CbSnapshot,
  change: (row: CbEntitlement) => Partial<CbEntitlement> | null,
): CbSnapshot => ({
  ...snapshot,
  entitlements: snapshot.entitlements.flatMap((row) => {
    const next = change(row);
    return next === null ? [] : [Object.assign({}, row, next)];
  }),
});
const ofPlan = (row: CbEntitlement) => row.sourceId === PLAN;

/** CourseBuilder with the plan's grants ending then. Mapped unless told otherwise. */
function written(
  expiresAt: string,
  options: { mapped?: boolean; seats?: readonly Seat[] } = {},
): CbSnapshot {
  const seats = options.seats ?? [own];
  const { after } = run([plan("active", at(30), seats)], EMPTY, {
    people: seats.map(([, person]) => person),
    pro: [],
  });
  return {
    ...edit(after, (row) => (ofPlan(row) ? { expiresAt } : {})),
    mappedSourceIds: options.mapped === false ? [] : [PLAN],
  };
}

/** The same team's own CourseBuilder grant. */
const stripeTeamRow: CbEntitlement = {
  id: "stripe_ent_fixture",
  entitlementType: "egghead_all_access_subscription",
  userId: null,
  organizationId: ids.org(ACCOUNT),
  organizationMembershipId: null,
  sourceType: "stripe_subscription",
  sourceId: "fixture",
  metadata: {},
  expiresAt: at(-1),
  deletedAt: null,
};
/** An old legacy subscription on the plan's own Stripe customer. */
const legacyOnPlan: Line = backingGrant(
  "legacy_subscription",
  "7801",
  PERSON,
  { currentPeriodEnd: at(20).slice(0, 10) },
  {
    stripeCustomerIdPresent: true,
    stripeSubscriptionIdPresent: false,
    railsAccountIds: [ACCOUNT],
    accountSubscriptionOnRecord: true,
    railsAccountSubscriptionId: null,
  },
);
const legacyRow = ids.backingEntitlement("rails_legacy_subscription", "7801", PERSON);

const giftFor = (days: number): Line =>
  backingGrant("gift", "7901", PERSON, { expiresAt: at(days) });
const getsBarePro = (result: Run) =>
  result.plan.barePro.active.some((holder) => holder.railsUserId === PERSON);

/** As the bridge writes a new member's grant: the team is in its metadata only. */
const bridged = (row: CbEntitlement): Partial<CbEntitlement> =>
  row.userId === null
    ? {}
    : {
        organizationId: null,
        metadata: { ...row.metadata, bridgeOrganizationId: row.organizationId },
      };
/** The grants the apply checks against the plan's open ones. */
const marked = (result: Run) =>
  result.plan.ops.flatMap((op) =>
    "entitlement" in op && op.reasons.includes(PLAN_END) ? [op.entitlement.id] : [],
  );
const quiet = { pro: [] };
const noSeat = (seat: string, person: string, isOwner: boolean) =>
  member(seat, person, { member: false, owner: isOwner });
const endsOf = (snapshot: CbSnapshot) =>
  snapshot.entitlements
    .filter((row) => ofPlan(row) && row.deletedAt === null)
    .map((row) => row.expiresAt);
const endOf = (snapshot: CbSnapshot, id: string) =>
  snapshot.entitlements.find((row) => row.id === id && row.deletedAt === null)?.expiresAt;
const outcomes = (result: Run) =>
  [...new Set(result.plan.writerPlans.differences.map((entry) => entry.outcome))].toSorted();
const pair = { stripeSubscriptionId: "sub_fixture1", railsAccountSubscriptionId: PLAN };
const exhaustedList = (minutes: number, pairs = [pair]) => ({
  capturedAt: new Date(NOW + minutes * 60_000).toISOString(),
  pairs,
});
const readList = (input: ReturnType<typeof exhaustedList>) =>
  exhaustedPlanIds(input, at(0), NOW, 2 * 3_600_000);
const failures = (result: Run, inputs = {}) => receipt(result, inputs).gate.failures;
const kinds = (result: Run) => result.plan.ops.map((op) => op.kind);
const alarm = (result: Run) => result.analysis.largeRevoke;

/** Nothing about the plan's dates or access moved. */
function assertUntouched(result: Run, before: CbSnapshot) {
  assert.deepEqual(endsOf(result.after), endsOf(before));
  assert.equal(alarm(result).revokes, 0);
}

void describe("a mapped plan keeps the grant writer's date", () => {
  void test("Rails is late by one renewal, the old period ends within the hour: the new date stays", () => {
    const before = written(at(366));
    const result = run([plan("active", at(HOUR))], before, quiet);
    assertUntouched(result, before);
    assert.equal(hasPro(result.after, NOW + 300 * DAY), true);
    assert.deepEqual(outcomes(result), ["grant_date_kept"]);
    assert.deepEqual(failures(result), [], "listed, and nothing to rule on");
    const [entry] = result.plan.writerPlans.differences;
    assert.equal(entry?.railsEndsAt, at(HOUR));
    assert.equal(entry.grantEndsAt, at(366));
  });

  void test("Rails is late by one renewal, the old period is over: the grant stays open", () => {
    for (const status of ["active", "past_due"]) {
      const before = written(at(366));
      const result = run([plan(status, at(-HOUR))], before, quiet);
      assertUntouched(result, before);
      assert.deepEqual(kinds(result), []);
      assert.deepEqual(outcomes(result), ["open_past_rails_period"]);
      assert.deepEqual(failures(result), []);
    }
  });

  void test("Stripe still retries and the writer capped the grant: Rails' later date doesn't move it", () => {
    const before = written(at(2));
    const result = run([plan("past_due", at(27))], before, quiet);
    assertUntouched(result, before);
    assert.equal(hasPro(result.after, NOW + 3 * DAY), false);
    assert.deepEqual(outcomes(result), ["grant_date_kept"]);
  });

  void test("Stripe gave up and the writer ended the grant: it stays ended, mapped or not", () => {
    for (const mapped of [true, false]) {
      const before = written(at(-3), { mapped });
      const result = run([plan("past_due", at(27))], before, { ...quiet, exhausted: [PLAN] });
      assertUntouched(result, before);
      assert.deepEqual(kinds(result), []);
      assert.equal(hasPro(result.after, NOW), false);
      assert.deepEqual(outcomes(result), ["not_given"]);
      const { exhausted } = receipt(result).writerPlans;
      assert.deepEqual([exhausted.grants, exhausted.plans], [2, 1]);
      assert.deepEqual(failures(result), [], "past due: nobody is waiting on a ruling");
    }
  });

  void test("without the list and the map row, that same grant would come back", () => {
    const result = run([plan("past_due", at(27))], written(at(-3), { mapped: false }), quiet);
    assert.equal(hasPro(result.after, NOW), true);
  });

  void test("a later Rails date for an active plan is listed, not taken", () => {
    const before = written(at(20));
    const result = run([plan("active", at(400))], before, quiet);
    assertUntouched(result, before);
    assert.deepEqual(outcomes(result), ["grant_date_kept"]);
  });

  void test("other repairs still land, with the writer's date", () => {
    const before = edit(written(at(366)), (row) =>
      row.id === seatRow() ? { organizationId: null, organizationMembershipId: null } : {},
    );
    const result = run([plan("active", at(HOUR))], before, quiet);
    const row = result.after.entitlements.find((entry) => entry.id === seatRow());
    assert.equal(row?.organizationId, ids.org(ACCOUNT));
    assert.equal(row.expiresAt, at(366));
    assert.deepEqual(kinds(result), ["entitlement_update"]);
  });

  void test("equal dates are no difference", () => {
    const result = run([plan("active", at(30))], written(at(30)), quiet);
    assert.deepEqual(result.plan.ops, []);
    assert.deepEqual(result.plan.writerPlans.differences, []);
  });

  void test("an unmapped plan still follows Rails, and an earlier date shows in the alarm", () => {
    const result = run([plan("active", at(HOUR))], written(at(366), { mapped: false }), quiet);
    assert.deepEqual(endsOf(result.after), [at(HOUR), at(HOUR)]);
    assert.equal(alarm(result).datesMovedEarlier, 2);
    assert.equal(alarm(result).revokes, 2);
    assert.deepEqual(outcomes(result), []);
  });
});

void describe("a missing grant on a mapped plan", () => {
  const people = [PERSON, SECOND];

  void test("a new team member gets the date of the plan's open grant", () => {
    const before = written(at(366));
    const result = run([plan("active", at(HOUR), [own, second])], before, { people, pro: [] });
    assert.equal(endOf(result.after, seatRow("8502")), at(366));
    assert.equal(hasPro(result.after, NOW + 300 * DAY, SECOND), true);
    assert.deepEqual(outcomes(result), ["given_plan_date", "grant_date_kept"]);
  });

  void test("a closed grant beside an open one gets that date too", () => {
    const before = edit(written(at(366)), (row) =>
      row.id === teamRow ? { deletedAt: at(-5) } : {},
    );
    const result = run([plan("active", at(HOUR))], before, quiet);
    assert.equal(endOf(result.after, teamRow), at(366));
  });

  void test("the latest of several open ends counts", () => {
    const before = edit(written(at(100)), (row) =>
      row.id === teamRow ? { expiresAt: at(50) } : {},
    );
    const result = run([plan("active", at(HOUR), [own, second])], before, { people, pro: [] });
    assert.equal(endOf(result.after, seatRow("8502")), at(100));
    assert.equal(endOf(result.after, teamRow), at(50), "an open grant keeps its own end");
  });

  void test("a closed grant lends no date, however late its own", () => {
    const beside = edit(written(at(100)), (row) =>
      row.id === teamRow ? { deletedAt: at(-5), expiresAt: at(900) } : {},
    );
    assert.equal(endOf(run([plan("active", at(30))], beside, quiet).after, teamRow), at(100));
    const all = edit(written(at(100)), (row) => (ofPlan(row) ? { deletedAt: at(-5) } : {}));
    assert.deepEqual(endsOf(run([plan("active", at(30))], all, quiet).after), []);
  });

  void test("an open grant without an end keeps none, and lends no date to a missing one", () => {
    const before = edit(written(at(10)), (row) =>
      row.id === teamRow ? { expiresAt: null } : ofPlan(row) ? null : {},
    );
    const result = run([plan("active", at(30))], before, quiet);
    assert.equal(endOf(result.after, teamRow), null);
    assert.equal(endOf(result.after, seatRow()), undefined);
  });

  void test("active and paid in Rails with no open grant: not given, and the gate asks for a ruling", () => {
    const before = written(at(-3));
    const result = run([plan("active", at(27))], before, quiet);
    assert.equal(hasPro(result.after, NOW), false);
    assert.deepEqual(kinds(result), [], "the ended rows stay for the writer to find");
    assert.deepEqual(result.analysis.paidWithoutAccess, [
      { railsUserId: PERSON, railsAccountSubscriptionIds: [PLAN], exhausted: false },
    ]);
    assert.match(failures(result).join(), /Rails says 1 people have paid access/);

    const left = run([plan("active", at(27))], before, { ...quiet, rulings: { [PLAN]: "writer" } });
    assert.equal(hasPro(left.after, NOW), false);
    assert.deepEqual(failures(left), []);

    const given = run([plan("active", at(27))], before, { ...quiet, rulings: { [PLAN]: "rails" } });
    assert.equal(hasPro(given.after, NOW + 20 * DAY), true);
    assert.deepEqual(failures(given), []);
  });

  void test("no ruling is needed while something else gives them access for as long as they paid", () => {
    const beside = (days: number, before = written(at(-3)), options = {}) =>
      run([plan("active", at(330)), giftFor(days)], before, options);
    const long = beside(331);
    assert.equal(hasPro(long.after, NOW), true);
    assert.deepEqual(long.analysis.paidWithoutAccess, []);
    assert.deepEqual(beside(330).analysis.paidWithoutAccess, [], "to the same moment");
    // The writer never opens a grant that isn't there, so day five would lock them out.
    for (const days of [5, 329]) {
      const short = beside(days);
      assert.equal(hasPro(short.after, NOW), true);
      assert.equal(short.analysis.paidWithoutAccess.length, 1);
      assert.match(failures(short).join(), /1 people have paid access/);
    }
    assert.deepEqual(failures(beside(5, undefined, { rulings: { [PLAN]: "writer" } })), []);
    // Another plan of theirs that ends sooner is no better than a gift.
    const other = subscription("9601", "7601", "active", 1, at(5), [
      member("8601", PERSON, { member: true, owner: true }),
    ]);
    const twoPlans = run([plan("active", at(330)), other], written(at(-3)));
    assert.equal(twoPlans.analysis.paidWithoutAccess.length, 1);
    // It can move the end of an open one, so there a day is enough.
    assert.deepEqual(beside(5, written(at(HOUR))).analysis.paidWithoutAccess, []);
  });

  void test("the writer never moves a kept grant on a plan that isn't mapped", () => {
    // Stripe gave up, and they paid just after the list was made.
    const paidSince = (mapped: boolean, extra: Line[] = [], rulings = {}) =>
      run([plan("active", at(330)), ...extra], written(at(5), { mapped }), {
        exhausted: [PLAN],
        rulings,
      });
    const short = paidSince(false);
    assert.equal(endOf(short.after, seatRow()), at(5));
    assert.deepEqual(short.plan.writerPlans.notGiven, []);
    assert.deepEqual(short.analysis.paidWithoutAccess, [
      { railsUserId: PERSON, railsAccountSubscriptionIds: [PLAN], exhausted: true },
    ]);
    assert.match(failures(short).join(), /if they paid, capture the list again/);
    assert.deepEqual(failures(paidSince(false, [], { [PLAN]: "writer" })), []);
    assert.deepEqual(paidSince(false, [giftFor(331)]).analysis.paidWithoutAccess, []);
    assert.equal(paidSince(false, [giftFor(329)]).analysis.paidWithoutAccess.length, 1);
    assert.deepEqual(paidSince(true).analysis.paidWithoutAccess, [], "the writer moves this one");
  });

  void test("the writer missed a renewal: access must last until the latest apply, and a day more", () => {
    // An apply can run two hours after the export.
    const latest = 1 + 2 * HOUR;
    const minute = HOUR / 60;
    const missed = (days: number, lines = [plan("active", at(27))]) =>
      run(lines, written(at(days))).analysis.paidWithoutAccess.length;
    assert.equal(missed(HOUR / 3), 1, "ends twenty minutes after the export");
    assert.equal(missed(latest), 1);
    assert.equal(missed(latest + minute), 0, "only listed");
    const source = railsExport([plan("active", at(27))], NOW, [PERSON], []);
    const longer = analyze(source, written(at(latest + minute)), NOW, {
      maxExportAgeMs: 3 * 3_600_000,
    });
    assert.equal(longer.paidWithoutAccess.length, 1, "with a longer --max-export-age");

    // Something else that ends just as soon is no help; a gift that lasts is.
    assert.equal(missed(HOUR, [plan("active", at(27)), giftFor(0.5)]), 1);
    assert.equal(missed(HOUR, [plan("active", at(27)), giftFor(5)]), 0);
    // Not paid further than the grant, or the writer's cap on an open retry.
    assert.equal(missed(HOUR, [plan("active", at(HOUR / 2))]), 0);
    assert.equal(missed(HOUR, [plan("past_due", at(27))]), 0);

    const result = run([plan("active", at(27))], written(at(HOUR)), quiet);
    assert.deepEqual(outcomes(result), ["grant_date_kept"]);
    assert.match(failures(result).join(), /1 people have paid access.*about to/);
    const ruled = (ruling: "rails" | "writer") =>
      run([plan("active", at(27))], written(at(HOUR)), { ...quiet, rulings: { [PLAN]: ruling } });
    assert.deepEqual(failures(ruled("writer")), []);
    assert.deepEqual(failures(ruled("rails")), []);
    assert.equal(hasPro(ruled("rails").after, NOW + 20 * DAY), true);
  });

  void test("the same for a new member who gets the plan's date", () => {
    const lines = [plan("active", at(27), [own, second])];
    const soon = run(lines, written(at(HOUR)), { people, pro: [] });
    assert.deepEqual(outcomes(soon), ["given_plan_date", "grant_date_kept"]);
    assert.deepEqual(
      soon.analysis.paidWithoutAccess.map((entry) => entry.railsUserId).toSorted(),
      people.toSorted(),
    );
    const later = run(lines, written(at(10)), { people, pro: [] });
    assert.deepEqual(later.analysis.paidWithoutAccess, []);
  });

  void test("a grant without a Rails user or an end stops the run instead of passing unseen", () => {
    const { source, plan: made, after } = run([plan("active", at(27))], written(at(-3)), quiet);
    const row = made.writerPlans.lessThanRails.find((entry) => entry.userId !== null);
    assert.ok(row);
    const check = (change: Partial<typeof row>) => {
      const writerPlans = { ...made.writerPlans, lessThanRails: [{ ...row, ...change }] };
      return paidWithoutAccess(source, { writerPlans }, after, NOW, NO_WRITER_PLAN_OPTIONS);
    };
    assert.throws(() => check({ metadata: {} }), /names no Rails user/);
    // Rails' side never gives a plan without a paid-to date, so this can't be right either.
    assert.throws(() => check({ expiresAt: null }), /has no end in Rails/);
    assert.equal(check({}).length, 1);
  });

  void test("a trial or a cancelled plan gives nothing on Rails' side, so nothing is missing", () => {
    for (const status of ["trialing", "canceled"]) {
      const result = run([plan(status, at(27))], written(at(-3)), quiet);
      assert.deepEqual(result.plan.writerPlans.lessThanRails, []);
      assert.deepEqual(failures(result), []);
    }
  });

  void test("a run for other people isn't stopped by them", () => {
    const { analysis } = run([plan("active", at(27))], written(at(-3)), quiet);
    assert.equal(analysisForUsers(analysis, [SECOND]).paidWithoutAccess.length, 0);
    assert.equal(analysisForUsers(analysis, [PERSON]).paidWithoutAccess.length, 1);
  });
});

void describe("a mapped plan the export doesn't have", () => {
  const people = [PERSON, THIRD];

  void test("its open grants and seats stay, listed", () => {
    const before = written(at(200));
    const result = run([elsewhere], before, { people, pro: [] });
    assert.deepEqual(endsOf(result.after), endsOf(before));
    assert.equal(hasPro(result.after, NOW + 100 * DAY), true);
    assert.deepEqual(
      result.after.memberships.filter((row) => row.organizationId === ids.org(ACCOUNT)),
      before.memberships,
    );
    assert.equal(alarm(result).revokes, 0);
    assert.deepEqual(outcomes(result), ["open_not_in_export"]);
    assert.deepEqual(failures(result), []);
  });

  void test("a named ruling closes it, and it counts in the alarm", () => {
    const result = run([elsewhere], written(at(200)), {
      people,
      pro: [],
      rulings: { [PLAN]: "rails" },
    });
    assert.equal(hasPro(result.after, NOW), false);
    assert.equal(alarm(result).entitlementRevokes, 2);
    assert.equal(alarm(result).membershipRevokes, 1);
    assert.equal(receipt(result).writerPlans.closed.count, 2);
  });

  void test("an ended grant is left where the writer can find it, with its seats", () => {
    const before = written(at(-3));
    const result = run([elsewhere], before, { people, pro: [] });
    assert.deepEqual(endsOf(result.after), [at(-3), at(-3)]);
    assert.deepEqual(outcomes(result), []);
    // Paid late, the team has to find its members.
    assert.ok(before.memberships.length > 0);
    assert.deepEqual(
      result.after.memberships.filter((row) => row.organizationId === ids.org(ACCOUNT)),
      before.memberships,
    );
    const { kept } = receipt(result).writerPlans;
    assert.deepEqual(kept.openIds, []);
    assert.deepEqual(kept.endedIds, [teamRow, seatRow()].toSorted());
    assert.deepEqual(
      kept.membershipIds,
      before.memberships.map((row) => row.id),
    );
    const open = receipt(run([elsewhere], written(at(200)), { people, pro: [] })).writerPlans.kept;
    assert.deepEqual(open.openIds, kept.endedIds);
    assert.deepEqual(open.membershipIds, kept.membershipIds);
    assert.notEqual(open.sha256, kept.sha256);
    // The bridge's grant alone names its team too.
    const alone = edit(written(at(200)), (row) => (row.id === teamRow ? null : bridged(row)));
    const { plan: made } = run([elsewhere], alone, { people, pro: [] });
    assert.deepEqual([...made.writerPlans.keptMembershipIds], kept.membershipIds);
  });

  void test("an ended grant doesn't keep a seat on a CourseBuilder plan without a ruling", () => {
    const seatOf = (snapshot: CbSnapshot) => {
      const before = { ...snapshot, entitlements: [...snapshot.entitlements, stripeTeamRow] };
      return run([elsewhere], before, { people, pro: [] }).plan;
    };
    assert.equal(seatOf(written(at(-3))).heldSeatFlags.length, 1);
    assert.equal(seatOf(written(at(-3))).writerPlans.keptMembershipIds.size, 0);
    assert.equal(seatOf(written(at(200))).heldSeatFlags.length, 0);
    const alone = edit(written(at(200)), (row) => (row.id === teamRow ? null : bridged(row)));
    assert.equal(seatOf(alone).heldSeatFlags.length, 0);
  });

  void test("an unmapped one closes as before", () => {
    const result = run([elsewhere], written(at(200), { mapped: false }), { people, pro: [] });
    assert.equal(hasPro(result.after, NOW), false);
    assert.equal(alarm(result).entitlementRevokes, 2);
    const ended = run([elsewhere], written(at(-3), { mapped: false }), { people, pro: [] });
    assert.deepEqual(endsOf(ended.after), []);
  });

  void test("a leftover `pro` role doesn't bring an ended plan back as a grant without an end", () => {
    for (const [mapped, exhausted] of [
      [true, []],
      [false, [PLAN]],
    ] as const) {
      const before = written(at(-3), { mapped });
      const result = run([elsewhere], before, { people, pro: [PERSON], exhausted });
      assert.equal(hasPro(result.after, NOW), false);
      assert.deepEqual(result.plan.writerPlans.barePro, [
        { railsUserId: PERSON, railsAccountSubscriptionIds: [PLAN] },
      ]);
      assert.match(failures(result).join(), /1 people have paid access/);
      assert.equal(result.analysis.paidWithoutAccess[0]?.exhausted, exhausted.length > 0);
      const ruled = run([elsewhere], before, {
        people,
        pro: [PERSON],
        exhausted,
        rulings: { [PLAN]: "writer" },
      });
      assert.equal(hasPro(ruled.after, NOW), false);
      // The ruling settles the plan. That somebody active has no access is its own question.
      const list = receipt(ruled).proCrossCheck.activeWithoutAccess;
      assert.deepEqual(
        list.people.map((person) => person.railsUserId),
        [PERSON],
      );
      assert.equal(failures(ruled).length, 1);
      assert.match(failures(ruled).join(), /--accept-active-without-access/);
      assert.deepEqual(failures(ruled, { acceptActiveWithoutAccess: list.sha256 }), []);
    }
    const open = run([elsewhere], written(at(200)), { people, pro: [PERSON] });
    assert.equal(hasPro(open.after, NOW + 300 * DAY), false, "it ends when the plan does");
    assert.deepEqual(failures(open), []);
  });

  void test("nor for an owner without a seat, on a plan the export has", () => {
    const owner = (status: string, ends: string): Line =>
      subscription(PLAN, ACCOUNT, status, 1, ends, [
        member("8501", PERSON, { member: false, owner: true }),
      ]);
    const options = { people, pro: [PERSON] };
    // Stripe gave up, mapped or not, whatever Rails still calls the plan.
    for (const mapped of [true, false]) {
      for (const line of [owner("past_due", at(27)), owner("active", at(-2))]) {
        const before = written(at(-3), { mapped });
        const result = run([line, elsewhere], before, { ...options, exhausted: [PLAN] });
        assert.equal(getsBarePro(result), false);
        assert.equal(hasPro(result.after, NOW), false);
        assert.deepEqual(result.plan.writerPlans.barePro, [
          { railsUserId: PERSON, railsAccountSubscriptionIds: [PLAN] },
        ]);
        assert.match(failures(result).join(), /1 people have paid access/);
      }
    }
    const ended = run([owner("active", at(-2)), elsewhere], written(at(-3)), options);
    assert.equal(getsBarePro(ended), false, "the writer ended it");
    // A plan that runs, or one that is Rails' to date, changes nothing for them.
    const runs = run([owner("active", at(27)), elsewhere], written(at(27)), options);
    assert.equal(getsBarePro(runs), true);
    const unmapped = written(at(-3), { mapped: false });
    assert.equal(getsBarePro(run([owner("active", at(-2)), elsewhere], unmapped, options)), true);
  });

  void test("a bare `pro` role has no end, so access that has one needs a ruling", () => {
    // Somebody with a live gift isn't bare `pro`. One their own team gives them is no backing.
    const teamGrant = (expiresAt: string | null) => {
      const before = written(at(-3));
      const native = Object.assign({}, stripeTeamRow, { expiresAt });
      return { ...before, entitlements: [...before.entitlements, native] };
    };
    const kept = { people, pro: [PERSON], seatFlagRulings: new Map() };
    const asks = (expiresAt: string | null) =>
      run([elsewhere], teamGrant(expiresAt), kept).analysis.paidWithoutAccess.length;
    assert.equal(asks(at(300)), 1);
    assert.equal(asks(null), 0);
    assert.equal(
      run([elsewhere, giftFor(5)], written(at(-3)), kept).plan.writerPlans.barePro.length,
      0,
    );
    // The plan's own open grant is the writer's to extend, unless Stripe gave up.
    const open = { people, pro: [PERSON] };
    assert.deepEqual(run([elsewhere], written(at(200)), open).analysis.paidWithoutAccess, []);
    const gaveUp = run([elsewhere], written(at(200)), { ...open, exhausted: [PLAN] });
    assert.equal(gaveUp.analysis.paidWithoutAccess.length, 1);
  });

  void test("an owner without a seat gets no open-ended grant from a missing or unowned plan", () => {
    const owner = { member: false, owner: true };
    // The team's own grant is there, they have none, and the export lacks the plan.
    const base = written(at(-3));
    const before: CbSnapshot = {
      ...edit(base, (row) => (row.id === teamRow ? {} : null)),
      memberships: base.memberships.map((row) =>
        Object.assign({}, row, {
          role: "owner",
          fields: Object.assign({}, row.fields, { hasAccountMemberRole: false }),
        }),
      ),
    };
    const options = { people, pro: [PERSON] };
    for (const exhausted of [[], [PLAN]]) {
      const missing = run([elsewhere], before, { ...options, exhausted });
      assert.equal(getsBarePro(missing), false);
      assert.deepEqual(
        missing.plan.writerPlans.barePro.map((holder) => holder.railsUserId),
        [PERSON],
      );
    }
    // In the export without an account, and never imported.
    const unowned = Object.assign(
      {},
      subscription(PLAN, ACCOUNT, "past_due", 1, at(27), [member("8501", PERSON, owner)]),
      { railsAccountId: null },
    );
    const never = run([unowned, elsewhere], EMPTY, { ...options, exhausted: [PLAN] });
    assert.equal(getsBarePro(never), false);
    assert.deepEqual(never.plan.writerPlans.unknownExhausted, [PLAN]);
    assert.match(failures(never).join(), /the export lacks, or has without an account: 9501/);
  });

  void test("a plan the export has without an account is as good as missing", () => {
    const line = Object.assign({}, plan("active", at(30)), { railsAccountId: null });
    const before = written(at(200));
    const result = run([line, elsewhere], before, { people, pro: [] });
    assert.deepEqual(endsOf(result.after), endsOf(before));
    assert.deepEqual(outcomes(result), ["open_not_in_export"]);
    assert.equal(alarm(result).membershipRevokes, 0);
  });

  void test("somebody who has that open-ended grant already keeps it", () => {
    const first = run([], EMPTY, { people });
    const rows = written(at(-3));
    const before: CbSnapshot = {
      ...rows,
      users: first.after.users,
      entitlements: [...first.after.entitlements, ...rows.entitlements],
    };
    const result = run([elsewhere], before, { people });
    assert.equal(hasPro(result.after, NOW + 400 * DAY), true);
    assert.deepEqual(result.plan.writerPlans.barePro, []);
  });
});

void describe("a seat removed in Rails", () => {
  const people = [PERSON, SECOND];
  const seats = [own, second];

  void test("a seat under a new id while Rails is late loses nothing", () => {
    const before = written(at(366));
    const renamed: Seat = ["8509", PERSON];
    const result = run([plan("active", at(-HOUR), [renamed])], before, quiet);
    assert.equal(endOf(result.after, seatRow()), at(366));
    assert.equal(alarm(result).entitlementRevokes, 0);
    assert.equal(hasPro(result.after, NOW + 300 * DAY), true);
    // Stripe gave up: nobody gets a new grant, so the open one keeps its own end.
    const gaveUp = run([plan("past_due", at(27), [renamed])], written(at(5)), {
      ...quiet,
      exhausted: [PLAN],
    });
    assert.equal(endOf(gaveUp.after, seatRow()), at(5));
    assert.equal(endOf(gaveUp.after, seatRow("8509")), undefined);
    // Paid in Rails: the grant moves to the new id, with the writer's date.
    const paid = run([plan("active", at(27), [renamed])], before, quiet);
    assert.equal(endOf(paid.after, seatRow()), undefined);
    assert.equal(endOf(paid.after, seatRow("8509")), at(366));
  });

  void test("a grant without an end stays when its seat has a new id and gets nothing", () => {
    const before = edit(written(at(10)), (row) =>
      row.id === teamRow ? null : ofPlan(row) ? { expiresAt: null } : {},
    );
    const renamed: Seat = ["8509", PERSON];
    for (const status of ["active", "past_due"]) {
      const result = run([plan(status, at(27), [renamed])], before, quiet);
      assert.equal(isLive(result.after, seatRow()), true);
      assert.equal(endOf(result.after, seatRow("8509")), undefined);
      assert.equal(alarm(result).entitlementRevokes, 0);
      assert.deepEqual(failures(result), []);
    }
    // A colleague who was removed still loses theirs.
    const both = edit(written(at(10), { seats }), (row) =>
      row.id === teamRow ? null : ofPlan(row) ? { expiresAt: null } : {},
    );
    const result = run([plan("active", at(27), [renamed])], both, { people, pro: [] });
    assert.equal(isLive(result.after, seatRow()), true);
    assert.equal(isLive(result.after, seatRow("8502")), false);
  });

  void test("a grant under a new seat id that ends sooner needs a ruling", () => {
    const SOONER = /would make way for one of the same person that ends sooner: 9501;/;
    const renamed = [plan("active", at(27), [["8509", PERSON], second])];
    /** Their open grant under the old id, and maybe one under the new id. */
    const before = (oldEnd: string | null, newEnd?: string): CbSnapshot => {
      const base = edit(written(at(10), { seats }), (row) =>
        row.id === seatRow() ? { expiresAt: oldEnd } : {},
      );
      const old = base.entitlements.find((row) => row.id === seatRow());
      assert.ok(old);
      const newRow = Object.assign({}, old, { id: seatRow("8509"), expiresAt: newEnd });
      return newEnd === undefined
        ? base
        : { ...base, entitlements: [...base.entitlements, newRow] };
    };
    const change = (start: CbSnapshot, rulings = {}) =>
      run(renamed, start, { people, pro: [], rulings });
    const asks = (result: Run, rulings = {}) =>
      failures(result, { mappedPlanRulings: rulings }).join();

    // No end before, and now the colleague's.
    const result = change(before(null));
    assert.equal(isLive(result.after, seatRow()), false);
    assert.equal(endOf(result.after, seatRow("8509")), at(10));
    assert.match(asks(result), SOONER);
    assert.match(asks(result), /exhausted list neither gives a later end: .*capture the list/);
    const chosen = { ...result, analysis: analysisForUsers(result.analysis, [THIRD]) };
    assert.doesNotMatch(asks(chosen), SOONER);
    for (const ruling of ["rails", "writer"] as const) {
      const rulings = { [PLAN]: ruling };
      assert.doesNotMatch(asks(change(before(null), rulings), rulings), SOONER);
    }
    // Both open: only a later one that closes counts.
    assert.match(asks(change(before(at(20), at(10)))), SOONER);
    assert.doesNotMatch(asks(change(before(at(10), at(20)))), SOONER);
    assert.doesNotMatch(asks(change(before(at(10), at(10)))), SOONER);
    // The old row is on another user here than the one their account links to now.
    const elsewhereHere = edit(before(null), (row) =>
      row.id === seatRow() ? { userId: "eh_user_other" } : {},
    );
    const relinked = change(elsewhereHere);
    assert.equal(isLive(relinked.after, seatRow()), false);
    assert.match(asks(relinked), SOONER);
    const nameless = edit(elsewhereHere, (row) => (row.id === seatRow() ? { metadata: {} } : {}));
    assert.doesNotMatch(asks(change(nameless)), SOONER, "nothing links the two");
    // The usual case: the plan's date comes along.
    assert.doesNotMatch(asks(change(before(at(10)))), SOONER);
    assert.doesNotMatch(asks(change(before(at(-1)))), SOONER);
    // A colleague's grant takes nobody's place: this person was removed.
    const removed = run([plan("active", at(27), [second])], before(at(20)), { people, pro: [] });
    assert.equal(isLive(removed.after, seatRow()), false);
    assert.doesNotMatch(asks(removed), SOONER);
  });

  void test("stays when CourseBuilder owns the team and the new one isn't given", () => {
    // The adopted plan is another one of the same team, and the bridge made the old row.
    const before: CbSnapshot = {
      ...edit(written(at(10)), (row) => (row.id === teamRow ? null : bridged(row))),
      handedOver: [{ organizationId: ids.org(ACCOUNT), sourceId: "9999" }],
    };
    const result = run([plan("active", at(27), [["8509", PERSON]])], before, quiet);
    assert.equal(isLive(result.after, seatRow()), true);
    assert.equal(endOf(result.after, seatRow("8509")), undefined);
    assert.equal(result.plan.handedOver.entitlementOps, 3);
    // The old row is on another user here than the one their account links to now.
    const otherUser = edit(before, (row) =>
      row.id === seatRow() ? { userId: "eh_user_other" } : {},
    );
    const moved = [plan("active", at(27), [["8509", PERSON]])];
    const relinked = run(moved, otherUser, quiet);
    assert.equal(isLive(relinked.after, seatRow()), true);
    assert.equal(endOf(relinked.after, seatRow("8509")), undefined);
    const nameless = edit(otherUser, (row) => (row.id === seatRow() ? { metadata: {} } : {}));
    assert.equal(isLive(run(moved, nameless, quiet).after, seatRow()), false, "nothing links them");
    const removed = run([plan("active", at(27), [second])], before, { people, pro: [] });
    assert.equal(isLive(removed.after, seatRow()), false);
  });

  void test("a grant with the plan's date says so, for the check under the lock", () => {
    const both = [plan("active", at(27), seats)];
    const only = { people, pro: [] };
    assert.deepEqual(marked(run(both, written(at(10)), only)), [seatRow("8502")]);
    assert.deepEqual(
      marked(run(both, written(at(27)), only)),
      [seatRow("8502")],
      "also Rails' own",
    );
    const ended = edit(written(at(10), { seats }), (row) =>
      row.id === seatRow("8502") ? { expiresAt: at(-3) } : {},
    );
    assert.deepEqual(marked(run(both, ended, only)), [seatRow("8502")], "an ended one");
    for (const other of [
      run(both, written(at(10), { seats }), only),
      run(both, written(at(10), { mapped: false }), only),
      run(both, written(at(10)), { ...only, rulings: { [PLAN]: "rails" } }),
    ])
      assert.deepEqual(marked(other), []);
  });

  void test("the owner's open grant closes only after a ruling, a removed member's as before", () => {
    const CLOSES = /owner of a mapped plan has no seat on it in Rails.*: 9501;/;
    const inTeam = (first: ReturnType<typeof member>[], ends = at(30)) =>
      run(
        [
          subscription(PLAN, ACCOUNT, "active", 2, ends, [
            ...first,
            member("8502", SECOND, { member: true, owner: false }),
          ]),
        ],
        written(at(366), { seats }),
        { people, pro: [] },
      );
    const asks = (result: Run, rulings = {}) =>
      failures(result, { mappedPlanRulings: rulings }).join();
    for (const ends of [at(30), at(-HOUR)]) {
      const owner = inTeam([noSeat("8501", PERSON, true)], ends);
      assert.equal(isLive(owner.after, seatRow()), false);
      assert.match(asks(owner), CLOSES);
      assert.match(asks(owner, { [PLAN]: "writer" }), CLOSES);
      assert.doesNotMatch(asks(owner, { [PLAN]: "rails" }), CLOSES);
      const chosen = { ...owner, analysis: analysisForUsers(owner.analysis, [THIRD]) };
      assert.doesNotMatch(asks(chosen), CLOSES);
    }
    // Rails names no owner, and the team here still does.
    assert.match(asks(inTeam([])), CLOSES);
    const nobody = [plan("active", at(30), [second])];
    const from = (before: CbSnapshot) => asks(run(nobody, before, { people, pro: [] }));
    const byBridge = edit(written(at(366), { seats }), bridged);
    assert.match(from(byBridge), CLOSES);
    // Here somebody else owns the team, or nobody does.
    const owners = (role: string) =>
      byBridge.memberships.map((row) =>
        Object.assign({}, row, { role: row.id === ids.membership("8501") ? "user" : role }),
      );
    assert.doesNotMatch(from({ ...byBridge, memberships: owners("owner") }), CLOSES);
    assert.match(from({ ...byBridge, memberships: owners("user") }), CLOSES);
    // Rails names somebody else, or they only lost their seat.
    const handed = inTeam([
      noSeat("8501", PERSON, false),
      member("8503", THIRD, { member: false, owner: true }),
    ]);
    assert.equal(isLive(handed.after, seatRow()), false);
    assert.doesNotMatch(asks(handed), CLOSES);
    // Their seat has a new id: the old row closes, and they get the new one.
    const renamed = inTeam([member("8509", PERSON, { member: true, owner: true })]);
    assert.equal(isLive(renamed.after, seatRow()), false);
    assert.equal(isLive(renamed.after, seatRow("8509")), true);
    assert.doesNotMatch(asks(renamed), CLOSES);
    // An ended one costs nobody anything.
    const ended = run([plan("active", at(30), [second])], written(at(-3), { seats }), {
      people,
      pro: [],
    });
    assert.doesNotMatch(asks(ended), CLOSES);
  });

  void test("is closed although the plan is mapped, and shows in the removals", () => {
    for (const ends of [at(HOUR), at(-HOUR)]) {
      const before = written(at(366), { seats });
      const result = run([plan("active", ends)], before, { people, pro: [] });
      assert.equal(hasPro(result.after, NOW, SECOND), false);
      assert.equal(hasPro(result.after, NOW + 300 * DAY), true);
      assert.equal(alarm(result).entitlementRevokes, 1);
      assert.equal(alarm(result).membershipRevokes, 1);
      assert.deepEqual(result.plan.writerPlans.closed, [
        {
          railsAccountSubscriptionId: PLAN,
          entitlementId: seatRow("8502"),
          railsUserId: SECOND,
          openAndDeletedInRails: false,
          openAndOwner: false,
          openAndReplacedSooner: false,
        },
      ]);
    }
  });

  void test("a held seat on a team with its own CourseBuilder grant still needs its ruling", () => {
    const base = written(at(366), { seats });
    const before = { ...base, entitlements: [...base.entitlements, stripeTeamRow] };
    const result = run([plan("active", at(-HOUR))], before, { people, pro: [] });
    assert.match(failures(result).join(), /1 users would still be over-granted/);
  });
});

void describe("a plan Stripe gave up on", () => {
  const people = [PERSON, SECOND];

  void test("keeps an open grant's own end, mapped or not, and nobody new gets one", () => {
    for (const mapped of [true, false]) {
      const before = written(at(5), { mapped });
      const result = run([plan("past_due", at(27), [own, second])], before, {
        people,
        pro: [],
        exhausted: [PLAN],
      });
      assert.deepEqual(endsOf(result.after), [at(5), at(5)]);
      assert.equal(endOf(result.after, seatRow("8502")), undefined);
    }
  });

  void test("a ruling for Rails can shorten it, never extend it or give it back", () => {
    const options = { ...quiet, exhausted: [PLAN], rulings: { [PLAN]: "rails" as const } };
    assert.deepEqual(endsOf(run([plan("active", at(2))], written(at(5)), options).after), [
      at(2),
      at(2),
    ]);
    assert.deepEqual(endsOf(run([plan("active", at(27))], written(at(5)), options).after), [
      at(5),
      at(5),
    ]);
    assert.equal(hasPro(run([plan("active", at(27))], written(at(-3)), options).after, NOW), false);
  });

  void test("an old legacy grant isn't covered by it, and doesn't come back instead", () => {
    const old = legacyOnPlan;
    const lines = [plan("past_due", at(27)), old];
    const closed = run(lines, written(at(-3)), { exhausted: [PLAN] });
    assert.equal(hasPro(closed.after, NOW), false);
    assert.deepEqual(
      closed.plan.legacyAccountReview.map((entry) => [entry.reason, entry.row]),
      [["account_plan_not_paid", "not_given"]],
    );
    // The writer renewed the plan and Rails is behind: it covers the old grant.
    const renewed = run([plan("active", at(-HOUR)), old], written(at(366)), {});
    assert.equal(isLive(renewed.after, legacyRow), false);
    assert.equal(renewed.plan.coveredLegacy[0]?.accountGrantEndsAt, at(366));
  });

  void test("a ruling for Rails gives nothing back, so it doesn't settle a missing grant", () => {
    const options = (ruling: "rails" | "writer") => ({
      ...quiet,
      exhausted: [PLAN],
      rulings: { [PLAN]: ruling },
    });
    for (const before of [written(at(-3)), written(at(HOUR))]) {
      const paidSince = [plan("active", at(27))];
      const result = run(paidSince, before, options("rails"));
      assert.deepEqual(result.analysis.paidWithoutAccess, [
        { railsUserId: PERSON, railsAccountSubscriptionIds: [PLAN], exhausted: true },
      ]);
      assert.match(failures(result).join(), /=rails gives nothing back.*capture the list again/);
      assert.deepEqual(failures(run(paidSince, before, options("writer"))), []);
    }
  });

  void test("one that nothing here knows is looked at first", () => {
    const lines = [elsewhere];
    const unknown = (before: CbSnapshot, rulings = {}) =>
      failures(
        run(lines, before, { people: [PERSON, THIRD], pro: [], exhausted: [PLAN], rulings }),
        { mappedPlanRulings: rulings },
      ).join();
    assert.match(unknown(EMPTY), /the export lacks, or has without an account: 9501/);
    assert.match(
      unknown(EMPTY, { [PLAN]: "rails" }),
      /the export lacks, or has without an account/,
    );
    assert.equal(unknown(EMPTY, { [PLAN]: "writer" }), "");
    const closed = edit(written(at(-3)), (row) => (ofPlan(row) ? { deletedAt: at(-1) } : {}));
    assert.equal(unknown(closed), "", "a closed grant is known");
    const exported = run([plan("past_due", at(27))], EMPTY, { ...quiet, exhausted: [PLAN] });
    assert.deepEqual(failures(exported), [], "so is a plan the export has");
  });
});

void describe("who covers an old legacy grant on a mapped plan", () => {
  const people = [PERSON, SECOND];
  const seats = [own, second];
  /** CourseBuilder with the legacy grant open beside the plan. */
  const beside = (snapshot: CbSnapshot): CbSnapshot => {
    const alone = backingGrant("legacy_subscription", "7801", PERSON, {
      currentPeriodEnd: at(20).slice(0, 10),
    });
    const legacy = run([alone], EMPTY).after.entitlements.filter((row) => row.id === legacyRow);
    assert.equal(legacy.length, 1);
    return { ...snapshot, entitlements: [...snapshot.entitlements, ...legacy] };
  };
  const team = (drop: readonly string[], ends = at(366)) =>
    beside(edit(written(ends, { seats }), (row) => (drop.includes(row.id) ? null : {})));
  const importOver = (line: Line, before: CbSnapshot, options = {}) =>
    run([line, legacyOnPlan], before, { people, pro: [PERSON], ...options });
  const late = plan("active", at(-HOUR), seats);
  const paid = plan("active", at(30), seats);

  void test("never a colleague's open grant", () => {
    const result = importOver(late, team([teamRow, seatRow()]));
    assert.equal(isLive(result.after, legacyRow), true);
    assert.equal(hasPro(result.after, NOW + 30 * DAY), true);
    assert.deepEqual(result.plan.coveredLegacy, []);
    // Their own ended weeks ago: the same.
    const ended = edit(team([teamRow]), (row) =>
      row.id === seatRow() ? { expiresAt: at(-20) } : {},
    );
    assert.equal(isLive(importOver(late, ended).after, legacyRow), true);
  });

  void test("their own open grant, not the team's", () => {
    const covered = importOver(late, team([teamRow]));
    assert.equal(isLive(covered.after, legacyRow), false);
    assert.equal(covered.plan.coveredLegacy[0]?.accountGrantEndsAt, at(366));
    assert.equal(hasPro(covered.after, NOW + 300 * DAY), true);
    // The team's reaches them too, but the old one stays until they have their own.
    const shared = importOver(late, team([seatRow()]));
    assert.equal(isLive(shared.after, legacyRow), true);
  });

  void test("not somebody who lost their seat, however long their own grant lasts", () => {
    const owner = subscription(PLAN, ACCOUNT, "active", 2, at(-HOUR), [
      member("8501", PERSON, { member: false, owner: true }),
      member("8502", SECOND, { member: true, owner: false }),
    ]);
    const result = importOver(owner, team([]));
    assert.equal(isLive(result.after, legacyRow), true);
    assert.deepEqual(
      result.plan.legacyAccountReview.map((entry) => [entry.reason, entry.row]),
      [["no_seat", "kept"]],
    );
  });

  void test("not by a grant that may have ended when the apply runs", () => {
    for (const [days, live] of [
      [HOUR / 2, true],
      [1, true],
      [1 + HOUR, false],
    ] as const) {
      const result = importOver(late, team([], at(days)));
      assert.equal(isLive(result.after, legacyRow), live);
      const reasons = result.plan.legacyAccountReview.map((entry) => entry.reason);
      assert.deepEqual(reasons, live ? ["ends_within_a_day"] : []);
    }
  });

  void test("a grant this import gives them with the plan's date", () => {
    const result = importOver(paid, team([teamRow, seatRow()]));
    assert.equal(endOf(result.after, seatRow()), at(366));
    assert.equal(isLive(result.after, legacyRow), false);
  });

  void test("no grant this import closes", () => {
    // Stripe gave up, no map row, and Rails' period is over: the plan's grants close.
    const unmapped = { ...team([]), mappedSourceIds: [] };
    const result = importOver(late, unmapped, { exhausted: [PLAN] });
    assert.equal(isLive(result.after, seatRow()), false);
    assert.equal(isLive(result.after, legacyRow), true);
    assert.deepEqual(result.plan.coveredLegacy, []);
    // Nor one whose seat has a new id, when nobody gets a new grant.
    const renamed = plan("active", at(30), [["8509", PERSON], second]);
    const moved = importOver(renamed, unmapped, { exhausted: [PLAN] });
    assert.equal(isLive(moved.after, seatRow()), false);
    assert.equal(isLive(moved.after, legacyRow), true);
    // Mapped, the row stays, and covers.
    const stays = importOver(renamed, team([]), { exhausted: [PLAN] });
    assert.equal(isLive(stays.after, seatRow()), true);
    assert.equal(isLive(stays.after, legacyRow), false);
  });

  void test("the grant of their current seat, before one under an old seat id", () => {
    // Both are open and Stripe gave up: the old one closes.
    const renamed = plan("active", at(30), [["8509", PERSON], second]);
    const start = team([]);
    const old = start.entitlements.find((row) => row.id === seatRow());
    assert.ok(old);
    const both = (current: string) => {
      const now = Object.assign({}, old, { id: seatRow("8509"), expiresAt: current });
      return [
        { ...start, entitlements: [now, ...start.entitlements] },
        { ...start, entitlements: [...start.entitlements, now] },
      ];
    };
    for (const before of both(at(HOUR))) {
      const result = importOver(renamed, before, { exhausted: [PLAN] });
      assert.equal(isLive(result.after, seatRow()), false);
      assert.equal(isLive(result.after, legacyRow), true);
      assert.deepEqual(result.plan.coveredLegacy, []);
    }
    for (const before of both(at(9))) {
      const result = importOver(renamed, before, { exhausted: [PLAN] });
      assert.equal(result.plan.coveredLegacy[0]?.accountGrantEndsAt, at(9));
    }
  });

  void test("nor the plan's date once Stripe gave up, because nobody gets it", () => {
    const result = importOver(paid, team([teamRow, seatRow()]), { exhausted: [PLAN] });
    assert.equal(endOf(result.after, seatRow()), undefined);
    assert.equal(isLive(result.after, legacyRow), true);
  });

  void test("the earlier end after a ruling for Rails", () => {
    const soon = plan("active", at(3), seats);
    const options = { exhausted: [PLAN], rulings: { [PLAN]: "rails" } };
    const result = importOver(soon, team([]), options);
    assert.equal(result.plan.coveredLegacy[0]?.accountGrantEndsAt, at(3));
  });

  void test("the list itself is checked: age, order and duplicates", () => {
    assert.deepEqual([...readList(exhaustedList(-1))], [PLAN]);
    assert.deepEqual([...readList(exhaustedList(-120, []))], []);
    assert.throws(() => readList(exhaustedList(-121)), /stale or future/);
    assert.throws(() => readList(exhaustedList(1)), /stale or future/);
    assert.throws(
      () => exhaustedPlanIds(exhaustedList(1), at(0), NOW + DAY, 2 * DAY),
      /later than Rails snapshot/,
    );
    assert.throws(() => readList(exhaustedList(-1, [pair, pair])), /ambiguous/);
    assert.throws(
      () => readList(exhaustedList(-1, [pair, { ...pair, stripeSubscriptionId: "sub_fixture2" }])),
      /ambiguous/,
    );
  });
});

void describe("rulings, the alarm and the saved plan", () => {
  void test("a ruling for a plan that is neither mapped nor exhausted fails the gate", () => {
    const result = run([plan("active", at(30))], written(at(30)), {
      ...quiet,
      rulings: { "9999": "rails", [PLAN]: "writer" },
    });
    assert.deepEqual(failures(result), [
      "--mapped-plan names plans that are neither mapped nor on the exhausted list: 9999",
    ]);
  });

  void test("a team CourseBuilder owns isn't touched or listed", () => {
    const before: CbSnapshot = {
      ...written(at(366)),
      handedOver: [{ organizationId: ids.org(ACCOUNT), sourceId: PLAN }],
    };
    const result = run([plan("active", at(HOUR))], before, quiet);
    assert.deepEqual(result.plan.ops, []);
    assert.deepEqual(outcomes(result), []);
  });

  void test("somebody deleted in Rails loses a mapped seat as before, with or without the plan", () => {
    const seatElsewhere = subscription("9601", "7601", "active", 1, at(40), [
      member("8601", PERSON, { member: true, owner: true }),
    ]);
    const DELETED = /accounts deleted in Rails still have an open grant on a mapped plan.*: 9501;/;
    for (const line of [plan("active", at(30)), seatElsewhere]) {
      const source = railsExport([line], NOW, [], []);
      assert.deepEqual(source.orphanRailsUserIds, [PERSON]);
      const analysis = analyze(source, written(at(366)), NOW);
      const { ops } = analysis.plan;
      // A deletion cancels the plan, so an open grant means somebody may still pay.
      const stops = (rulings: Record<string, "rails" | "writer">, chosen?: string[]) =>
        receipt(
          { source, analysis: analysisForUsers(analysis, chosen) },
          { mappedPlanRulings: rulings },
        ).gate.failures.join();
      assert.match(stops({}), DELETED);
      assert.doesNotMatch(stops({}), /owner of a mapped plan/, "said once");
      assert.match(stops({ [PLAN]: "writer" }), DELETED);
      assert.doesNotMatch(stops({ [PLAN]: "rails" }), DELETED);
      assert.match(stops({}, [PERSON]), DELETED);
      assert.doesNotMatch(stops({}, [SECOND]), DELETED);
      for (const before of [written(at(-3)), written(at(366), { mapped: false })]) {
        const other = receipt({ source, analysis: analyze(source, before, NOW) });
        assert.doesNotMatch(other.gate.failures.join(), DELETED);
      }
      assert.ok(
        ops.some((op) => op.kind === "entitlement_revoke" && op.entitlementId === seatRow()),
      );
    }
  });

  void test("a managed team's first or earlier end has its own approval and doesn't trip the alarm", () => {
    const managed = backingGrant("managed_subscription", "7702", PERSON, {
      currentPeriodEnd: at(20).slice(0, 10),
    });
    const first = run([managed], EMPTY);
    const open = edit(first.after, () => ({ expiresAt: null }));
    const result = run([managed], open);
    const shorter = backingGrant("managed_subscription", "7702", PERSON, {
      currentPeriodEnd: at(10).slice(0, 10),
    });
    for (const dated of [result, run([shorter], result.after)]) {
      assert.equal(dated.plan.managedEnds.length, 1);
      assert.equal(alarm(dated).datesMovedEarlier, 0);
      assert.equal(alarm(dated).revokes, 0);
    }
  });

  void test("more than fifty earlier dates stop the import", () => {
    const people = Array.from({ length: 51 }, (_, index) => String(4000 + index));
    const lines = (ends: string) =>
      people.map((person) =>
        subscription(`6${person}`, `5${person}`, "active", 1, ends, [
          member(`3${person}`, person, { member: true, owner: true }),
        ]),
      );
    const before = run(lines(at(60)), EMPTY, { people, pro: [] }).after;
    const result = run(lines(at(30)), before, { people, pro: [] });
    assert.equal(alarm(result).datesMovedEarlier, 102);
    assert.match(failures(result).join(), /102 of them earlier dates/);
    assert.deepEqual(failures(result, { allowLargeRevoke: true }), []);
  });

  void test("the list and the rulings are part of the reviewed plan; an older plan reads as none", () => {
    const base = {
      exportSha256: "e",
      database: "d",
      hostSha256: "h",
      databaseUserSha256: "u",
      pass: "full" as const,
      generatedAt: at(0),
      ops: [],
    };
    const inputs = defaultGateInputs({
      exhaustedSha256: "abc",
      mappedPlanRulings: { [PLAN]: "rails" },
    });
    const saved = parsePlan(serializePlan({ ...base, gateInputs: inputs }));
    assert.deepEqual(gateInputsDiff(saved.gateInputs, inputs), []);
    assert.deepEqual(gateInputsDiff(saved.gateInputs, defaultGateInputs()), [
      "exhaustedSha256",
      "mappedPlanRulings",
    ]);
    const { exhaustedSha256: _list, mappedPlanRulings: _rulings, ...older } = defaultGateInputs();
    const file: unknown = JSON.parse(serializePlan({ ...base, gateInputs: defaultGateInputs() }));
    const read = parsePlan(JSON.stringify(Object.assign({}, file, { gateInputs: older })));
    assert.equal(read.gateInputs.exhaustedSha256, null);
    assert.deepEqual(read.gateInputs.mappedPlanRulings, {});
  });

  void test("the map read fails closed", () => {
    assert.deepEqual(mappedPlanIds([{ sourceId: PLAN }]), [PLAN]);
    assert.deepEqual(mappedPlanIds([]), []);
    for (const broken of [undefined, null, { affectedRows: 0 }]) {
      assert.throws(() => mappedPlanIds(broken), /did not return rows/);
    }
    assert.throws(() => mappedPlanIds([{ sourceId: null }]), /without a sourceId/);
  });

  void test("an apply refuses a list that got too old, or other rows left to the writer", () => {
    const input = {
      expectPlan: "p",
      reviewedPlan: {
        planSha256: "p",
        exportSha256: "e",
        database: "d",
        hostSha256: "h",
        databaseUserSha256: "u",
      },
      exportSha256: "e",
      database: "d",
      hostSha256: "h",
      databaseUserSha256: "u",
      exportedAtMs: NOW - 60 * 60_000,
      nowMs: NOW,
      maxExportAgeMs: 2 * 3_600_000,
      freshPlanSha256: "p",
      keptForWriter: { reviewed: "a", now: "a" },
      keyMark: { reviewed: "m", now: "m" },
      gate: { pass: true, failures: [] },
    };
    assert.deepEqual(applyRefusals({ ...input, exhaustedCapturedAtMs: NOW - 120 * 60_000 }), []);
    assert.match(
      applyRefusals({ ...input, exhaustedCapturedAtMs: NOW - 121 * 60_000 }).join(),
      /exhausted-retry list is 121 minutes old/,
    );
    const kept = (now: string, reviewed: string | null = "a") =>
      applyRefusals({ ...input, exhaustedCapturedAtMs: null, keptForWriter: { reviewed, now } });
    assert.match(kept("a", null).join(), /the saved plan is from an older version/);
    assert.deepEqual(kept("a"), []);
    assert.match(kept("b").join(), /left to the grant writer changed since the reviewed dry run/);
  });
});
