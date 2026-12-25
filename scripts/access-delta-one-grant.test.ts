// One access grant per plan: a legacy subscription's grant has no end date, so
// it goes when the same person's account grant pays for the same plan, and only
// then. Pure tests; the MySQL suite in access-delta.test.ts applies and rolls back.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  COVER_MARGIN_MS,
  COVERED_BY_ACCOUNT_GRANT,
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
const SAME_PLAN: Match = { railsAccountId: ACCOUNT, accountSubscriptionOnRecord: true };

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
  options: { atMs?: number; people?: readonly string[]; pro?: readonly string[] } = {},
) {
  const atMs = options.atMs ?? NOW;
  const source = railsExport(lines, atMs, options.people, options.pro);
  const analysis = analyze(source, snapshot, atMs);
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

function receipt(result: { source: Run["source"]; analysis: DeltaAnalysis }, inputs = {}) {
  return buildReceipt(result.source, result.analysis, {
    mode: "dry-run",
    generatedAt: new Date(NOW).toISOString(),
    target: { runtime: "local", hostSha256: "", databaseUserSha256: "", database: "fixture_test" },
    gateInputs: defaultGateInputs({ allowBackingGrowth: true, ...inputs }),
    previousBackingCounts: {},
  });
}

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
    const own = { railsAccountId: null, accountSubscriptionOnRecord: false };
    assertKept(run([team, legacy(own)], withBoth([team, legacy({})])), "different_customer");
    // Their own customer has an account in Rails that never had a subscription.
    const bare = { railsAccountId: ACCOUNT, accountSubscriptionOnRecord: false };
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
    assertKept(
      run([plan(), legacy({ ...stored, railsAccountSubscriptionId: "9400" })], withBoth()),
      "different_subscription",
    );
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
        [
          [
            LEGACY,
            name === "unpaid" ? "account_plan_not_paid" : "account_plan_ended",
            "not_restored",
          ],
        ],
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
    assert.deepEqual(review(next), [[LEGACY, "account_plan_ended", "not_restored"]]);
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
    const own = { railsAccountId: null, accountSubscriptionOnRecord: false };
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
        ...old((person) => ({ railsAccountId: `75${person}`, accountSubscriptionOnRecord: true })),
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
    const ops = result.plan.ops;
    const without = (change: (row: CbSnapshot["entitlements"][number]) => object) => ({
      ...result.after,
      entitlements: result.after.entitlements.map((row) =>
        row.id === seatRow() ? Object.assign({}, row, change(row)) : row,
      ),
    });
    assert.deepEqual(coveredWithoutAccountGrant(ops, result.after, NOW), []);
    for (const change of [
      { deletedAt: at(0) },
      { expiresAt: at(1) },
      { expiresAt: null },
      { userId: "someone-else" },
    ]) {
      const broken = without(() => change);
      assert.deepEqual(coveredWithoutAccountGrant(ops, broken, NOW), [legacyRow()]);
    }
    const analysis = { ...result.analysis, coveredWithoutAccountGrant: [legacyRow()] };
    assert.match(
      receipt({ source: result.source, analysis }).gate.failures.join(),
      /leave no live account grant .*do not apply/,
    );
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
