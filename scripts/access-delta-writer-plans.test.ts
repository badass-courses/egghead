// The grant writer's date wins over the import for a mapped plan, and a plan
// whose renewal Stripe gave up on never gets access back from Rails. Pure tests;
// the MySQL suite in access-delta.test.ts applies the same four cases.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CbEntitlement, CbSnapshot } from "../apps/web/src/access/rails-access-delta";
import {
  gateInputsDiff,
  parsePlan,
  serializePlan,
} from "../apps/web/src/access/rails-access-delta-plan";
import { exhaustedPlanIds } from "../apps/web/src/access/access-bridge-model";
import { analysisForUsers, analyze, applyRefusals, defaultGateInputs } from "./access-delta-run";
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

const quiet = { pro: [] };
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
      { railsUserId: PERSON, railsAccountSubscriptionIds: [PLAN] },
    ]);
    assert.match(failures(result).join(), /Rails says 1 people have paid access/);

    const left = run([plan("active", at(27))], before, { ...quiet, rulings: { [PLAN]: "writer" } });
    assert.equal(hasPro(left.after, NOW), false);
    assert.deepEqual(failures(left), []);

    const given = run([plan("active", at(27))], before, { ...quiet, rulings: { [PLAN]: "rails" } });
    assert.equal(hasPro(given.after, NOW + 20 * DAY), true);
    assert.deepEqual(failures(given), []);
  });

  void test("no ruling is needed while something else gives them access", () => {
    const gift = backingGrant("gift", "7901", PERSON, { expiresAt: at(90) });
    const result = run([plan("active", at(27)), gift], written(at(-3)), {});
    assert.equal(hasPro(result.after, NOW), true);
    assert.deepEqual(result.analysis.paidWithoutAccess, []);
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

  void test("an ended grant is left where the writer can find it", () => {
    const before = written(at(-3));
    const result = run([elsewhere], before, { people, pro: [] });
    assert.deepEqual(endsOf(result.after), [at(-3), at(-3)]);
    assert.deepEqual(outcomes(result), []);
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
      const ruled = run([elsewhere], before, {
        people,
        pro: [PERSON],
        exhausted,
        rulings: { [PLAN]: "writer" },
      });
      assert.equal(hasPro(ruled.after, NOW), false);
      assert.deepEqual(failures(ruled), []);
    }
    const open = run([elsewhere], written(at(200)), { people, pro: [PERSON] });
    assert.equal(hasPro(open.after, NOW + 300 * DAY), false, "it ends when the plan does");
    assert.deepEqual(failures(open), []);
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
        },
      ]);
    }
  });

  void test("a held seat on a team with its own CourseBuilder grant still needs its ruling", () => {
    const base = written(at(366), { seats });
    const native: CbEntitlement = {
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
    const before = { ...base, entitlements: [...base.entitlements, native] };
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
    const old = backingGrant(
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
    const lines = [plan("past_due", at(27)), old];
    const closed = run(lines, written(at(-3)), { exhausted: [PLAN] });
    assert.equal(hasPro(closed.after, NOW), false);
    assert.deepEqual(
      closed.plan.legacyAccountReview.map((entry) => [entry.reason, entry.row]),
      [["account_plan_not_paid", "not_given"]],
    );
    // The writer renewed the plan and Rails is behind: it covers the old grant.
    const renewed = run([plan("active", at(-HOUR)), old], written(at(366)), {});
    assert.equal(
      isLive(renewed.after, ids.backingEntitlement("rails_legacy_subscription", "7801", PERSON)),
      false,
    );
    assert.equal(renewed.plan.coveredLegacy[0]?.accountGrantEndsAt, at(366));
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
    for (const line of [plan("active", at(30)), seatElsewhere]) {
      const source = railsExport([line], NOW, [], []);
      assert.deepEqual(source.orphanRailsUserIds, [PERSON]);
      const { ops } = analyze(source, written(at(366)), NOW).plan;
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

  void test("an apply refuses a list that got too old", () => {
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
      gate: { pass: true, failures: [] },
    };
    assert.deepEqual(applyRefusals({ ...input, exhaustedCapturedAtMs: NOW - 120 * 60_000 }), []);
    assert.match(
      applyRefusals({ ...input, exhaustedCapturedAtMs: NOW - 121 * 60_000 }).join(),
      /exhausted-retry list is 121 minutes old/,
    );
  });
});
