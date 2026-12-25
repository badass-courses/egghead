// One access grant per plan: a legacy subscription's grant has no end date, so
// it goes when the same person's account grant pays for the same plan, and only
// then. Pure tests; the MySQL suite in access-delta.test.ts applies and rolls back.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  COVER_MARGIN_MS,
  COVERED_BY_ACCOUNT_GRANT,
  legacyGrantName,
  membershipGrants,
  parseRailsAccessExport,
  projectionIds,
  RailsExportError,
  simulateApply,
  type CbSnapshot,
} from "../apps/web/src/access/rails-access-delta";
import { parsePlan, serializePlan } from "../apps/web/src/access/rails-access-delta-plan";
import {
  backingGrant,
  ids,
  member,
  proHolder,
  railsUser,
  subscription,
} from "./access-delta.fixtures";
import {
  analyze,
  buildReceipt,
  coveredWithoutAccountGrant,
  defaultGateInputs,
  type DeltaAnalysis,
} from "./access-delta-run";

const NOW = Date.parse("2026-11-19T11:00:00.000Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW + days * DAY).toISOString();

type Line = { kind: string; [key: string]: unknown };
type Match = Parameters<typeof backingGrant>[4];

const PERSON = "301";
const LEGACY = "7801";
const ACCOUNT = "7501";
const PLAN = "9501";
const legacyRow = (legacy = LEGACY, person = PERSON) =>
  ids.backingEntitlement("rails_legacy_subscription", legacy, person);
const seatRow = (plan = PLAN, seat = "8501") => ids.seatEntitlement(plan, seat);

/** The legacy record's customer is this person's account, as Rails stores it. */
const SAME_PLAN: Match = { railsAccountIds: [ACCOUNT], accountSubscriptionOnRecord: true };

const plan = (
  options: {
    id?: string;
    account?: string;
    status?: string;
    ends?: string;
    seat?: string;
    person?: string;
    member?: boolean;
    customer?: boolean;
  } = {},
): Line => ({
  ...subscription(
    options.id ?? PLAN,
    options.account ?? ACCOUNT,
    options.status ?? "active",
    1,
    options.ends ?? at(30),
    [
      member(options.seat ?? "8501", options.person ?? PERSON, {
        member: options.member ?? true,
        owner: true,
      }),
    ],
  ),
  stripeCustomerIdPresent: options.customer ?? true,
});
const legacy = (match: Match = SAME_PLAN, id = LEGACY, ends = at(20), person = PERSON): Line =>
  backingGrant("legacy_subscription", id, person, { currentPeriodEnd: ends.slice(0, 10) }, match);
/** Rails says pro, signed in yesterday: the bare-pro window would grant them. */
const activePro = (person = PERSON): Line => ({
  ...proHolder(person),
  lastSignInOn: at(-1).slice(0, 10),
});

function railsExport(
  lines: readonly Line[],
  atMs = NOW,
  people: readonly string[] = [PERSON],
  pro = people,
) {
  const all = [
    ...people.map((id): Line => railsUser(id)),
    ...lines,
    ...pro.map((id) => activePro(id)),
  ];
  const counts: Record<string, number> = {
    user: 0,
    role_grant: 0,
    basic_grant: 0,
    subscription: 0,
    purchase: 0,
    pro_holder: 0,
    backing_grant: 0,
  };
  for (const line of all) counts[line.kind] = (counts[line.kind] ?? 0) + 1;
  const manifest = {
    kind: "manifest",
    format: "egghead-rails-access-export/v4",
    exportedAt: new Date(atMs).toISOString(),
    counts,
  };
  return parseRailsAccessExport([...all, manifest].map((line) => JSON.stringify(line)).join("\n"));
}

const EMPTY: CbSnapshot = {
  users: [],
  exportEmailKeys: {},
  entitlements: [],
  memberships: [],
  organizationIds: [],
  handedOver: [],
  movedOffExportEmail: [],
};

/** One import: the plan, and CourseBuilder after it. */
function run(
  lines: readonly Line[],
  snapshot: CbSnapshot = EMPTY,
  options: {
    atMs?: number;
    people?: readonly string[];
    pro?: readonly string[];
    give?: readonly string[];
  } = {},
) {
  const atMs = options.atMs ?? NOW;
  const source = railsExport(lines, atMs, options.people, options.pro);
  const analysis = analyze(
    source,
    snapshot,
    atMs,
    options.give ? { giveLegacyGrants: new Set(options.give) } : {},
  );
  assert.equal(analysis.remainingAfterSimulation, 0, "a second pass changes nothing");
  assert.equal(analysis.after.summary.underGrantUsers, 0);
  assert.deepEqual(analysis.coveredWithoutAccountGrant, []);
  const after = simulateApply(snapshot, analysis.plan.ops, new Date(atMs).toISOString());
  return { source, analysis, plan: analysis.plan, after };
}
type Run = ReturnType<typeof run>;

/** Before this rule: the legacy record isn't matched, so the person holds both grants. */
const withBoth = (lines: readonly Line[] = [plan(), legacy({})], people?: readonly string[]) =>
  run(lines, EMPTY, people ? { people } : {}).after;

const isLive = (snapshot: CbSnapshot, id: string) =>
  snapshot.entitlements.some((row) => row.id === id && row.deletedAt === null);
/** Does CourseBuilder give this person Pro at that moment? */
function hasPro(snapshot: CbSnapshot, atMs: number, person = PERSON) {
  const userId = snapshot.users.find((user) => user.legacyRailsUserId === person)?.id;
  assert.ok(userId);
  const teams = new Set(
    snapshot.memberships
      .filter((row) => row.userId === userId && membershipGrants(row))
      .map((row) => row.organizationId),
  );
  return snapshot.entitlements.some(
    (row) =>
      row.deletedAt === null &&
      (row.userId === userId || (row.organizationId !== null && teams.has(row.organizationId))) &&
      (row.expiresAt === null || Date.parse(row.expiresAt) > atMs),
  );
}
const review = (result: Run) =>
  result.plan.legacyAccountReview.map((entry) => [entry.railsSourceId, entry.reason, entry.row]);
const covered = (result: Run) =>
  result.plan.coveredByAccountGrant.map((entry) => entry.railsSourceId);

function receipt(
  result: { source: Run["source"]; analysis: DeltaAnalysis },
  inputs = {},
  appliedOps: Run["plan"]["ops"] = [],
) {
  return buildReceipt(result.source, result.analysis, {
    mode: "dry-run",
    generatedAt: new Date(NOW).toISOString(),
    target: { runtime: "local", hostSha256: "", databaseUserSha256: "", database: "fixture_test" },
    gateInputs: defaultGateInputs({ allowBackingGrowth: true, ...inputs }),
    previousBackingCounts: {},
    appliedOps,
  });
}

const names = (list: ReturnType<typeof receipt>["backingGrants"]["legacyNotGiven"]) =>
  list.grants.map(legacyGrantName);

/** The person keeps both grants and is listed for this reason. */
function assertKept(result: Run, reason: string) {
  assert.deepEqual(covered(result), []);
  assert.deepEqual(result.plan.ops, [], "nothing changes for them");
  assert.ok(isLive(result.after, legacyRow()));
  assert.deepEqual(review(result), [[LEGACY, reason, "kept"]]);
}

void describe("one grant per plan", () => {
  void test("same plan on both sides: the grant with no end date goes, and a cancel ends Pro at the period end", () => {
    const before = withBoth();
    assert.ok(hasPro(before, NOW + 400 * DAY), "the old grant never ends");
    const result = run([plan(), legacy()], before);
    assert.deepEqual(covered(result), [LEGACY]);
    assert.deepEqual(result.plan.ops, [
      {
        kind: "entitlement_revoke",
        key: result.plan.ops[0]?.key,
        entitlementId: legacyRow(),
        reason: COVERED_BY_ACCOUNT_GRANT,
      },
    ]);
    assert.deepEqual(review(result), []);
    assert.equal(hasPro(result.after, NOW), true);
    assert.equal(hasPro(result.after, NOW + 30 * DAY - 1), true, "paid until the last moment");
    assert.equal(hasPro(result.after, NOW + 30 * DAY), false, "then it ends without an import");
  });

  void test("a second run changes nothing, on the same day and after a renewal", () => {
    const once = run([plan(), legacy()], withBoth());
    const twice = run([plan(), legacy()], once.after);
    assert.deepEqual(twice.plan.ops, []);
    assert.deepEqual(covered(twice), []);
    const renewed = run([plan({ ends: at(60) }), legacy()], once.after, { atMs: NOW + 29 * DAY });
    assert.deepEqual(
      renewed.plan.ops.map((op) => op.kind),
      ["entitlement_extend", "entitlement_extend"],
    );
    assert.equal(isLive(renewed.after, legacyRow()), false);
  });

  void test("someone new with both records only ever gets the grant with an end date", () => {
    const result = run([plan(), legacy()]);
    assert.ok(isLive(result.after, seatRow()));
    assert.equal(isLive(result.after, legacyRow()), false);
    assert.deepEqual(covered(result), [], "no row went, so none is counted");
  });

  void test("a team seat plus their own old plan keeps both", () => {
    const team = plan({ account: "7502" });
    const own = { railsAccountIds: [], accountSubscriptionOnRecord: false };
    assertKept(run([team, legacy(own)], withBoth([team, legacy({})])), "different_customer");
    // Their own customer has an account in Rails that never had a subscription.
    const bare = { railsAccountIds: [ACCOUNT], accountSubscriptionOnRecord: false };
    assertKept(run([team, legacy(bare)], withBoth([team, legacy({})])), "different_customer");
  });

  void test("a missing Stripe customer on either side keeps both", () => {
    const none = { stripeCustomerIdPresent: false };
    assertKept(run([plan(), legacy(none)], withBoth()), "no_stripe_customer");
    const noCustomer = plan({ customer: false });
    assertKept(
      run([noCustomer, legacy({})], withBoth([noCustomer, legacy({})])),
      "no_stripe_customer",
    );
  });

  void test("a Stripe subscription id on the old record must be the account plan's", () => {
    const stored = { ...SAME_PLAN, stripeSubscriptionIdPresent: true };
    assertKept(
      run([plan(), legacy({ ...stored, railsAccountSubscriptionId: null })], withBoth()),
      "different_subscription",
    );
    // An ended plan of the same account, not the running one.
    const old = legacy({ ...stored, railsAccountSubscriptionId: "9400" });
    assertKept(run([plan(), old], withBoth()), "account_plan_ended");
    // It names one of two running plans, and that one isn't paid.
    const both = [plan(), plan({ id: "9502", status: "unpaid" })];
    const unpaid = legacy({ ...stored, railsAccountSubscriptionId: "9502" });
    assertKept(run([...both, unpaid], withBoth([...both, legacy({})])), "account_plan_not_paid");
    const same = run([plan(), legacy({ ...stored, railsAccountSubscriptionId: PLAN })], withBoth());
    assert.deepEqual(covered(same), [LEGACY]);
  });

  void test("two running plans on one customer keep both, whatever their status", () => {
    for (const status of ["active", "trialing", "past_due", "unpaid"]) {
      const both = [plan(), plan({ id: "9502", status })];
      assertKept(
        run([...both, legacy()], withBoth([...both, legacy({})])),
        "several_running_plans",
      );
    }
  });

  void test("an account plan that gives no access now never takes the old grant", () => {
    for (const over of [
      { status: "unpaid" },
      { status: "trialing" },
      { ends: at(0) },
      { status: "past_due", ends: at(-3) },
    ]) {
      const ended = plan(over);
      assertKept(run([ended, legacy()], withBoth([ended, legacy({})])), "account_plan_not_paid");
    }
    // The account's plan has ended in Rails: no running one is exported.
    const result = run([legacy()], withBoth([legacy({})]));
    assertKept(result, "account_plan_ended");
    assert.equal(hasPro(result.after, NOW), true);
  });

  void test("nobody loses access on the day it runs: the account grant must last over a day", () => {
    const edge = plan({ ends: new Date(NOW + COVER_MARGIN_MS).toISOString() });
    assertKept(run([edge, legacy()], withBoth([edge, legacy({})])), "ends_within_a_day");
    const past = plan({ ends: new Date(NOW + COVER_MARGIN_MS + 1000).toISOString() });
    assert.deepEqual(covered(run([past, legacy()], withBoth([past, legacy({})]))), [LEGACY]);
    // Without a live row there is nothing to lose, so the open grant is never made.
    const fresh = run([edge, legacy()]);
    assert.equal(isLive(fresh.after, legacyRow()), false);
    assert.deepEqual(review(fresh), []);
    // The next run, after they renew, tidies them up.
    const kept = run([edge, legacy()], withBoth([edge, legacy({})])).after;
    const later = run([plan({ ends: at(31) }), legacy()], kept, { atMs: NOW + 2 * DAY });
    assert.deepEqual(covered(later), [LEGACY]);
  });

  void test("an account plan without a seat for them, or one CourseBuilder runs, keeps both", () => {
    const noSeat = plan({ member: false });
    assertKept(run([noSeat, legacy()], withBoth([noSeat, legacy({})])), "no_seat");
    // Somebody else has the seat they pay for.
    const people = [PERSON, "302"];
    const given = plan({ person: "302", seat: "8502" });
    const before = withBoth([given, legacy({})], people);
    assertKept(run([given, legacy()], before, { people }), "no_seat");
    const adopted: CbSnapshot = {
      ...withBoth(),
      handedOver: [{ organizationId: ids.org(ACCOUNT), sourceId: PLAN }],
    };
    assertKept(run([plan(), legacy()], adopted), "handed_over");
  });

  void test("past due, then Stripe gives up: they lose Pro, and the next import agrees", () => {
    const pastDue = plan({ status: "past_due", ends: at(7) });
    const first = run([pastDue, legacy()], withBoth([pastDue, legacy({})]));
    assert.deepEqual(covered(first), [LEGACY]);
    assert.equal(hasPro(first.after, NOW + 6 * DAY), true);
    assert.equal(hasPro(first.after, NOW + 7 * DAY), false);
    // Rails still shows the old subscription as active, and still says pro.
    for (const [name, lines] of [
      ["cancelled", [legacy()]],
      ["unpaid", [plan({ status: "unpaid", ends: at(37) }), legacy()]],
    ] as const) {
      const next = run(lines, first.after, { atMs: NOW + 8 * DAY });
      assert.equal(hasPro(next.after, NOW + 8 * DAY), false, name);
      assert.equal(isLive(next.after, legacyRow()), false, name);
      assert.deepEqual(next.plan.barePro.active, [], name);
      assert.deepEqual(next.plan.barePro.held, [], name);
      assert.deepEqual(
        review(next),
        [[LEGACY, name === "unpaid" ? "account_plan_not_paid" : "account_plan_ended", "not_given"]],
        name,
      );
      assert.equal(next.analysis.after.summary.overGrantUsers, 0, name);
      // Paying again brings the dated grant back, not the open one.
      const back = run([plan({ ends: at(40) }), legacy()], next.after, { atMs: NOW + 9 * DAY });
      assert.equal(hasPro(back.after, NOW + 39 * DAY), true, name);
      assert.equal(hasPro(back.after, NOW + 40 * DAY), false, name);
    }
  });

  void test("an old subscription that goes stale after its row went does not come back as bare pro", () => {
    const first = run([plan(), legacy()], withBoth());
    // 45 days past its period end, the import would call this holder bare pro.
    const next = run([legacy()], first.after, { atMs: NOW + 90 * DAY });
    assert.equal(hasPro(next.after, NOW + 90 * DAY), false);
    assert.deepEqual(next.plan.barePro.active, []);
    assert.deepEqual(next.plan.heldLegacySubscriptions, []);
    assert.deepEqual(review(next), [[LEGACY, "account_plan_ended", "not_given"]]);
  });

  void test("a second, stale subscription of theirs still holds its own row", () => {
    const other = "7802";
    const stale = legacy({}, other, at(-60));
    const before = withBoth([plan(), legacy({}), legacy({}, other)]);
    const first = run([plan(), legacy(), legacy({}, other)], before);
    assert.deepEqual(covered(first), [LEGACY]);
    const next = run([legacy(), stale], first.after, { atMs: NOW + DAY });
    assert.ok(isLive(next.after, legacyRow(other)));
    assert.deepEqual(
      next.plan.heldLegacySubscriptions.map((held) => held.railsSourceId),
      [other],
    );
  });

  void test("a closed grant for a plan of its own is still given back", () => {
    const own = { railsAccountIds: [], accountSubscriptionOnRecord: false };
    const closed = simulateApply(
      withBoth(),
      [{ kind: "entitlement_revoke", key: "test", entitlementId: legacyRow() }],
      at(-1),
    );
    assert.ok(isLive(run([plan(), legacy(own)], closed).after, legacyRow()));
    // The same customer, but the old record names a Stripe subscription Rails has no account plan for.
    const stored = { ...SAME_PLAN, stripeSubscriptionIdPresent: true };
    assert.ok(isLive(run([plan(), legacy(stored)], closed).after, legacyRow()));
    // An old plan that never had an account beside it, and nobody to list.
    const alone = run([legacy(own)], closed);
    assert.ok(isLive(alone.after, legacyRow()));
    assert.deepEqual(review(alone), []);
  });

  void test("someone who never had the row does not get it once their account plan ends or isn't paid", () => {
    const first = run([plan(), legacy()]);
    assert.equal(
      first.after.entitlements.some((row) => row.id === legacyRow()),
      false,
      "covered, so no row was ever made",
    );
    for (const [reason, lines] of [
      ["account_plan_ended", [legacy()]],
      ["account_plan_not_paid", [plan({ status: "unpaid", ends: at(60) }), legacy()]],
      ["account_plan_not_paid", [plan({ ends: at(30) }), legacy()]],
    ] as const) {
      const next = run(lines, first.after, { atMs: NOW + 31 * DAY });
      assert.equal(hasPro(next.after, NOW + 31 * DAY), false, reason);
      assert.deepEqual(next.plan.barePro.active, [], reason);
      assert.deepEqual(review(next), [[LEGACY, reason, "not_given"]]);
      // The same on the very first import, when the plan had ended before it.
      assert.equal(isLive(run(lines, EMPTY, { atMs: NOW + 31 * DAY }).after, legacyRow()), false);
    }
  });

  void test("a grant closed as covered never comes back by itself, whatever the match says now", () => {
    const closed = run([plan(), legacy()], withBoth()).after;
    const team = plan({ id: "9700", account: "7700", seat: "8700" });
    const adopted = {
      ...closed,
      handedOver: [{ organizationId: ids.org(ACCOUNT), sourceId: PLAN }],
    };
    const cases: readonly [string, readonly Line[], CbSnapshot?][] = [
      // The customer was cleared on either side, or moved to an account without a plan.
      ["no_stripe_customer", [legacy({ stripeCustomerIdPresent: false })]],
      ["different_customer", [legacy({})]],
      ["different_customer", [team, legacy({})]],
      ["different_customer", [legacy({ railsAccountIds: [ACCOUNT] })]],
      ["shared_customer", [plan(), legacy({ ...SAME_PLAN, railsAccountIds: [ACCOUNT, "7599"] })]],
      ["several_running_plans", [plan(), plan({ id: "9502" }), legacy()]],
      [
        "different_subscription",
        [plan(), legacy({ ...SAME_PLAN, stripeSubscriptionIdPresent: true })],
      ],
      ["no_seat", [plan({ member: false }), legacy()]],
      ["handed_over", [plan(), legacy()], adopted],
      ["account_plan_ended", [legacy()]],
      ["account_plan_not_paid", [plan({ status: "unpaid" }), legacy()]],
    ];
    for (const [reason, lines, snapshot] of cases) {
      const next = run(lines, snapshot ?? closed);
      assert.equal(isLive(next.after, legacyRow()), false, reason);
      assert.deepEqual(next.plan.barePro.active, [], reason);
      assert.deepEqual(review(next), [[LEGACY, reason, "not_given"]]);
    }
  });

  void test("a grant closed for another reason comes back, unless the account plan ended or isn't paid", () => {
    const closed = simulateApply(
      withBoth(),
      [{ kind: "entitlement_revoke", key: "test", entitlementId: legacyRow() }],
      at(-1),
    );
    const shared = { ...SAME_PLAN, railsAccountIds: [ACCOUNT, "7599"] };
    const cases: readonly [string, string, readonly Line[]][] = [
      ["shared_customer", "granted", [plan(), legacy(shared)]],
      ["several_running_plans", "granted", [plan(), plan({ id: "9502" }), legacy()]],
      ["no_seat", "granted", [plan({ member: false }), legacy()]],
      ["account_plan_ended", "not_given", [legacy()]],
      ["account_plan_ended", "not_given", [legacy(shared)]],
      ["account_plan_not_paid", "not_given", [plan({ status: "unpaid" }), legacy()]],
      ["account_plan_not_paid", "not_given", [plan({ status: "unpaid", member: false }), legacy()]],
      [
        "account_plan_not_paid",
        "not_given",
        [plan({ status: "unpaid" }), plan({ id: "9502", status: "unpaid" }), legacy()],
      ],
    ];
    for (const [reason, row, lines] of cases) {
      for (const before of [closed, EMPTY]) {
        const next = run(lines, before);
        assert.equal(isLive(next.after, legacyRow()), row === "granted", reason);
        assert.deepEqual(review(next), [[LEGACY, reason, row]]);
      }
    }
  });

  void test("a customer two accounts share: a live grant stays, and the list says why", () => {
    const shared = { ...SAME_PLAN, railsAccountIds: [ACCOUNT, "7599"] };
    assertKept(run([plan(), legacy(shared)], withBoth()), "shared_customer");
    const other = plan({ id: "9599", account: "7599", person: "302", seat: "8599" });
    const people = [PERSON, "302"];
    const before = withBoth([plan(), other, legacy({})], people);
    assertKept(run([plan(), other, legacy(shared)], before, { people }), "shared_customer");
    // Only the second account has a running plan. It counts as much as the first's.
    const second = { ...SAME_PLAN, railsAccountIds: ["7400", ACCOUNT] };
    assertKept(run([plan(), legacy(second)], withBoth()), "shared_customer");
  });

  void test("a live bare Pro grant stays when the old grant beside it isn't given back", () => {
    const own = { railsAccountIds: [], accountSubscriptionOnRecord: false };
    const bareRow = projectionIds.entitlement(`rails_bare_pro_active:${PERSON}`);
    for (const ends of [at(20), at(-60)]) {
      const old = withBoth([legacy(own)]);
      // Rails dropped the old subscription, or it went stale: the row closes, bare Pro opens.
      const bare = run(ends === at(20) ? [] : [legacy(own, LEGACY, ends)], old).after;
      assert.equal(isLive(bare, legacyRow()), false);
      assert.ok(isLive(bare, bareRow));
      // It is back in Rails, beside an account plan that ended.
      const next = run([legacy(SAME_PLAN, LEGACY, ends)], bare);
      assert.deepEqual(next.plan.ops, [], "nothing is removed");
      assert.equal(hasPro(next.after, NOW + 400 * DAY), true);
      assert.deepEqual(next.plan.legacyAccountReview, [
        {
          railsSourceId: LEGACY,
          railsUserId: PERSON,
          reason: "account_plan_ended",
          row: "not_given",
          railsAccountSubscriptionIds: [],
          alsoCheck: [],
          liveBarePro: true,
        },
      ]);
      // Without that live row, the same person doesn't get a new one.
      const none = simulateApply(
        bare,
        [{ kind: "entitlement_revoke", key: "test", entitlementId: bareRow }],
        at(-1),
      );
      const fresh = run([legacy(SAME_PLAN, LEGACY, ends)], none);
      assert.equal(hasPro(fresh.after, NOW), false);
      assert.equal(fresh.plan.legacyAccountReview[0]?.liveBarePro, false);
    }
  });

  void test("grants that aren't given have one list, which somebody checks before the plan applies", () => {
    const people = [PERSON, "302", "303"];
    const lines = [
      legacy(),
      legacy(SAME_PLAN, "7802", at(20), "302"),
      // Given and listed, so not on this list.
      plan({ id: "9503", account: "7503", person: "303", seat: "8503", member: false }),
      legacy({ ...SAME_PLAN, railsAccountIds: ["7503"] }, "7803", at(20), "303"),
    ];
    const result = run(lines, EMPTY, { people });
    const block = receipt(result).backingGrants.legacyNotGiven;
    assert.equal(block.count, 2);
    assert.deepEqual(names(block), [`${LEGACY}:${PERSON}`, "7802:302"]);
    assert.deepEqual(block.byReason, { account_plan_ended: 2 });
    const asks = (from: Run, inputs: object) => receipt(from, inputs).gate.failures.join("\n");
    assert.match(asks(result, {}), /2 old subscriptions are not given.*check each one in Stripe/);
    assert.match(asks(result, { acceptLegacyNotGiven: "0".repeat(64) }), /2 old subscriptions/);
    assert.match(asks(result, { allowLargeRevoke: true }), /2 old subscriptions/);
    assert.doesNotMatch(
      asks(result, { acceptLegacyNotGiven: block.sha256 }),
      /old subscriptions are not given/,
    );
    // One of them pays through the old plan: naming them changes the list and its hash.
    const named = run(lines, EMPTY, { people, give: ["7802:302"] });
    assert.ok(isLive(named.after, legacyRow("7802", "302")));
    assert.equal(isLive(named.after, legacyRow()), false);
    const left = receipt(named).backingGrants.legacyNotGiven;
    assert.deepEqual(names(left), [`${LEGACY}:${PERSON}`]);
    assert.notEqual(left.sha256, block.sha256);
    assert.match(asks(named, { acceptLegacyNotGiven: block.sha256 }), /1 old subscriptions/);
  });

  void test("a named grant is given, and later imports keep it without the name", () => {
    const give = [`${LEGACY}:${PERSON}`];
    const closed = run([plan(), legacy()], withBoth()).after;
    // Closed as covered or never made, and with a period end the import would call stale.
    for (const [before, ends] of [
      [closed, at(20)],
      [EMPTY, at(20)],
      [closed, at(-60)],
    ] as const) {
      const lines = [legacy(SAME_PLAN, LEGACY, ends)];
      const result = run(lines, before, { give });
      assert.ok(isLive(result.after, legacyRow()));
      assert.deepEqual(review(result), [[LEGACY, "account_plan_ended", "given_by_name"]]);
      assert.deepEqual(result.plan.unusedLegacyGives, []);
      // A resume, or the check after the apply: the row is live and the name still counts.
      const again = run(lines, result.after, { give });
      assert.deepEqual(again.plan.ops, []);
      assert.deepEqual(again.plan.unusedLegacyGives, []);
      const later = run(lines, result.after);
      assert.equal(hasPro(later.after, NOW), true);
    }
  });

  void test("a name that isn't on the list fails the gate", () => {
    const failure = (result: Run) =>
      receipt(result).gate.failures.filter((line) => line.startsWith("--give-legacy-grant"));
    const give = [`${LEGACY}:${PERSON}`, "9999:301"];
    const typo = run([legacy()], EMPTY, { give });
    assert.deepEqual(typo.plan.unusedLegacyGives, ["9999:301"]);
    assert.equal(failure(typo).length, 1);
    // Covered: the account grant pays for it, so nobody can ask for the open one.
    const covering = run([plan(), legacy()], withBoth(), { give: [`${LEGACY}:${PERSON}`] });
    assert.deepEqual(covered(covering), [LEGACY]);
    assert.equal(failure(covering).length, 1);
    assert.deepEqual(failure(run([legacy()], EMPTY, { give: [`${LEGACY}:${PERSON}`] })), []);
  });

  void test("managed and gift grants are never touched, even beside a covered plan", () => {
    const managed = backingGrant("managed_subscription", "7810", PERSON, {
      currentPeriodEnd: at(90).slice(0, 10),
    });
    const gift = backingGrant("gift", "7811", PERSON, { expiresAt: at(90) });
    const before = withBoth([plan(), legacy({}), managed, gift]);
    const result = run([plan(), legacy(), managed, gift], before);
    assert.deepEqual(
      result.plan.ops.map((op) => op.kind === "entitlement_revoke" && op.entitlementId),
      [legacyRow()],
    );
    assert.ok(
      isLive(result.after, ids.backingEntitlement("rails_managed_subscription", "7810", PERSON)),
    );
    assert.ok(isLive(result.after, ids.backingEntitlement("rails_gift", "7811", PERSON)));
  });

  void test("covered grants are counted and approved apart from people who lost Pro", () => {
    // 60 covered, over the alarm's threshold of 50, and one person who cancelled.
    const people = Array.from({ length: 60 }, (_, index) => String(400 + index));
    const plans = people.map((person) =>
      plan({ id: `95${person}`, account: `75${person}`, seat: `85${person}`, person }),
    );
    const old = (match: (person: string) => Match) =>
      people.map((person) => legacy(match(person), `78${person}`, at(20), person));
    const everyone = [...people, PERSON];
    const before = withBoth([plan(), ...plans, ...old(() => ({}))], everyone);
    const result = run(
      [
        ...plans,
        ...old((person) => ({
          railsAccountIds: [`75${person}`],
          accountSubscriptionOnRecord: true,
        })),
      ],
      before,
      { people: everyone, pro: people },
    );
    const built = receipt(result);
    const block = built.backingGrants.coveredByAccountGrant;
    assert.equal(block.count, 60);
    assert.equal(built.changes.byClass[COVERED_BY_ACCOUNT_GRANT], 60);
    assert.equal(built.changes.byClass["entitlement_revoke"], 2, "the cancelled plan's two rows");
    assert.equal(
      Object.values(built.changes.byClass).reduce((sum, count) => sum + count, 0),
      built.changes.total,
    );
    assert.equal(result.analysis.largeRevoke.entitlementRevokes, 2);
    assert.equal(result.analysis.largeRevoke.tripped, false);
    const asks = (inputs: object) => receipt(result, inputs).gate.failures.join("\n");
    assert.match(asks({}), /60 legacy grants would be closed .*check that list against Stripe/);
    assert.match(asks({ allowLargeRevoke: true }), /60 legacy grants would be closed/);
    assert.match(asks({ acceptCoveredByAccountGrant: "0".repeat(64) }), /60 legacy grants/);
    assert.doesNotMatch(asks({ acceptCoveredByAccountGrant: block.sha256 }), /legacy grants/);
    assert.equal(JSON.stringify(built).includes("@example.test"), false);
  });

  void test("the gate checks again that every covered person still holds a paid account grant", () => {
    const result = run([plan(), legacy()], withBoth());
    const listed = result.plan.coveredByAccountGrant;
    const without = (change: (row: CbSnapshot["entitlements"][number]) => object) => ({
      ...result.after,
      entitlements: result.after.entitlements.map((row) =>
        row.id === seatRow() ? Object.assign({}, row, change(row)) : row,
      ),
    });
    assert.equal(listed.length, 1);
    const closing = new Set([legacyRow()]);
    assert.deepEqual(coveredWithoutAccountGrant(listed, result.after, NOW, closing), []);
    for (const change of [
      { deletedAt: at(0) },
      { expiresAt: at(1) },
      { expiresAt: null },
      { userId: "someone-else" },
      // A live grant, but from another plan or for something smaller.
      { sourceId: "9777" },
      { entitlementType: "egghead_playlist_access" },
      { sourceType: "rails_gift" },
    ]) {
      const broken = without(() => change);
      assert.deepEqual(coveredWithoutAccountGrant(listed, broken, NOW, closing), [legacyRow()]);
    }
    // An identity pass closes nothing, so there is nothing to check.
    const identity = analyze(result.source, withBoth(), NOW, { pass: "identity" });
    assert.deepEqual(identity.coveredWithoutAccountGrant, []);
    const lost = withBoth();
    const unpaid = {
      ...lost,
      entitlements: lost.entitlements.filter((row) => row.id !== seatRow()),
    };
    assert.deepEqual(
      analyze(result.source, unpaid, NOW, { pass: "identity" }).coveredWithoutAccountGrant,
      [],
    );
    const analysis = { ...result.analysis, coveredWithoutAccountGrant: [legacyRow()] };
    assert.match(
      receipt({ source: result.source, analysis }).gate.failures.join(),
      /leaves no live account grant .*do not apply/,
    );
  });

  void test("covered people without a live old grant are counted, and checked as well", () => {
    // Never had the old grant, or an earlier run closed it.
    for (const before of [EMPTY, run([plan(), legacy()], withBoth()).after]) {
      const result = run([plan(), legacy()], before);
      const block = receipt(result).backingGrants.coveredByAccountGrant;
      assert.equal(block.count, 0);
      assert.equal(block.noLiveGrant.count, 1);
      assert.equal(block.noLiveGrant.grants[0]?.entitlementId, legacyRow());
      const everyone = result.plan.coveredLegacy;
      const check = (after: CbSnapshot, nowMs = NOW) =>
        coveredWithoutAccountGrant(everyone, after, nowMs, new Set());
      assert.deepEqual(check(result.after), []);
      // Nothing closes, so the grant only has to be live: the day of margin isn't needed.
      assert.deepEqual(check(result.after, NOW + 30 * DAY - 1), []);
      assert.deepEqual(check(result.after, NOW + 30 * DAY), [legacyRow()]);
      const without = {
        ...result.after,
        entitlements: result.after.entitlements.filter((row) => row.id !== seatRow()),
      };
      assert.deepEqual(check(without), [legacyRow()]);
      // No CourseBuilder user: neither rule could give them anything.
      assert.deepEqual(check(EMPTY), []);
    }
    // The one that closes is counted by its own list, not twice.
    const closes = receipt(run([plan(), legacy()], withBoth())).backingGrants.coveredByAccountGrant;
    assert.deepEqual([closes.count, closes.noLiveGrant.count], [1, 0]);
  });

  void test("a covered person whose account grant the plan can't write fails the gate", () => {
    // Linked in CourseBuilder, but Rails has no email for them, so the plan gives them nothing.
    const linked = { ...withBoth(), entitlements: [], memberships: [] };
    const source = railsExport([plan(), legacy()]);
    const noEmail = {
      ...source,
      users: source.users.map((user) => Object.assign({}, user, { email: null })),
    };
    const analysis = analyze(noEmail, linked, NOW);
    assert.deepEqual(
      analysis.plan.coveredByAccountGrant,
      [],
      "no row closes, so no other list has them",
    );
    assert.deepEqual(analysis.coveredWithoutAccountGrant, [legacyRow()]);
    assert.match(
      receipt({ source: noEmail, analysis }).gate.failures.join(),
      /1 legacy grants are left out .*leaves no live account grant/,
    );
    assert.deepEqual(
      analyze(noEmail, linked, NOW, { pass: "identity" }).coveredWithoutAccountGrant,
      [],
    );
    // With their old grant still live, the plan holds it, and they have that one.
    const holding = {
      ...linked,
      entitlements: withBoth().entitlements.filter((row) => row.id === legacyRow()),
    };
    const held = analyze(noEmail, holding, NOW);
    assert.ok(held.plan.ops.every((op) => op.kind !== "entitlement_revoke"));
    assert.deepEqual(held.coveredWithoutAccountGrant, []);
    const block = receipt({ source: noEmail, analysis: held }).backingGrants.coveredByAccountGrant;
    assert.deepEqual([block.count, block.noLiveGrant.count], [0, 0]);
  });

  void test("the list says when the checker has to look at another subscription or team", () => {
    const stored = { ...SAME_PLAN, stripeSubscriptionIdPresent: true };
    const unpaid = plan({ status: "unpaid" });
    const owns = (team: Partial<CbSnapshot["handedOver"][number]>): CbSnapshot => ({
      ...EMPTY,
      handedOver: [{ organizationId: ids.org("7999"), sourceId: "9999", ...team }],
    });
    const byAccount = owns({ organizationId: ids.org(ACCOUNT) });
    const cases: readonly [readonly Line[], CbSnapshot, string, readonly string[], string[]][] = [
      [[legacy()], EMPTY, "account_plan_ended", [], []],
      [[legacy(stored)], EMPTY, "account_plan_ended", [], ["names_another_subscription"]],
      [[unpaid, legacy()], EMPTY, "account_plan_not_paid", [PLAN], []],
      [
        [unpaid, legacy(stored)],
        EMPTY,
        "account_plan_not_paid",
        [PLAN],
        ["names_another_subscription"],
      ],
      [[legacy()], byAccount, "account_plan_ended", [], ["coursebuilder_team"]],
      [
        [unpaid, legacy()],
        owns({ sourceId: PLAN }),
        "account_plan_not_paid",
        [PLAN],
        ["coursebuilder_team"],
      ],
      // The record names an ended plan of the account: that is the one to look at.
      [
        [legacy({ ...stored, railsAccountSubscriptionId: "9400" })],
        EMPTY,
        "account_plan_ended",
        ["9400"],
        [],
      ],
    ];
    for (const [lines, before, reason, plans, alsoCheck] of cases) {
      const analysis = analyze(railsExport(lines), before, NOW);
      assert.deepEqual(
        analysis.plan.legacyAccountReview.map((entry) => [
          entry.reason,
          entry.row,
          entry.railsAccountSubscriptionIds,
          entry.alsoCheck,
        ]),
        [[reason, "not_given", plans, alsoCheck]],
      );
    }
    const block = receipt(run([legacy(stored)])).backingGrants.legacyNotGiven;
    assert.deepEqual(block.alsoCheck, { names_another_subscription: 1 });
  });

  void test("a resume keeps the approval of the covered list: the rows closed before the stop are on it", () => {
    const other = "7802";
    const before = withBoth([plan(), legacy({}), legacy({}, other)]);
    const lines = [plan(), legacy(), legacy(SAME_PLAN, other)];
    const whole = run(lines, before);
    const approved = receipt(whole).backingGrants.coveredByAccountGrant;
    assert.equal(approved.count, 2);
    const appliedOps = whole.plan.ops.slice(0, 1);
    const rest = run(lines, simulateApply(before, appliedOps, at(0)));
    assert.equal(rest.plan.ops.length, 1);
    const resumed = receipt(rest, {}, appliedOps).backingGrants.coveredByAccountGrant;
    assert.deepEqual([resumed.count, resumed.sha256], [2, approved.sha256]);
    assert.equal(resumed.noLiveGrant.count, 0);
    // A new run has only the rest to approve, and the closed one is on the other count.
    const anew = receipt(rest).backingGrants.coveredByAccountGrant;
    assert.deepEqual([anew.count, anew.noLiveGrant.count], [1, 1]);
    assert.notEqual(anew.sha256, approved.sha256);
  });

  void test("an approval of the not-given list ends when a reason, a plan or a check changes", () => {
    const stored = { ...SAME_PLAN, stripeSubscriptionIdPresent: true };
    const lists = [
      [legacy()],
      [legacy(stored)],
      [plan({ status: "unpaid" }), legacy()],
      [plan({ id: "9502", status: "unpaid" }), legacy()],
    ].map((lines) => receipt(run(lines)).backingGrants.legacyNotGiven);
    assert.deepEqual(
      lists.map((block) => names(block)),
      lists.map(() => [`${LEGACY}:${PERSON}`]),
    );
    assert.equal(new Set(lists.map((block) => block.sha256)).size, lists.length);
    // The two reasons a person without any running plan can have.
    const closed = run([plan(), legacy()], withBoth()).after;
    const [ended, gone] = [legacy(), legacy({})].map(
      (line) => receipt(run([line], closed)).backingGrants.legacyNotGiven,
    );
    assert.deepEqual(ended?.byReason, { account_plan_ended: 1 });
    assert.deepEqual(gone?.byReason, { different_customer: 1 });
    assert.notEqual(ended?.sha256, gone?.sha256);
  });

  void test("the plan file keeps the reason, and an older plan file still reads", () => {
    const { plan: made } = run([plan(), legacy()], withBoth());
    const text = serializePlan({
      exportSha256: "e",
      database: "d",
      hostSha256: "h",
      databaseUserSha256: "u",
      pass: "full",
      gateInputs: defaultGateInputs({ acceptCoveredByAccountGrant: "a" }),
      generatedAt: at(0),
      ops: made.ops,
    });
    assert.deepEqual(parsePlan(text).ops, made.ops);
    assert.equal(parsePlan(text).gateInputs.acceptCoveredByAccountGrant, "a");
    const older = text.replace('"acceptCoveredByAccountGrant":"a",', "");
    assert.notEqual(older, text);
    assert.equal(parsePlan(older).gateInputs.acceptCoveredByAccountGrant, null);
    const beforeNames = text.replace('"acceptLegacyNotGiven":null,"giveLegacyGrants":[],', "");
    assert.notEqual(beforeNames, text);
    assert.equal(parsePlan(beforeNames).gateInputs.acceptLegacyNotGiven, null);
    assert.deepEqual(parsePlan(beforeNames).gateInputs.giveLegacyGrants, []);
  });

  void test("an export from before this rule is refused", () => {
    const old = JSON.stringify({ ...legacy(), accountMatch: undefined });
    const manifest = (format: string) =>
      JSON.stringify({
        kind: "manifest",
        format,
        exportedAt: at(0),
        counts: {
          user: 0,
          role_grant: 0,
          basic_grant: 0,
          subscription: 0,
          purchase: 0,
          pro_holder: 0,
          backing_grant: 1,
        },
      });
    assert.throws(
      () => parseRailsAccessExport(`${old}\n${manifest("egghead-rails-access-export/v4")}`),
      new RailsExportError("line 1: legacy_subscription without accountMatch"),
    );
    assert.throws(
      () =>
        parseRailsAccessExport(
          `${JSON.stringify(legacy())}\n${manifest("egghead-rails-access-export/v3")}`,
        ),
      RailsExportError,
    );
  });

  void test("ids stay the July projection's", () => {
    assert.equal(
      legacyRow(),
      projectionIds.entitlement(`rails_legacy_subscription:${LEGACY}:${PERSON}`),
    );
  });
});
