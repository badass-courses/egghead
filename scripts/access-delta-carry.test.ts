// `--carry-bare-pro`: people a person checked get the same grant as a recently
// active bare `pro` holder, and nobody active is left without access unseen.
// Pure tests; the MySQL suite in access-delta.test.ts runs the command itself.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  parseCarryBarePro,
  planIsOver,
  type CarryRefusal,
} from "../apps/web/src/access/bare-pro-carry";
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
import { carryProblems, carrySuppressed } from "./access-delta-active-access";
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
const signedIn = (days: number | null): Line => ({
  ...proHolder(PERSON),
  lastSignInOn: days === null ? null : at(days).slice(0, 10),
});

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
const carry = [PERSON];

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

  void test("an open retry on a plan that is Rails' own to date is no obstacle", () => {
    const people = [PERSON, OTHER];
    const lines = [plan("past_due", at(-900), [PERSON], false)];
    const result = run(lines, EMPTY, { people, carry: people });
    assert.deepEqual(failures(result), []);
    assert.equal(hasPro(result.after, NOW + DAY), true);
    // But whoever approves the list sees their name.
    const named = [
      {
        railsUserId: PERSON,
        plans: [{ railsAccountSubscriptionId: PLAN, status: "past_due" }],
      },
    ];
    const { unpaidPlans } = receipt(result).proCrossCheck.carried;
    assert.deepEqual(unpaidPlans, { count: 1, people: named });
    const unpaid = run([plan("unpaid", at(-900))], EMPTY, { carry });
    assert.equal(
      receipt(unpaid).proCrossCheck.carried.unpaidPlans.people[0]?.plans[0]?.status,
      "unpaid",
    );
    const settled = run([over], EMPTY, { carry });
    assert.equal(receipt(settled).proCrossCheck.carried.unpaidPlans.count, 0);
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
    const lastSeen = (days: number | null) =>
      run([over, signedIn(days)], EMPTY, { pro: [], carry });
    assert.deepEqual(reasons(lastSeen(-364)), []);
    for (const days of [-366, null]) assertRefused(lastSeen(days), "not_signed_in_lately");
  });

  void test("other access after the plan, now or for a while, is refused", () => {
    const gift = backingGrant("gift", "7901", PERSON, { expiresAt: at(5) });
    assertRefused(run([over, gift], EMPTY, { carry }), "has_other_access", true);
    // Their own running plan, which Rails dates.
    assertRefused(run([plan("active", at(20))], EMPTY, { carry }), "has_other_access", true);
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
  });

  void test("somebody the import can't match to an account", () => {
    // Two Rails accounts with one address: the lower id has it.
    const source = railsExport([plan("active", at(-900), [PERSON, OTHER])], NOW, [PERSON, OTHER]);
    const same = {
      ...source,
      users: source.users.map((user) => Object.assign({}, user, { email: "same@example.test" })),
    };
    const analysis = analyze(same, EMPTY, NOW, { carryBarePro: new Set([PERSON, OTHER]) });
    assert.deepEqual(
      analysis.carryProblems.map((entry) => [entry.railsUserId, entry.reason]),
      [[OTHER, "identity_unresolved"]],
    );
  });

  void test("a grant that isn't there after the plan is a problem, whatever the plan says", () => {
    const { plan: made, after } = run([over], EMPTY, { carry });
    assert.deepEqual(carryProblems(made, after, NOW), []);
    const gone = edit(after, () => ({ deletedAt: at(0) }));
    assert.deepEqual(
      carryProblems(made, gone, NOW).map((entry) => entry.reason),
      ["not_given"],
    );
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

void describe("a plan that is the grant writer's, or that Stripe gave up on", () => {
  const mapped = (snapshot: CbSnapshot) => ({ ...snapshot, mappedSourceIds: [PLAN] });
  const elsewhere = subscription("9601", "7601", "active", 1, at(40), [
    member("8601", OTHER, { member: true, owner: true }),
  ]);
  const people = [PERSON, OTHER];
  const quiet = { people, pro: [PERSON], carry };

  void test("over and settled in Rails: they can be carried, with a seat or without", () => {
    for (const before of [mapped(EMPTY), mapped(ended())]) {
      for (const seat of [true, false]) {
        const lines = [plan("active", at(-900), [PERSON], seat)];
        const result = run(lines, before, { carry });
        assert.deepEqual(failures(result), []);
        assert.equal(hasPro(result.after, NOW + 4000 * DAY), true);
        assert.deepEqual(result.plan.writerPlans.barePro, []);
      }
    }
    const gaveUp = run([over], EMPTY, { carry, exhausted: [PLAN] });
    assert.deepEqual(failures(gaveUp), []);
  });

  void test("an open retry, an unpaid plan, a running one or one without a date: refused", () => {
    const lines = [
      plan("past_due", at(-900)),
      plan("unpaid", at(-900)),
      plan("unpaid", at(20)),
      plan("past_due", at(20)),
      plan("active", at(20)),
      plan("active", null),
      plan("past_due", at(-900), [PERSON], false),
    ];
    for (const line of lines) {
      const known = [
        run([line], mapped(ended()), { carry }),
        run([line], EMPTY, { carry, exhausted: [PLAN] }),
      ];
      for (const result of known) {
        assertRefused(result, "plan_not_over");
        assert.deepEqual(result.analysis.carryProblems[0]?.railsAccountSubscriptionIds, [PLAN]);
      }
    }
  });

  void test("a grant of the plan is still open, also a colleague's: refused", () => {
    const seats = [plan("active", at(30), people)];
    const team = edit(given(seats, people, at(-3)), (row) =>
      row.metadata["railsUserId"] === OTHER ? { expiresAt: at(12) } : {},
    );
    const result = run([plan("active", at(-1), people)], mapped(team), quiet);
    assertRefused(result, "plan_not_over");
    // The same for an owner without a seat, and a ruling for Rails doesn't open the way.
    const owner = subscription(PLAN, ACCOUNT, "active", 2, at(-1), [
      member("8501", PERSON, { member: false, owner: true }),
      member("8502", OTHER, { member: true, owner: false }),
    ]);
    assert.deepEqual(reasons(run([owner], mapped(team), quiet)), [[PERSON, "plan_not_over"]]);
    const ruled = { ...quiet, rulings: { [PLAN]: "rails" } } as const;
    const retry = run([plan("past_due", at(-900))], mapped(ended()), ruled);
    assert.deepEqual(reasons(retry), [[PERSON, "plan_not_over"]]);
  });

  void test("a plan the export doesn't have: Rails says nothing about it, so refused", () => {
    const closed = edit(ended(), () => ({ deletedAt: at(-2) }));
    const linkOnly = edit(ended(), (row) => ({
      metadata: Object.fromEntries(
        Object.entries(row.metadata).filter(([key]) => key !== "railsUserId"),
      ),
    }));
    for (const before of [ended(), closed, linkOnly]) {
      for (const rulings of [{}, { [PLAN]: "writer" }] as const) {
        // Without the list a closed grant counts for nothing, and they get the usual one.
        const usual = before === closed;
        const result = run([elsewhere], mapped(before), { ...quiet, rulings });
        assertRefused(result, "plan_not_over", usual);
      }
      // A ruling for Rails gives the usual grant back, but the list isn't the way to say so.
      const railsWins = { ...quiet, rulings: { [PLAN]: "rails" } } as const;
      assertRefused(run([elsewhere], mapped(before), railsWins), "plan_not_over", true);
      const gaveUp = run([elsewhere], before, { ...quiet, exhausted: [PLAN] });
      assertRefused(gaveUp, "plan_not_over");
    }
    // Their name is on the closed grant of an account that isn't linked any more.
    const unlinked = edit(ended(), () => ({ deletedAt: at(-2), userId: "cb-somebody-else" }));
    assert.deepEqual(reasons(run([elsewhere], mapped(unlinked), quiet)), [
      [PERSON, "plan_not_over"],
    ]);
    // Or they are in that team here, without a grant of their own.
    const teamOnly = {
      ...ended(),
      entitlements: ended().entitlements.filter((row) => row.userId === null),
    };
    assert.deepEqual(reasons(run([elsewhere], mapped(teamOnly), quiet)), [
      [PERSON, "plan_not_over"],
    ]);
    // Neither mapped nor given up on: Rails cancelled it, and that is that.
    assert.deepEqual(reasons(run([elsewhere], ended(), quiet)), []);
  });

  void test("the end itself counts as over, a moment before doesn't", () => {
    const sub = { status: "active" };
    assert.equal(planIsOver(sub, NOW, false, NOW), true);
    assert.equal(planIsOver(sub, NOW + 1, false, NOW), false);
    assert.equal(planIsOver(sub, Number.NaN, false, NOW), false);
    assert.equal(planIsOver(sub, NOW, true, NOW), false);
    assert.equal(planIsOver({ status: "past_due" }, NOW, false, NOW), false);
    assert.equal(planIsOver(undefined, NOW, false, NOW), false);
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

void describe("erased people are never carried", () => {
  const people = [PERSON, OTHER];
  const source = railsExport([plan("active", at(-900), people)], NOW, people);
  const analysis = analyze(source, EMPTY, NOW, { carryBarePro: new Set(people) });
  const suppressed = (check: ((email: string) => Promise<boolean>) | null, snapshot = EMPTY) =>
    carrySuppressed(source, analysis.plan, snapshot, check);
  const emailOf = (id: string) =>
    source.users.find((user) => user.railsUserId === id)?.email ?? "missing@example.test";

  void test("by the address in Rails, or the one of their account here", async () => {
    const hit = await suppressed(async (email) => email === emailOf(OTHER));
    assert.deepEqual(
      hit.map((entry) => [entry.railsUserId, entry.reason]),
      [[OTHER, "erased_or_suppressed"]],
    );
    assert.deepEqual(await suppressed(async () => false), []);
    const { after } = run([], EMPTY, { people });
    const moved = {
      ...after,
      users: after.users.map((user) =>
        user.legacyRailsUserId === PERSON
          ? Object.assign({}, user, { email: "before@example.test" })
          : user,
      ),
    };
    const here = await suppressed(async (email) => email === "before@example.test", moved);
    assert.deepEqual(
      here.map((entry) => entry.railsUserId),
      [PERSON],
    );
    const sentinel = {
      ...moved,
      users: moved.users.map((user) =>
        user.legacyRailsUserId === PERSON
          ? Object.assign({}, user, { email: "erased@users.invalid" })
          : user,
      ),
    };
    assert.equal((await suppressed(async () => false, sentinel)).length, 1);
  });

  void test("without the key nobody passes, and the gate says why", async () => {
    const none = await suppressed(null);
    assert.deepEqual(
      none.map((entry) => entry.reason),
      ["suppression_not_checked", "suppression_not_checked"],
    );
    const { gate } = receipt({ source, analysis: { ...analysis, carryProblems: none } });
    assert.match(gate.failures.join(), /EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY/);
  });
});

void describe("the file and the reviewed plan", () => {
  void test("one id per line, nobody twice, nothing else", () => {
    assert.deepEqual(parseCarryBarePro("301\n302\n"), ["301", "302"]);
    assert.deepEqual(parseCarryBarePro("301"), ["301"]);
    for (const text of [
      "",
      "\n",
      "301\n\n302\n",
      "301 302\n",
      "301,\n",
      "0301\n",
      "x\n",
      "301\r\n",
    ])
      assert.throws(
        () => parseCarryBarePro(text),
        /expected one Rails user id/,
        JSON.stringify(text),
      );
    assert.throws(() => parseCarryBarePro("301\n302\n301\n"), /names somebody twice/);
    assert.throws(
      () => parseCarryBarePro("301\nu302@example.test\n"),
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
    const file: { gateInputs: Record<string, unknown> } = JSON.parse(text);
    for (const key of ["carryBareProSha256", "carryBareProCount", "acceptActiveWithoutAccess"])
      Reflect.deleteProperty(file.gateInputs, key);
    assert.deepEqual(
      gateInputsDiff(parsePlan(JSON.stringify(file)).gateInputs, defaultGateInputs()),
      [],
    );
  });
});
