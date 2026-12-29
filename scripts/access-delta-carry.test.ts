// `--carry-bare-pro`: people a person checked get the same grant as a recently
// active bare `pro` holder, and nobody active is left without access unseen.
// Pure tests; the MySQL suite in access-delta.test.ts runs the command itself.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  PLAN_OVER_DAYS,
  parseCarryBarePro,
  planIsOver,
  type CarryRefusal,
} from "../apps/web/src/access/bare-pro-carry";
import { NOBODY_BLOCKED } from "../apps/web/src/access/blocked-people";
import {
  projectionIds,
  simulateApply,
  type CbEntitlement,
  type CbSnapshot,
} from "../apps/web/src/access/rails-access-delta";
import {
  gateInputsDiff,
  parsePlan,
  serializePlan,
} from "../apps/web/src/access/rails-access-delta-plan";
import { carriedWithGrant, carryProblems } from "./access-delta-active-access";
import {
  analysisForUsers,
  analyze,
  defaultGateInputs,
  railsIdListSha256,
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
import { backingGrant, ids, member, proHolder, subscription } from "./access-delta.fixtures";

const BARE_ROW = projectionIds.entitlement(`rails_bare_pro_active:${PERSON}`);
const PLAN = "9501";
const ACCOUNT = "7501";
const OTHER = "302";

/** The plan with these people on it, each with a seat unless told otherwise. */
const plan = (status: string, ends: string | null, people = [PERSON], seat = true): Line =>
  subscription(
    PLAN,
    ACCOUNT,
    status,
    people.length,
    ends ?? "",
    people.map((person, index) =>
      member(`850${index + 1}`, person, { member: seat, owner: index === 0 }),
    ),
  );
/** Long over, although Rails still calls it active. */
const over = plan("active", at(-900));
const legacy = (person = PERSON): Line =>
  backingGrant("legacy_subscription", "7801", person, { currentPeriodEnd: at(-800).slice(0, 10) });
const legacyRow = ids.backingEntitlement("rails_legacy_subscription", "7801", PERSON);
const managed = (heldReason: string, currentPeriodEnd?: string): Line => ({
  ...backingGrant(
    "managed_subscription",
    "7702",
    PERSON,
    currentPeriodEnd === undefined ? {} : { currentPeriodEnd },
  ),
  heldReason,
});
/** The grant writer has the plan. */
const onWriter = (snapshot: CbSnapshot): CbSnapshot => ({ ...snapshot, mappedSourceIds: [PLAN] });
const lastSeen = (person: string, days: number | null): Line => ({
  ...proHolder(person),
  lastSignInOn: days === null ? null : at(days).slice(0, 10),
});
const signedIn = (days: number | null) => lastSeen(PERSON, days);

const edit = (
  snapshot: CbSnapshot,
  change: (row: CbEntitlement) => Partial<CbEntitlement>,
): CbSnapshot => ({
  ...snapshot,
  entitlements: snapshot.entitlements.map((row) => Object.assign({}, row, change(row))),
});
/** CourseBuilder with everything these lines give, ending then where an end is given. */
function given(lines: readonly Line[], people = [PERSON], expiresAt?: string): CbSnapshot {
  const { after } = run(lines, EMPTY, { people, pro: [] });
  return expiresAt === undefined ? after : edit(after, () => ({ expiresAt }));
}
const ended = (days = -3) => given([plan("active", at(30))], [PERSON], at(days));

const reasons = (result: Run): readonly (readonly [string, CarryRefusal])[] =>
  result.analysis.carryProblems.map((entry) => [entry.railsUserId, entry.reason] as const);
const failures = (result: Run, inputs = {}) => receipt(result, inputs).gate.failures;
const alarm = (result: Run) => receipt(result).proCrossCheck.activeWithoutAccess;
const live = (snapshot: CbSnapshot) =>
  snapshot.entitlements.filter((row) => row.deletedAt === null).map((row) => row.sourceType);
/** A yes to `--accept-carry-not-signed-in` for these people. */
const saysYes = (railsUserIds: readonly string[]) => ({
  acceptCarryNotSignedIn: railsIdListSha256(railsUserIds),
});
const section = (result: Run) => receipt(result).proCrossCheck.carried.notSignedIn;
const read = (text: string) => [...parseCarryBarePro(text)];
const carry = [PERSON];
/** The same line, with their plan named as canceled at Stripe. */
const seen = [`${PERSON} ${PLAN}`];

/** Refused for this reason alone, with no grant, and the gate says so. */
function assertRefused(result: Run, reason: CarryRefusal, granted = false) {
  assert.deepEqual(reasons(result), [[PERSON, reason]]);
  assert.match(failures(result).join(), new RegExp(`1 problems with people .*${reason} 1`));
  assert.equal(
    result.after.entitlements.some((row) => row.id === BARE_ROW && row.deletedAt === null),
    granted,
  );
  assert.equal(alarm(result).count, 0, "on the list, so one question about them is enough");
}

void describe("somebody on the list gets the grant a recently active holder gets", () => {
  void test("an old plan Rails still calls active gave them nothing: now they have Pro, without an end", () => {
    const without = run([over]);
    assert.deepEqual(without.plan.ops, []);
    assert.equal(alarm(without).count, 1);

    const result = run([over], EMPTY, { carry });
    assert.deepEqual(result.analysis.carryProblems, []);
    assert.deepEqual(failures(result), []);
    assert.equal(hasPro(result.after, NOW + 4000 * DAY), true);
    // Row for row what somebody gets who has nothing else in the export.
    const usual = run([]).after.entitlements;
    assert.deepEqual(result.after.entitlements, usual);
    assert.equal(usual.length, 1);
    const { carried, bareProActive } = receipt(result).proCrossCheck;
    assert.deepEqual([carried.count, carried.given, bareProActive.count], [1, 1, 1]);
    assert.equal(receipt(result).backingGrants.bySourceType.rails_bare_pro_active, 1);
  });

  void test("nobody else on that plan gets anything", () => {
    const people = [PERSON, OTHER];
    const lines = [plan("active", at(-900), people)];
    const result = run(lines, EMPTY, { people, carry });
    assert.deepEqual(
      result.plan.ops.flatMap((op) => (op.kind === "user_create" ? [op.railsUserId] : [])),
      [PERSON],
    );
    assert.deepEqual(
      alarm(result).people.map((person) => person.railsUserId),
      [OTHER],
    );
  });

  void test("an old open grant goes and the new one comes: no moment without access", () => {
    const { after } = run([]);
    const seeded: CbSnapshot = {
      ...EMPTY,
      users: after.users,
      entitlements: [legacyEntitlement(after)],
    };
    assert.equal(hasPro(seeded, NOW), true);
    const lost = run([legacy(), over], seeded);
    assert.equal(hasPro(lost.after, NOW), false, "without the list they lose it");

    const result = run([legacy(), over], seeded, { carry });
    assert.deepEqual(failures(result), []);
    const kinds = result.plan.ops.map((op) => op.kind);
    assert.ok(kinds.indexOf("entitlement_grant") < kinds.indexOf("entitlement_revoke"));
    // One op per transaction is the smallest batch there is.
    result.plan.ops.reduce((snapshot, op) => {
      const next = simulateApply(snapshot, [op], at(0));
      assert.equal(hasPro(next, NOW), true, op.key);
      return next;
    }, seeded);
    assert.equal(isLive(result.after, legacyRow), false);
    assert.deepEqual(live(result.after), ["rails_bare_pro_active"]);
    // The same ops as without the list, and the grant on top.
    const extra = result.plan.ops.filter(
      (op) => !lost.plan.ops.some((other) => other.key === op.key),
    );
    assert.deepEqual(
      extra.map((op) => op.kind),
      ["entitlement_grant"],
    );
  });

  void test("a managed team that stopped paying doesn't hold them any more", () => {
    const lines = [managed("cancelled", at(-400).slice(0, 10))];
    const held = run(lines);
    assert.equal(held.plan.heldManagedSubscriptions.length, 1);
    assert.equal(alarm(held).count, 1, "held means nothing given, so it shows");
    const result = run(lines, EMPTY, { carry });
    assert.deepEqual(result.plan.heldManagedSubscriptions, []);
    assert.deepEqual(failures(result), []);
    assert.equal(hasPro(result.after, NOW + DAY), true);
  });

  void test("somebody who would get it anyway isn't given it twice", () => {
    const result = run([], EMPTY, { carry });
    assert.deepEqual(result.plan.ops, run([]).plan.ops);
    assert.equal(receipt(result).proCrossCheck.bareProActive.count, 1);
  });

  void test("a second run changes nothing, with the list or without it", () => {
    const seeds = [
      [over],
      [legacy(), over],
      [managed("cancelled", at(-400).slice(0, 10))],
      [managed("no_period_end")],
    ];
    for (const lines of seeds) {
      const first = run(lines, EMPTY, { carry });
      assert.deepEqual(failures(first), []);
      const again = run(lines, first.after, { carry });
      assert.deepEqual(again.plan.ops, []);
      assert.deepEqual(again.analysis.carryProblems, [], "their own grant is no other access");
      const later = run(lines, first.after);
      assert.deepEqual(later.plan.ops, []);
      assert.equal(hasPro(later.after, NOW + 4000 * DAY), true);
      assert.equal(alarm(later).count, 0);
    }
  });
});

/** The live old grant, alone, as the July import left it. */
function legacyEntitlement(snapshot: CbSnapshot): CbEntitlement {
  const user = snapshot.users.find((entry) => entry.legacyRailsUserId === PERSON);
  return {
    id: legacyRow,
    entitlementType: "egghead_all_access_subscription",
    userId: user?.id ?? ids.user(PERSON),
    organizationId: null,
    organizationMembershipId: null,
    sourceType: "rails_legacy_subscription",
    sourceId: `7801:${PERSON}`,
    metadata: { railsUserId: PERSON },
    expiresAt: null,
    deletedAt: null,
  };
}

void describe("the tool checks everybody on the list itself", () => {
  void test("not in the export, deleted in Rails, or without the pro role", () => {
    assertRefused(run([], EMPTY, { people: [OTHER], carry }), "not_in_export");
    assertRefused(run([over], EMPTY, { people: [], pro: [PERSON], carry }), "deleted_in_rails");
    assertRefused(run([over], EMPTY, { pro: [], carry }), "not_pro_in_rails");
  });

  void test("the last sign-in has to be inside the window, to the day", () => {
    const seenOn = (days: number | null) => run([over, signedIn(days)], EMPTY, { pro: [], carry });
    assert.deepEqual(reasons(seenOn(-364)), []);
    for (const days of [-366, null]) assertRefused(seenOn(days), "not_signed_in_lately");
  });

  void test("other access after the plan, now or for a while, is refused", () => {
    const gift = backingGrant("gift", "7901", PERSON, { expiresAt: at(5) });
    assertRefused(run([over, gift], EMPTY, { carry }), "has_other_access", true);
    // Their own running plan, which Rails dates.
    assertRefused(run([plan("active", at(20))], EMPTY, { carry }), "plan_not_over");
    assertRefused(run([plan("active", at(20))], EMPTY, { carry: seen }), "plan_not_over");
    // A grant CourseBuilder sold them itself.
    const user = given([over], [PERSON]).users;
    const { after } = run([]);
    const own = Object.assign({}, legacyEntitlement(after), {
      id: "stripe_ent_fixture",
      sourceType: "stripe_subscription",
      sourceId: "fixture",
      expiresAt: at(9),
    });
    const bought = { ...EMPTY, users: user.length > 0 ? user : after.users, entitlements: [own] };
    assertRefused(run([over], bought, { carry }), "has_other_access", true);
  });

  void test("a managed grant without a date still gives access, so it stays and they are refused", () => {
    const before = edit(run([managedPaid()]).after, () => ({ expiresAt: null }));
    const lines = [managed("no_period_end")];
    const result = run(lines, before, { carry });
    assertRefused(result, "has_other_access");
    assert.deepEqual(result.after, run(lines, before).after, "and nothing about it changes");
    // They passed the first check, but the grant isn't there, so it isn't counted.
    assert.equal(result.plan.carry.given.size, 1);
    assert.equal(receipt(result).proCrossCheck.carried.given, 0);
  });

  void test("other access on a second account of theirs is refused too", () => {
    const { after } = run([]);
    const linked = after.users[0];
    assert.ok(linked);
    // Linked by Rails id under an older address; the other has the one Rails knows.
    const older = Object.assign({}, linked, { email: "older@example.test" });
    const second = Object.assign({}, linked, { id: "cb-second", legacyRailsUserId: null });
    const bought = Object.assign({}, legacyEntitlement(after), {
      id: "stripe_ent_fixture",
      userId: second.id,
      sourceType: "stripe_subscription",
      sourceId: "fixture",
    });
    const source = railsExport([over]);
    const list = parseCarryBarePro(PERSON);
    const check = (entitlements: CbEntitlement[]) =>
      analyze(source, { ...EMPTY, users: [older, second], entitlements }, NOW, {
        carryBarePro: list,
      }).carryProblems.map((entry) => entry.reason);
    assert.deepEqual(check([bought]), ["has_other_access"]);
    assert.deepEqual(check([]), []);
    // The grant goes to one account, and they may sign in with the other.
    const both = { ...EMPTY, users: [older, second] };
    const analysis = analyze(source, both, NOW, { carryBarePro: list });
    assert.deepEqual(
      analysis.partlyServed.map((person) => [person.accounts, person.accountsWithAccess]),
      [[2, 1]],
    );
    assert.deepEqual(analysis.activeWithoutAccess, []);
  });

  void test("the account the plan matched counts, however it was found", () => {
    const { source, plan: made, after } = run([over], EMPTY, { carry });
    const unlinked = {
      ...after,
      users: after.users.map((user) =>
        Object.assign({}, user, { legacyRailsUserId: null, email: "elsewhere@example.test" }),
      ),
    };
    assert.deepEqual(carriedWithGrant(source, made, unlinked, NOW), [PERSON]);
    assert.deepEqual(
      carriedWithGrant(source, { ...made, identities: new Map() }, unlinked, NOW),
      [],
    );
  });

  void test("somebody else's grant on an account with their address isn't theirs", () => {
    const people = [PERSON, OTHER];
    const lines = [plan("active", at(-900), people)];
    const list = [PERSON, OTHER];
    const { source, plan: made, after } = run(lines, EMPTY, { people, carry: list });
    assert.deepEqual(carriedWithGrant(source, made, after, NOW), list);
    // The other one's account has this person's address, and this person has no account.
    const address = after.users.find((user) => user.legacyRailsUserId === PERSON)?.email;
    const taken = {
      ...after,
      users: after.users
        .filter((user) => user.legacyRailsUserId === OTHER)
        .map((user) => Object.assign({}, user, { email: address })),
      entitlements: after.entitlements.filter((row) => row.sourceId === OTHER),
    };
    assert.deepEqual(carriedWithGrant(source, made, taken, NOW), [OTHER]);
    // Nor is a row for the other one on an account that is nobody's yet.
    const swapped = {
      ...after,
      users: after.users.map((user) => Object.assign({}, user, { legacyRailsUserId: null })),
      entitlements: after.entitlements.map((row) => Object.assign({}, row, { sourceId: OTHER })),
    };
    assert.deepEqual(carriedWithGrant(source, made, swapped, NOW), [OTHER]);
  });

  void test("two sign-in lines for one person: the later one counts, on the list and off it", () => {
    for (const days of [
      [-400, -20],
      [-20, -400],
      [-20, -30],
    ] as const) {
      const lines = days.map((day) => signedIn(day));
      const listed = run([over, ...lines], EMPTY, { pro: [], carry });
      assert.deepEqual(reasons(listed), []);
      assert.equal(receipt(listed).proCrossCheck.bareProActive.count, 1);
      const usual = run(lines, EMPTY, { pro: [] });
      assert.equal(hasPro(usual.after, NOW), true);
      assert.equal(receipt(usual).proCrossCheck.bareProActive.count, 1);
      const left = alarm(run([over, ...lines], EMPTY, { pro: [] }));
      const latest = at(Math.max(...days)).slice(0, 10);
      assert.deepEqual(
        left.people.map((person) => person.lastSignInOn),
        [latest],
      );
    }
  });

  void test("somebody the import can't match to an account", () => {
    // Two Rails accounts with one address: the lower id has it.
    const source = railsExport([plan("active", at(-900), [PERSON, OTHER])], NOW, [PERSON, OTHER]);
    const same = {
      ...source,
      users: source.users.map((user) => Object.assign({}, user, { email: "same@example.test" })),
    };
    const analysis = analyze(same, EMPTY, NOW, {
      carryBarePro: parseCarryBarePro(`${PERSON}\n${OTHER}`),
    });
    assert.deepEqual(
      analysis.carryProblems.map((entry) => [entry.railsUserId, entry.reason]),
      [[OTHER, "identity_unresolved"]],
    );
  });

  void test("a grant that isn't there after the plan is a problem, whatever the plan says", () => {
    const { source, plan: made, after } = run([over], EMPTY, { carry });
    assert.deepEqual(carryProblems(source, made, after, NOW), []);
    assert.deepEqual(carriedWithGrant(source, made, after, NOW), [PERSON]);
    const gone = edit(after, () => ({ deletedAt: at(0) }));
    assert.deepEqual(
      carryProblems(source, made, gone, NOW).map((entry) => entry.reason),
      ["not_given"],
    );
    assert.deepEqual(carriedWithGrant(source, made, gone, NOW), []);
  });

  void test("every problem shows in one run, and the others still get theirs", () => {
    const people = [PERSON, OTHER];
    const lines = [plan("active", at(-900), people)];
    const result = run(lines, EMPTY, { people, pro: [PERSON], carry: ["999", OTHER, PERSON] });
    assert.deepEqual(reasons(result), [
      [OTHER, "not_pro_in_rails"],
      ["999", "not_in_export"],
    ]);
    assert.equal(hasPro(result.after, NOW), true);
    assert.match(failures(result).join(), /not_pro_in_rails 1, not_in_export 1/);
  });
});

function managedPaid(): Line {
  return backingGrant("managed_subscription", "7702", PERSON, {
    currentPeriodEnd: at(20).slice(0, 10),
  });
}

void describe("every plan of theirs has to be over", () => {
  const mapped = onWriter;
  const elsewhere = subscription("9601", "7601", "active", 1, at(40), [
    member("8601", OTHER, { member: true, owner: true }),
  ]);
  const people = [PERSON, OTHER];
  const quiet = { people, pro: [PERSON], carry };

  void test("on a writer's plan without a seat: given, so not listed as left out", () => {
    const line = plan("past_due", at(-900), [PERSON], false);
    const left = run([line], mapped(EMPTY)).plan.writerPlans.barePro;
    assert.deepEqual(left, [{ railsUserId: PERSON, railsAccountSubscriptionIds: [PLAN] }]);
    const result = run([line], mapped(EMPTY), { carry: seen });
    assert.deepEqual([...result.plan.carry.given], [PERSON]);
    assert.deepEqual(result.plan.writerPlans.barePro, []);
  });

  void test("a plan nobody looked up passes only as Rails' own, active, and ended long ago", () => {
    for (const seat of [true, false]) {
      for (const before of [EMPTY, ended()]) {
        const lines = [plan("active", at(-61), [PERSON], seat)];
        assert.deepEqual(failures(run(lines, before, { carry })), []);
      }
      for (const line of [
        plan("active", at(-59), [PERSON], seat),
        plan("active", null, [PERSON], seat),
        plan("past_due", at(-10), [PERSON], seat),
        plan("past_due", at(-900), [PERSON], seat),
        plan("unpaid", at(-900), [PERSON], seat),
        plan("past_due", at(20), [PERSON], seat),
      ]) {
        const result = run([line], EMPTY, { carry });
        // Without a seat they get the usual grant, list or not. The gate still stops the run.
        assertRefused(result, "plan_not_over", !seat);
        assert.deepEqual(result.analysis.carryProblems[0]?.railsAccountSubscriptionIds, [PLAN]);
      }
    }
    for (const before of [mapped(EMPTY), mapped(ended())])
      assertRefused(run([over], before, { carry }), "plan_not_over");
  });

  void test("a plan somebody saw canceled at Stripe passes, whatever Rails calls it", () => {
    for (const line of [
      plan("past_due", at(-900)),
      plan("unpaid", at(-900)),
      plan("active", at(-1)),
      plan("active", null),
    ]) {
      for (const before of [EMPTY, mapped(EMPTY), mapped(ended())]) {
        const result = run([line], before, { carry: seen });
        assert.deepEqual(failures(result), []);
        assert.deepEqual(result.plan.writerPlans.barePro, [], "given, so not listed as left out");
        assert.equal(hasPro(result.after, NOW + 4000 * DAY), true);
        const again = run([line], { ...result.after, mappedSourceIds: before.mappedSourceIds });
        assert.deepEqual(again.plan.ops, [], "the next import keeps it without the list");
      }
    }
  });

  void test("nor does the list talk past a period Rails has as running", () => {
    const running = plan("active", at(20));
    // No grant is open, and the writer has the plan or not: nothing else would refuse.
    const usual = {
      seenCanceled: true,
      hasOpenGrant: false,
      exhausted: false,
      endMs: NOW + DAY,
    };
    for (const mappedPlan of [true, false]) {
      for (const railsStatus of ["active", "trialing"])
        assert.equal(planIsOver({ ...usual, railsStatus, mapped: mappedPlan }, NOW), false);
      for (const [railsStatus, endMs] of [
        ["active", NOW],
        ["trialing", NOW - DAY],
        ["active", Number.NaN],
        ["past_due", NOW + DAY],
      ] as const)
        assert.equal(planIsOver({ ...usual, railsStatus, endMs, mapped: mappedPlan }, NOW), true);
    }
    // Without a seat they get nothing from it, so only this rule can refuse them.
    for (const seat of [true, false]) {
      const line = plan("active", at(20), [PERSON], seat);
      const result = run([line], EMPTY, { carry: seen });
      assert.ok(reasons(result).some(([, reason]) => reason === "plan_not_over"));
      assert.match(failures(result).join(), /plan_not_over 1/);
    }
    assert.ok(reasons(run([running], mapped(EMPTY), { carry: seen })).length > 0);
  });

  void test("the list doesn't talk past an open grant of the plan, also a colleague's", () => {
    const seats = [plan("active", at(30), people)];
    const team = edit(given(seats, people, at(-3)), (row) =>
      row.metadata["railsUserId"] === OTHER ? { expiresAt: at(12) } : {},
    );
    for (const named of [carry, seen]) {
      const result = run([plan("active", at(-90), people)], mapped(team), {
        ...quiet,
        carry: named,
      });
      assertRefused(result, "plan_not_over");
    }
    // A ruling for Rails doesn't open the way either.
    const ruled = { ...quiet, rulings: { [PLAN]: "rails" } } as const;
    const retry = run([plan("past_due", at(-900))], mapped(ended()), ruled);
    assert.deepEqual(reasons(retry), [[PERSON, "plan_not_over"]]);
  });

  void test("nor past a renewal Stripe gave up on", () => {
    for (const named of [carry, seen]) {
      const result = run([over], EMPTY, { carry: named, exhausted: [PLAN] });
      assertRefused(result, "plan_not_over");
      const gone = run([elsewhere], ended(), { ...quiet, carry: named, exhausted: [PLAN] });
      assertRefused(gone, "plan_not_over");
    }
  });

  void test("a plan only a grant knows: refused, unless somebody saw it canceled", () => {
    const closed = edit(ended(), () => ({ deletedAt: at(-2) }));
    const linkOnly = edit(ended(), (row) => ({
      metadata: Object.fromEntries(
        Object.entries(row.metadata).filter(([key]) => key !== "railsUserId"),
      ),
    }));
    // Their name is on the closed grant of an account that isn't linked any more.
    const unlinked = edit(ended(), () => ({ deletedAt: at(-2), userId: "cb-somebody-else" }));
    for (const before of [ended(), closed, linkOnly, unlinked]) {
      for (const snapshot of [before, mapped(before)]) {
        const result = run([elsewhere], snapshot, quiet);
        assert.deepEqual(reasons(result), [[PERSON, "plan_not_over"]]);
        assert.deepEqual(result.analysis.carryProblems[0]?.railsAccountSubscriptionIds, [PLAN]);
        const looked = run([elsewhere], snapshot, { ...quiet, carry: seen });
        assert.deepEqual(failures(looked), []);
        assert.equal(hasPro(looked.after, NOW + 4000 * DAY), true);
      }
    }
    // Or they are in that team here, without a grant of their own.
    const teamOnly = {
      ...ended(),
      entitlements: ended().entitlements.filter((row) => row.userId === null),
    };
    assert.deepEqual(reasons(run([elsewhere], mapped(teamOnly), quiet)), [
      [PERSON, "plan_not_over"],
    ]);
    assert.deepEqual(reasons(run([elsewhere], mapped(teamOnly), { ...quiet, carry: seen })), []);
  });

  void test("a team's closed grant is a plan of everybody with a seat there, also a closed one", () => {
    const before = ended();
    const source = railsExport([elsewhere], NOW, people, [PERSON]);
    type Seat = CbSnapshot["memberships"][number];
    /** Only the team's grant is left of the plan, and `change` says what their seat is like. */
    const check = (
      change: (seat: Seat) => Partial<Seat>,
      more: Partial<CbSnapshot> = {},
      { from = source, list = carry } = {},
    ) => {
      const { entitlements } = edit(before, () => ({ deletedAt: at(-2) }));
      const snapshot = {
        ...before,
        entitlements: entitlements.filter((row) => row.userId === null),
        memberships: before.memberships.map((seat) => Object.assign({}, seat, change(seat))),
        ...more,
      };
      assert.equal(snapshot.entitlements.length, 1);
      return analyze(from, snapshot, NOW, {
        carryBarePro: parseCarryBarePro(list.join("\n")),
      }).carryProblems.map((entry) => entry.reason);
    };
    assert.deepEqual(
      check(() => ({})),
      ["plan_not_over"],
    );
    assert.deepEqual(
      check(() => ({}), {}, { list: seen }),
      [],
      "named",
    );
    // A closed seat can have closed with the plan, so it doesn't say that they weren't on it.
    const closed = before.memberships.map(({ fields, ...seat }) =>
      Object.assign(seat, { fields: { ...fields, hasAccountMemberRole: false } }),
    );
    assert.deepEqual(
      check(() => ({}), { memberships: closed }),
      ["plan_not_over"],
    );
    // A plan in the export has its people there. They aren't on it any more.
    const running = railsExport([plan("active", at(40), [OTHER])], NOW, people, [PERSON]);
    assert.deepEqual(
      check(() => ({}), { memberships: closed }, { from: running }),
      [],
    );
    // Their Rails id can be on the seat alone or on the account alone, or on neither.
    const users = before.users.map((user) => Object.assign({}, user, { legacyRailsUserId: null }));
    const named =
      (legacyRailsUserId: string | null) =>
      ({ fields }: Seat) => ({ fields: { ...fields, legacyRailsUserId } });
    assert.deepEqual(
      check(() => ({}), { users }),
      ["plan_not_over"],
    );
    assert.deepEqual(check(named(null)), ["plan_not_over"]);
    assert.deepEqual(check(named(null), { users }), ["plan_not_over"], "only their address");
    assert.deepEqual(check(named(OTHER), { users }), [], "somebody else's seat");
    // Only a colleague's grant is left, and it keeps its team where the bridge writes it.
    const entitlements = before.entitlements
      .filter((row) => row.userId === null)
      .map((row) =>
        Object.assign({}, row, {
          deletedAt: at(-2),
          userId: "cb-colleague",
          organizationId: null,
          metadata: { railsUserId: OTHER, bridgeOrganizationId: row.organizationId },
        }),
      );
    assert.deepEqual(
      check(() => ({}), { entitlements }),
      ["plan_not_over"],
    );
    // In the export without an account or without any members, a plan names nobody.
    for (const railsAccountId of [null, ACCOUNT]) {
      const empty = Object.assign({}, plan("past_due", at(-900)), { railsAccountId, members: [] });
      const from = railsExport([empty], NOW, people, [PERSON]);
      assert.deepEqual(
        check(() => ({}), {}, { from }),
        ["plan_not_over"],
        `account ${railsAccountId}`,
      );
    }
    // Somebody on the block list is left out of the import, but the export did name them.
    const blocked = { ...NOBODY_BLOCKED, railsUserIds: [OTHER] };
    assert.deepEqual(
      check(() => ({}), { memberships: closed, blocked }, { from: running }),
      [],
    );
    // A seat in another team makes nothing theirs.
    assert.deepEqual(
      check(() => ({ organizationId: "another-team" })),
      [],
    );
  });

  void test("a closed grant on an account that only has their address is a plan of theirs too", () => {
    const source = railsExport([elsewhere], NOW, people, [PERSON]);
    /** What stops them when the closed grant names `onGrant`, on an account linked to `linked`. */
    const check = (onGrant: string | null, linked: string | null, list = carry) => {
      const before = edit(ended(), (row) => ({
        deletedAt: at(-2),
        metadata: { ...row.metadata, railsUserId: onGrant },
      }));
      const account = { legacyRailsUserId: linked, email: `u${PERSON}@example.test` };
      const users = before.users.map((user) => Object.assign({}, user, account));
      // No seat: that makes it theirs too, and this is about the grant alone.
      return analyze(source, { ...before, users, memberships: [] }, NOW, {
        carryBarePro: parseCarryBarePro(list.join("\n")),
      }).carryProblems.map((entry) => entry.reason);
    };
    assert.deepEqual(check(null, null), ["plan_not_over"]);
    assert.deepEqual(check(null, null, seen), [], "named, and not called somebody else's");
    assert.deepEqual(check("", null), ["plan_not_over"], "an empty id names nobody");
    assert.deepEqual(check(OTHER, PERSON), ["plan_not_over"], "linked to them: whoever it names");
    // Somebody else's name is on the grant, or the account is linked to them.
    assert.deepEqual(check(OTHER, null), []);
    assert.deepEqual(check(null, OTHER), ["identity_unresolved"], "no plan of theirs");
  });

  void test("naming one plan says nothing about another", () => {
    const second = subscription("9502", "7502", "past_due", 1, at(-900), [
      member("8509", PERSON, { member: true, owner: true }),
    ]);
    const lines = [plan("past_due", at(-900)), second];
    const result = run(lines, EMPTY, { carry: seen });
    assertRefused(result, "plan_not_over");
    assert.deepEqual(result.analysis.carryProblems[0]?.railsAccountSubscriptionIds, ["9502"]);
    assert.deepEqual(reasons(run(lines, EMPTY, { carry: [`${PERSON} 9502 ${PLAN}`] })), []);
  });

  void test("a plan one person names isn't named for a colleague on it", () => {
    const lines = [plan("past_due", at(-900), people)];
    const both = [`${PERSON} ${PLAN}`, OTHER];
    const result = run(lines, EMPTY, { people, carry: both });
    assert.deepEqual(reasons(result), [[OTHER, "plan_not_over"]]);
    assert.deepEqual([...result.plan.carry.given], [PERSON]);
  });

  void test("somebody else's plan is refused, in the export or on a grant; an unknown one is only listed", () => {
    const wrong = { ...quiet, carry: [`${PERSON} 9601`] };
    const inExport = run([over, elsewhere], EMPTY, wrong);
    assertRefused(inExport, "plan_not_theirs");
    assert.deepEqual(inExport.analysis.carryProblems[0]?.railsAccountSubscriptionIds, ["9601"]);
    const colleague = given([plan("active", at(30), [OTHER])], people, at(-3));
    assert.deepEqual(reasons(run([elsewhere], colleague, { ...quiet, carry: seen })), [
      [PERSON, "plan_not_theirs"],
    ]);
    const unknown = run([over, elsewhere], EMPTY, { ...quiet, carry: [`${PERSON} 9999`] });
    assert.deepEqual(failures(unknown), []);
    const { unknownPlans } = receipt(unknown).proCrossCheck.carried;
    assert.deepEqual(unknownPlans, { count: 1, railsAccountSubscriptionIds: ["9999"] });
    // A slip of the pen opens nothing: the plan that was meant still counts.
    const both = run([plan("past_due", at(-900)), elsewhere], EMPTY, wrong);
    assert.deepEqual(reasons(both), [
      [PERSON, "plan_not_over"],
      [PERSON, "plan_not_theirs"],
    ]);
  });

  void test("the limit is to the moment", () => {
    const limit = NOW - PLAN_OVER_DAYS * DAY;
    const usual = {
      seenCanceled: false,
      railsStatus: "active",
      endMs: limit - 1,
      hasOpenGrant: false,
      mapped: false,
      exhausted: false,
    };
    assert.equal(planIsOver(usual, NOW), true);
    for (const change of [
      { endMs: limit },
      { endMs: Number.NaN },
      { railsStatus: "past_due" },
      { railsStatus: null },
      { hasOpenGrant: true },
      { mapped: true },
      { exhausted: true },
    ])
      assert.equal(planIsOver({ ...usual, ...change }, NOW), false, JSON.stringify(change));
  });
});

function leftWithout(
  source: ReturnType<typeof railsExport>,
  user: CbSnapshot["users"][number],
  entitlements: readonly CbEntitlement[],
) {
  const snapshot = { ...EMPTY, users: [user], entitlements };
  return analyze(source, snapshot, NOW).activeWithoutAccess.length;
}

void describe("nobody active is left without access unseen", () => {
  void test("each one is on the list, accepted by name, or stops the run", () => {
    const people = [PERSON, OTHER];
    const lines = [plan("active", at(-900), people)];
    const both = run(lines, EMPTY, { people });
    const list = alarm(both);
    assert.deepEqual(
      list.people.map((person) => [person.railsUserId, person.railsAccountSubscriptionIds]),
      [
        [PERSON, [PLAN]],
        [OTHER, [PLAN]],
      ],
    );
    assert.equal(list.sha256, railsIdListSha256([OTHER, PERSON]));
    assert.match(failures(both).join(), /2 people Rails calls pro signed in/);
    assert.deepEqual(failures(both, { acceptActiveWithoutAccess: list.sha256 }), []);
    // Somebody new changes the list, also when the number stays the same.
    const one = run(lines, EMPTY, { people, carry });
    const other = railsIdListSha256([PERSON]);
    assert.equal(failures(one, { acceptActiveWithoutAccess: list.sha256 }).length, 1);
    assert.equal(failures(one, { acceptActiveWithoutAccess: other }).length, 1);
    assert.deepEqual(failures(one, { acceptActiveWithoutAccess: alarm(one).sha256 }), []);
  });

  void test("it reads what they have after the plan, not what the plan says about them", () => {
    // Access that isn't Rails' at all, matched by address alone.
    const { after } = run([]);
    const user = Object.assign({}, after.users[0], { legacyRailsUserId: null });
    const bought = Object.assign({}, legacyEntitlement(after), {
      id: "stripe_ent_fixture",
      sourceType: "stripe_subscription",
      sourceId: "fixture",
    });
    const source = [over];
    const snapshot = (row: CbEntitlement): CbSnapshot => ({
      ...EMPTY,
      users: [user],
      entitlements: [row],
    });
    assert.equal(alarm(run(source, snapshot(bought))).count, 0);
    const lapsed = [{ expiresAt: at(-1) }, { expiresAt: at(0) }, { deletedAt: at(-1) }];
    for (const change of lapsed) {
      assert.equal(alarm(run(source, snapshot(Object.assign({}, bought, change)))).count, 1);
    }
  });

  void test("access counts by Rails id or by address, also for somebody the plan leaves out", () => {
    // A held managed member: the plan doesn't touch or match them at all.
    const source = railsExport([managed("cancelled", at(-400).slice(0, 10))]);
    const { after } = run([]);
    const account = after.users[0];
    assert.ok(account);
    const bought = Object.assign({}, legacyEntitlement(after), {
      id: "stripe_ent_fixture",
      sourceType: "stripe_subscription",
      sourceId: "fixture",
    });
    const byAddress = Object.assign({}, account, { legacyRailsUserId: null });
    assert.equal(leftWithout(source, byAddress, [bought]), 0);
    const noAddress = {
      ...source,
      users: source.users.map((user) => Object.assign({}, user, { email: null })),
    };
    assert.equal(leftWithout(noAddress, account, [bought]), 0);
    assert.equal(leftWithout(source, byAddress, []), 1);
    assert.equal(leftWithout(noAddress, account, []), 1);
  });

  void test("access of an account that is somebody else's doesn't count, whatever its address", () => {
    const { after } = run([]);
    const account = after.users[0];
    assert.ok(account);
    const bought = Object.assign({}, legacyEntitlement(after), {
      id: "stripe_ent_fixture",
      sourceType: "stripe_subscription",
      sourceId: "fixture",
    });
    const source = railsExport([over]);
    const theirs = Object.assign({}, account, { legacyRailsUserId: "999" });
    assert.equal(leftWithout(source, theirs, [bought]), 1);
    assert.equal(leftWithout(source, account, [bought]), 0);
    // On the list it still refuses them: a person has to look at that account.
    const listed = analyze(
      source,
      {
        ...EMPTY,
        users: [account, Object.assign({}, theirs, { id: "cb-second" })],
        entitlements: [Object.assign({}, bought, { userId: "cb-second" })],
      },
      NOW,
      { carryBarePro: parseCarryBarePro(PERSON) },
    );
    assert.deepEqual(
      listed.carryProblems.map((entry) => entry.reason),
      ["has_other_access"],
    );
  });

  void test("two accounts and access on one of them: on a list of their own, which stops nothing", () => {
    const { after } = run([]);
    const linked = after.users[0];
    assert.ok(linked);
    const older = Object.assign({}, linked, { email: "older@example.test" });
    const second = Object.assign({}, linked, { id: "cb-second", legacyRailsUserId: null });
    const bought = (userId: string) =>
      Object.assign({}, legacyEntitlement(after), {
        id: `stripe_ent_${userId}`,
        userId,
        sourceType: "stripe_subscription",
        sourceId: userId,
      });
    const source = railsExport([over]);
    const left = (entitlements: CbEntitlement[]) => {
      const analysis = analyze(source, { ...EMPTY, users: [older, second], entitlements }, NOW);
      const { gate, proCrossCheck } = receipt({ source, analysis });
      assert.equal(proCrossCheck.partlyServed.count, analysis.partlyServed.length);
      return [
        analysis.activeWithoutAccess.map((person) => person.accounts),
        analysis.partlyServed.map((person) => [person.accounts, person.accountsWithAccess]),
        gate.failures.some((failure) => failure.includes("signed in within")),
      ];
    };
    assert.deepEqual(left([bought(linked.id)]), [[], [[2, 1]], false]);
    assert.deepEqual(left([bought(second.id)]), [[], [[2, 1]], false]);
    assert.deepEqual(left([]), [[2], [], true]);
    assert.deepEqual(left([bought(linked.id), bought(second.id)]), [[], [], false]);
  });

  void test("the window is the one the run was given", () => {
    const source = railsExport([over, signedIn(-40)], NOW, [PERSON], []);
    const count = (bareProActiveDays: number) =>
      analyze(source, EMPTY, NOW, { bareProActiveDays }).activeWithoutAccess.length;
    assert.deepEqual([count(39), count(41)], [0, 1]);
  });

  void test("only active holders count, and a run without grants asks nothing", () => {
    const quiet = run([over, signedIn(-366)], EMPTY, { pro: [] });
    assert.equal(alarm(quiet).count, 0);
    const source = railsExport([over]);
    const identity = analyze(source, EMPTY, NOW, { pass: "identity" });
    assert.deepEqual(identity.activeWithoutAccess, []);
    assert.deepEqual(identity.carryProblems, []);
  });

  void test("a run for chosen people asks about those only", () => {
    const people = [PERSON, OTHER];
    const result = run([plan("active", at(-900), people)], EMPTY, { people });
    const chosen = analysisForUsers(result.analysis, [OTHER]);
    assert.deepEqual(
      chosen.activeWithoutAccess.map((person) => person.railsUserId),
      [OTHER],
    );
  });
});

void describe("an account emptied by an erasure is never carried", () => {
  void test("in Rails or here, also on a second account", () => {
    const emptied = "erased@users.invalid";
    const source = railsExport([over]);
    const { after } = run([]);
    const account = after.users[0];
    assert.ok(account);
    const check = (rails: string | null, users: CbSnapshot["users"]) =>
      analyze(
        {
          ...source,
          users: source.users.map((user) =>
            rails === null ? user : Object.assign({}, user, { email: rails }),
          ),
        },
        { ...EMPTY, users },
        NOW,
        { carryBarePro: parseCarryBarePro(PERSON) },
      ).carryProblems.map((entry) => entry.reason);
    const second = Object.assign({}, account, { id: "cb-second", email: emptied });
    assert.deepEqual(check(null, [account]), []);
    assert.deepEqual(check(emptied, []), ["erased_or_suppressed"]);
    assert.deepEqual(check(null, [account, second]), ["erased_or_suppressed"]);
    // Emptied in Rails alone: the account here still has its old address.
    assert.deepEqual(check(emptied, [account]), ["erased_or_suppressed"]);
    assert.deepEqual(check("user_301_0a1b2c3d@example.com", [account]), ["erased_or_suppressed"]);
    // A recorded change moved them off Rails' address, so the account never gets it.
    const held = analyze(
      {
        ...source,
        users: source.users.map((user) => Object.assign({}, user, { email: emptied })),
      },
      { ...EMPTY, users: [account], movedOffExportEmail: [account.id] },
      NOW,
      { carryBarePro: parseCarryBarePro(PERSON) },
    );
    assert.equal(
      held.plan.ops.some((op) => op.kind === "user_email_update"),
      false,
    );
    assert.deepEqual(
      held.carryProblems.map((entry) => entry.reason),
      ["erased_or_suppressed"],
    );
  });
});

void describe("people on the list without a recent sign-in", () => {
  const people = [PERSON, OTHER];
  /** One long gone, one never seen, and nothing else against either. */
  const long = [lastSeen(PERSON, -900), lastSeen(OTHER, null)];
  const load = (
    lines: readonly Line[],
    options: Parameters<typeof run>[2] = {},
    snapshot = EMPTY,
  ) => run(lines, snapshot, { people, pro: [], carry: people, ...options });
  const bothLate = people.map((id) => [id, "not_signed_in_lately"]);

  void test("a yes to exactly them gives them the grant, and nothing else changes", () => {
    const refused = load(long);
    assert.deepEqual(reasons(refused), bothLate);
    assert.deepEqual(refused.plan.ops, []);
    assert.deepEqual(section(refused), {
      count: 2,
      sha256: railsIdListSha256(people),
      acceptedSha256: null,
      railsUserIds: people,
    });
    assert.match(failures(refused).join(), /2 people .* only if somebody says yes to exactly them/);

    const result = load(long, { notSignedIn: people });
    assert.deepEqual(failures(result, saysYes(people)), []);
    assert.equal(section(result).sha256, section(refused).sha256, "the list stays the same");
    for (const person of people) assert.equal(hasPro(result.after, NOW, person), true);
    assert.equal(receipt(result).proCrossCheck.bareProHolders.count, 0, "given, so not held");
    // Once more with the list, and as the next import does it, without.
    const again = load(long, { notSignedIn: people }, result.after);
    assert.deepEqual(again.plan.ops, []);
    assert.deepEqual(failures(again, saysYes(people)), []);
    assert.deepEqual(run(long, result.after, { people, pro: [] }).plan.ops, []);
  });

  void test("a yes to another list gives nobody anything", () => {
    const one = [lastSeen(PERSON, -900), lastSeen(OTHER, -1)];
    for (const [lines, yes, late] of [
      // Somebody more than the yes names, somebody fewer, and somebody else.
      [long, [PERSON], people],
      [one, people, [PERSON]],
      [one, [OTHER], [PERSON]],
      [long, [], people],
    ] as const) {
      const result = load(lines, { notSignedIn: yes });
      assert.deepEqual(
        reasons(result),
        late.map((id) => [id, "not_signed_in_lately"]),
      );
      for (const id of late)
        assert.equal(result.plan.carry.given.has(id), false, "nor the ones it does name");
      assert.match(failures(result, saysYes(yes)).join(), /the yes is to another list/);
    }
    // Everybody signed in again: the yes is to nobody here, and says so.
    const back = load([lastSeen(PERSON, -1), lastSeen(OTHER, -1)], { notSignedIn: people });
    assert.deepEqual(reasons(back), []);
    assert.match(failures(back, saysYes(people)).join(), /the yes is to another list/);
  });

  void test("a plan that isn't over shows beside the sign-in, and still refuses", () => {
    const lines = [...long, plan("past_due", at(-900))];
    const result = load(lines);
    assert.deepEqual(reasons(result), [
      [PERSON, "not_signed_in_lately"],
      [PERSON, "plan_not_over"],
      [OTHER, "not_signed_in_lately"],
    ]);
    assert.deepEqual(section(result).railsUserIds, [OTHER], "the yes isn't about the first");
    const yes = load(lines, { notSignedIn: [OTHER] });
    assert.deepEqual(reasons(yes), [
      [PERSON, "not_signed_in_lately"],
      [PERSON, "plan_not_over"],
    ]);
    assert.deepEqual([...yes.plan.carry.given], [OTHER]);
    assert.equal(failures(yes, saysYes([OTHER])).length, 1);
    // A yes that names them too is a yes to another list.
    assert.deepEqual([...load(lines, { notSignedIn: people }).plan.carry.given], []);
    // Once a person saw that the plan is over, they are on it.
    const settled = load(lines, { carry: [`${PERSON} ${PLAN}`, OTHER] });
    assert.deepEqual(section(settled).railsUserIds, people);
  });

  void test("somebody else's plan, a blocked address, and no pro role refuse as before", () => {
    const theirs = plan("active", at(-900), [OTHER]);
    const named = load([...long, theirs], { carry: [`${PERSON} ${PLAN}`, OTHER] });
    assert.deepEqual(reasons(named).slice(0, 2), [
      [PERSON, "not_signed_in_lately"],
      [PERSON, "plan_not_theirs"],
    ]);
    const blocked: CbSnapshot = {
      ...EMPTY,
      blocked: { ...NOBODY_BLOCKED, railsUserIds: [PERSON] },
    };
    for (const yes of [[OTHER], people]) {
      const result = load(long, { notSignedIn: yes }, blocked);
      assert.equal(reasons(result)[0]?.[1], "erased_or_suppressed");
      assert.deepEqual(section(result).railsUserIds, [OTHER]);
      assert.equal(result.plan.carry.given.has(PERSON), false);
    }
    const [, never] = long;
    assert.ok(never);
    assert.deepEqual(reasons(load([never], { notSignedIn: people })), [
      [PERSON, "not_pro_in_rails"],
      [OTHER, "not_signed_in_lately"],
    ]);
  });

  void test("what only their grant would run into shows before anybody says yes", () => {
    const gift = backingGrant("gift", "7901", PERSON, { expiresAt: at(5) });
    const before = load([...long, gift]);
    assert.deepEqual(reasons(before), [
      [PERSON, "not_signed_in_lately"],
      [PERSON, "has_other_access"],
      [OTHER, "not_signed_in_lately"],
    ]);
    assert.equal(
      before.plan.ops.some((op) => op.key.endsWith(BARE_ROW)),
      false,
    );
    const after = load([...long, gift], { notSignedIn: people });
    assert.deepEqual(reasons(after), [[PERSON, "has_other_access"]]);
    assert.equal(failures(after, saysYes(people)).length, 1);

    const source = railsExport(long, NOW, people, []);
    const at302 = (email: string) => ({
      ...source,
      users: source.users.map((user) => Object.assign({}, user, { email })),
    });
    const list = { carryBarePro: parseCarryBarePro(people.join("\n")) };
    const found = (email: string, options = {}) =>
      analyze(at302(email), EMPTY, NOW, { ...list, ...options }).carryProblems.map((entry) => [
        entry.railsUserId,
        entry.reason,
      ]);
    // One address for both: the lower id has it.
    const shared = [OTHER, "identity_unresolved"];
    assert.deepEqual(found("same@example.test"), [...bothLate, shared]);
    assert.deepEqual(found("same@example.test", saysYes(people)), [shared]);
    const emptied = found("erased@users.invalid");
    assert.ok(emptied.some(([id, reason]) => id === PERSON && reason === "erased_or_suppressed"));
  });

  void test("somebody off the list with the same address: the dry run with the yes fails", () => {
    // The lower id gets the address, so a grant for that person takes it from the other one.
    const lines = [lastSeen(PERSON, -900), lastSeen(OTHER, -1)];
    const source = railsExport(lines, NOW, people, []);
    const same = {
      ...source,
      users: source.users.map((user) => Object.assign({}, user, { email: "same@example.test" })),
    };
    const gate = (yes: readonly string[] | null) => {
      const inputs = yes === null ? {} : saysYes(yes);
      const analysis = analyze(same, EMPTY, NOW, {
        carryBarePro: parseCarryBarePro(PERSON),
        ...inputs,
      });
      return {
        other: analysis.plan.identities.get(OTHER)?.kind,
        said: receipt({ source: same, analysis }, inputs).gate.failures.join(),
      };
    };
    assert.equal(gate(null).other, "created");
    const yes = gate([PERSON]);
    assert.equal(yes.other, "unresolved");
    assert.match(yes.said, /1 identity conflicts/);
  });

  void test("people in the alarm and on the block list stay there, the same ones", () => {
    const everybody = [...people, "303", "304"];
    const onList: CbSnapshot = {
      ...onWriter(EMPTY),
      blocked: { ...NOBODY_BLOCKED, railsUserIds: ["304"] },
    };
    // 303 signed in yesterday, and their plan's writer says it ended.
    const lines = [
      ...long,
      lastSeen("303", -1),
      lastSeen("304", -1),
      plan("active", at(-900), ["303"]),
    ];
    const both = [null, people].map((yes) => {
      const result = load(
        lines,
        { people: everybody, ...(yes === null ? {} : { notSignedIn: yes }) },
        onList,
      );
      const { activeWithoutAccess, blocked } = receipt(result).proCrossCheck;
      return {
        given: [...result.plan.carry.given],
        alarm: activeWithoutAccess.people,
        blocked: [blocked.sha256, blocked.people],
      };
    });
    const [without, withYes] = both;
    assert.ok(without && withYes);
    assert.deepEqual([without.given, withYes.given], [[], people]);
    assert.deepEqual(
      without.alarm.map((person) => person.railsUserId),
      ["303"],
    );
    assert.deepEqual(withYes.alarm, without.alarm);
    assert.equal(without.blocked[0], railsIdListSha256(["304"]));
    assert.deepEqual(withYes.blocked, without.blocked);
  });

  void test("nobody off the list gets a grant from the yes, or comes into the alarm", () => {
    const quiet = { ...lastSeen("303", -900) };
    const lines = [...long, quiet];
    const everybody = [...people, "303"];
    const without = load(lines, { people: everybody });
    const result = load(lines, { people: everybody, notSignedIn: people });
    assert.deepEqual([...result.plan.carry.given], people);
    assert.equal(
      result.after.entitlements.some((row) => row.metadata["railsUserId"] === "303"),
      false,
    );
    assert.deepEqual([alarm(without).count, alarm(result).count], [0, 0]);
    assert.deepEqual(receipt(result).proCrossCheck.bareProHolders.railsUserIds, ["303"]);
  });
});

void describe("the file and the reviewed plan", () => {
  void test("one person per line with their plans, nobody twice, nothing else", () => {
    assert.deepEqual(read("301\n302\n"), [
      ["301", []],
      ["302", []],
    ]);
    assert.deepEqual(read("301"), [["301", []]]);
    assert.deepEqual(read("301 9501 9502\n302\n"), [
      ["301", ["9501", "9502"]],
      ["302", []],
    ]);
    for (const text of [
      "",
      "\n",
      "301\n\n302\n",
      "301 \n",
      " 301\n",
      "301  9501\n",
      "301\t9501\n",
      "301 09501\n",
      "301 9501=canceled\n",
      "301,\n",
      "0301\n",
      "x\n",
      "301\r\n",
    ])
      assert.throws(() => read(text), /line \d+: expected a Rails user id/, JSON.stringify(text));
    assert.throws(() => read("301\n302\n301 9501\n"), /names somebody twice/);
    assert.throws(() => read("301\n302 9501 9501\n"), /line 2 names a plan twice/);
    assert.throws(
      () => read("301\nu302@example.test\n"),
      (error) => {
        assert.ok(error instanceof Error);
        return /line 2/.test(error.message) && !error.message.includes("302");
      },
    );
  });

  void test("the receipt names the file, and a plan that read another list fails", () => {
    const result = run([over], EMPTY, { carry });
    const { carried } = receipt(result, { carryBareProSha256: "f".repeat(64) }).proCrossCheck;
    assert.deepEqual([carried.sha256, carried.count], ["f".repeat(64), 1]);
    assert.match(failures(result, { carryBareProCount: 2 }).join(), /This is a bug/);
  });

  void test("the saved plan has the file and the acceptance, and older plans still open", () => {
    const inputs = defaultGateInputs({
      carryBareProSha256: "a".repeat(64),
      carryBareProCount: 2,
      acceptCarryNotSignedIn: "d".repeat(64),
      acceptActiveWithoutAccess: "b".repeat(64),
    });
    const text = serializePlan({
      exportSha256: "",
      database: "fixture_test",
      hostSha256: "",
      databaseUserSha256: "",
      pass: "full",
      gateInputs: inputs,
      generatedAt: at(0),
      ops: run([over], EMPTY, { carry }).plan.ops,
    });
    const saved = parsePlan(text);
    assert.deepEqual(gateInputsDiff(saved.gateInputs, inputs), []);
    const other = { ...inputs, carryBareProSha256: "c".repeat(64), carryBareProCount: 3 };
    assert.deepEqual(gateInputsDiff(saved.gateInputs, other), [
      "carryBareProSha256",
      "carryBareProCount",
    ]);
    assert.deepEqual(
      gateInputsDiff(saved.gateInputs, { ...inputs, acceptActiveWithoutAccess: null }),
      ["acceptActiveWithoutAccess"],
    );
    assert.deepEqual(
      gateInputsDiff(saved.gateInputs, { ...inputs, acceptCarryNotSignedIn: null }),
      ["acceptCarryNotSignedIn"],
    );
    const file: { gateInputs: Record<string, unknown> } = JSON.parse(text);
    for (const key of [
      "carryBareProSha256",
      "carryBareProCount",
      "acceptCarryNotSignedIn",
      "acceptActiveWithoutAccess",
    ])
      Reflect.deleteProperty(file.gateInputs, key);
    assert.deepEqual(
      gateInputsDiff(parsePlan(JSON.stringify(file)).gateInputs, defaultGateInputs()),
      [],
    );
  });
});
