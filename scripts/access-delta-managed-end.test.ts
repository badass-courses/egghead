// Managed team grants end 30 days after the last day the team paid for, in UTC,
// or with that day when the team cancelled. Rails can leave such a team switched
// on, so an existing row takes that end too. Pure tests; the MySQL suite in
// access-delta.test.ts applies and rolls back.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MANAGED_GRACE_DAYS,
  managedAccessEnd,
  MANAGED_TEAM_NOT_PAID,
  membershipGrants,
  simulateApply,
  type CbSnapshot,
} from "../apps/web/src/access/rails-access-delta";
import {
  gateInputsDiff,
  parsePlan,
  serializePlan,
} from "../apps/web/src/access/rails-access-delta-plan";
import { openManagedRows } from "./access-delta-managed-rows";
import {
  analysisForUsers,
  analyze,
  defaultGateInputs,
  managedOtherRemovals,
  MANAGED_TEAM_DATED,
  MANAGED_TEAM_OTHER_REMOVAL,
  revokesOnHeldUsers,
} from "./access-delta-run";
import {
  at,
  DAY,
  EMPTY,
  hasPro,
  isLive,
  NOW,
  PERSON,
  receipt,
  run,
  type Line,
  type Run,
} from "./access-delta-scenario.fixtures";
import { backingGrant, ids, member, subscription } from "./access-delta.fixtures";

const TEAM = "7702";
const managedRow = (team = TEAM, person = PERSON) =>
  ids.backingEntitlement("rails_managed_subscription", team, person);
const day = (days: number) => at(days).slice(0, 10);
const midnight = (days: number) => `${day(days)}T00:00:00.000Z`;
/** The end of a grant whose team paid to that day: the day itself, then 30 more. */
const graceEnd = (paidTo: number) => midnight(paidTo + 31);

type Held = "cancelled" | "period_end_stale" | "no_period_end" | "no_subscription" | null;
const team = (
  paidTo: string | null,
  heldReason: Held = null,
  person = PERSON,
  id = TEAM,
): Line => ({
  ...backingGrant(
    "managed_subscription",
    id,
    person,
    paidTo === null ? {} : { currentPeriodEnd: paidTo },
  ),
  heldReason,
});
const ownPlan = (ends = at(60)): Line =>
  subscription("9501", "7501", "active", 1, ends, [
    member("8501", PERSON, { member: true, owner: true }),
  ]);
const course: Line = {
  kind: "purchase",
  railsSellablePurchaseId: "99301",
  railsUserId: PERSON,
  railsApplicationId: "10",
  sellableType: "Playlist",
  sellableId: "555",
  purchaseState: "completed",
  bulk: false,
  restrictedToCountry: null,
  expiresAt: null,
  createdAt: "2026-01-05 00:00:00",
};

/** An old legacy subscription of theirs, beside the team. */
const old = (ends: string): Line =>
  backingGrant("legacy_subscription", "7801", PERSON, { currentPeriodEnd: ends });
const oldRow = ids.backingEntitlement("rails_legacy_subscription", "7801", PERSON);
const courseRows = (snapshot: CbSnapshot) =>
  snapshot.entitlements.filter(
    (row) => row.sourceType === "rails_sellable_purchase" && row.deletedAt === null,
  );

/** CourseBuilder as it is today: the team's row has no end date. */
function openRow(lines: readonly Line[] = [team(day(20))], people?: readonly string[]): CbSnapshot {
  const { after } = run(lines, EMPTY, people ? { people } : {});
  return {
    ...after,
    entitlements: after.entitlements.map((row) =>
      row.sourceType === "rails_managed_subscription"
        ? Object.assign({}, row, {
            expiresAt: null,
            metadata: Object.assign({}, row.metadata, { accessLaw: "lenient_status_v1" }),
          })
        : row,
    ),
  };
}
const endOf = (snapshot: CbSnapshot, id = managedRow()) =>
  snapshot.entitlements.find((row) => row.id === id)?.expiresAt;
const kinds = (result: Run) => result.plan.ops.map((op) => op.kind);
const ended = (result: Run) =>
  result.plan.managedEnds.map((entry) => [entry.railsSourceId, entry.expiresAt]);

const listOf = (...args: Parameters<typeof receipt>) => receipt(...args).backingGrants.managedEnds;
/** What the approval list says about each grant. */
const listed = (result: Run) =>
  listOf(result).grants.map((grant) => [grant.railsUserId, grant.reason, grant.end]);
const heldIn = (result: Run) => receipt(result).heldManagedSubscriptions;
const accounts = (built: ReturnType<typeof receipt>) => built.backingGrants.openManagedRows;
const APPROVE = /--accept-managed-ends/;
const asks = (result: Run, inputs = {}, applied: Run["plan"]["ops"] = []) =>
  APPROVE.test(receipt(result, inputs, applied).gate.failures.join());

const end = (currentPeriodEnd: string | null, heldReason: Held = null) =>
  managedAccessEnd({ currentPeriodEnd, heldReason });

void describe("managed team grants end after the paid-to day", () => {
  void test("paid-to day plus 30 days for a team that hasn't cancelled, and no grace for one that has", () => {
    assert.equal(MANAGED_GRACE_DAYS, 30);
    assert.equal(end("2026-12-01"), "2027-01-01T00:00:00.000Z", "through December 31");
    assert.equal(end("2026-12-01", "period_end_stale"), "2027-01-01T00:00:00.000Z");
    assert.equal(end("2026-12-01", "cancelled"), "2026-12-02T00:00:00.000Z");
    assert.equal(end("2028-01-30 23:30:00"), "2028-03-01T00:00:00.000Z", "over a leap day");
    assert.equal(end(null), null);
    assert.equal(end(null, "cancelled"), null);
    assert.equal(end("not a date"), null);
  });

  void test("a paid team's row gets its end, the paid-to day stays in the metadata, and nobody loses access", () => {
    const before = openRow();
    assert.equal(hasPro(before, NOW + 400 * DAY), true, "the open row never ends");
    const result = run([team(day(20))], before);
    assert.deepEqual(kinds(result), ["entitlement_update"]);
    const row = result.after.entitlements.find((entry) => entry.id === managedRow());
    assert.equal(row?.expiresAt, graceEnd(20));
    assert.equal(row.metadata["currentPeriodEnd"], midnight(20), "what they paid to");
    assert.equal(row.metadata["accessLaw"], "managed_paid_through_grace_v1");
    assert.deepEqual(ended(result), [[TEAM, graceEnd(20)]], "a first end needs an approval");
    assert.equal(hasPro(result.after, Date.parse(graceEnd(20)) - 1), true);
    assert.equal(hasPro(result.after, Date.parse(graceEnd(20))), false);
    const built = receipt(result);
    assert.equal(built.changes.byClass[MANAGED_TEAM_NOT_PAID], 0);
    assert.equal(built.changes.byClass[MANAGED_TEAM_DATED], 1);
    assert.deepEqual(listed(result), [[PERSON, "paid", "first"]]);
    assert.equal(asks(result), true);
    assert.equal(asks(result, { acceptManagedEnds: listOf(result).sha256 }), false);
  });

  void test("a late transfer: the end is days away, and somebody has approved it before it comes", () => {
    // Paid to 29 days ago. Rails may or may not have called the team stale yet.
    for (const reason of [null, "period_end_stale"] as const) {
      const lines = [team(day(-29), reason)];
      const result = run(lines, openRow());
      assert.equal(endOf(result.after), midnight(2));
      assert.deepEqual(listed(result), [[PERSON, "in_grace", "first"]]);
      assert.equal(asks(result), true);
      assert.equal(asks(result, { allowLargeRevoke: true }), true);
      // Once it has passed there is nothing left to approve, and the person still shows.
      const passed = run(lines, result.after, { atMs: NOW + 5 * DAY });
      assert.deepEqual(passed.plan.ops, []);
      assert.equal(asks(passed), false);
      const { count, alreadyEnded } = listOf(passed);
      assert.equal(count, 0);
      assert.deepEqual(
        alreadyEnded.grants.map((grant) => [grant.railsUserId, grant.expiresAt]),
        [[PERSON, midnight(2)]],
      );
      assert.equal(listOf(result).alreadyEnded.count, 0);
    }
  });

  void test("the paid-to day itself is still paid, and the grace starts after it", () => {
    const reasons = [day(0), day(-1)].map(
      (paidTo) => listed(run([team(paidTo)], openRow()))[0]?.[1],
    );
    assert.deepEqual(reasons, ["paid", "in_grace"]);
  });

  void test("an end that moves earlier needs an approval, and one that moves later doesn't", () => {
    const dated = run([team(day(20))], openRow()).after;
    const earlier = run([team(day(5))], dated);
    assert.equal(endOf(earlier.after), graceEnd(5));
    assert.deepEqual(listed(earlier), [[PERSON, "paid", "earlier"]]);
    assert.equal(asks(earlier), true);
    const later = run([team(day(50))], dated);
    assert.deepEqual(kinds(later), ["entitlement_extend"]);
    assert.deepEqual(listed(later), []);
    assert.equal(asks(later), false);
    // The same for a team that cancelled, when Rails corrects its last paid day.
    const cancelled = run([team(day(-10), "cancelled")], openRow()).after;
    const corrected = run([team(day(-5), "cancelled")], cancelled);
    assert.equal(endOf(corrected.after), midnight(-4));
    assert.equal(asks(corrected), false);
    assert.equal(listOf(corrected).alreadyEnded.count, 0, "it has another end until this run");
    assert.equal(receipt(corrected).changes.byClass[MANAGED_TEAM_NOT_PAID], 0);
    assert.equal(receipt(corrected).changes.byClass["entitlement_extend"], 1);
    const back = run([team(day(-15), "cancelled")], cancelled);
    assert.deepEqual(listed(back), [[PERSON, "cancelled", "earlier"]]);
    assert.equal(asks(back), true);
  });

  void test("a new managed grant has its end from the start, so there is nothing to approve", () => {
    const result = run([team(day(20))], EMPTY);
    assert.equal(endOf(result.after), graceEnd(20));
    assert.deepEqual(listed(result), []);
    assert.equal(asks(result), false);
  });

  void test("a renewal we haven't imported yet costs nobody anything, and the next import moves the end", () => {
    const dated = run([team(day(20))], openRow()).after;
    // Late in Rails for 25 days: still in, nothing to change and nothing to approve.
    for (const reason of [null, "period_end_stale"] as const) {
      const late = run([team(day(20), reason)], dated, { atMs: NOW + 45 * DAY });
      assert.deepEqual(late.plan.ops, []);
      assert.deepEqual(late.plan.heldManagedSubscriptions, []);
      assert.equal(hasPro(late.after, NOW + 45 * DAY), true);
      assert.doesNotMatch(receipt(late).gate.failures.join(), /managed/);
    }
    const paid = run([team(day(50))], dated, { atMs: NOW + 45 * DAY });
    assert.deepEqual(kinds(paid), ["entitlement_extend"]);
    assert.equal(endOf(paid.after), graceEnd(50));
  });

  void test("the grace ends exactly after its last day, with or without Rails' own reason", () => {
    const last = Date.parse(graceEnd(0));
    const { heldReason: _absent, ...older } = team(day(0));
    for (const line of [team(day(0)), team(day(0), "period_end_stale"), older]) {
      const inside = run([line], EMPTY, { atMs: last - 1 });
      assert.equal(endOf(inside.after), graceEnd(0));
      assert.equal(hasPro(inside.after, last - 1), true);
      const past = run([line], EMPTY, { atMs: last });
      assert.deepEqual(past.plan.ops, []);
      assert.deepEqual(
        past.plan.heldManagedSubscriptions.map((held) => held.reason),
        ["period_end_stale"],
      );
    }
  });

  void test("a team that stopped paying ends: past the grace, or with its last paid day if it cancelled", () => {
    for (const [paidTo, reason, ends] of [
      [-10, "cancelled", midnight(-9)],
      [-40, "period_end_stale", graceEnd(-40)],
      [-40, null, graceEnd(-40)],
    ] as const) {
      const lines = [team(day(paidTo), reason)];
      const result = run(lines, openRow());
      assert.deepEqual(kinds(result), ["entitlement_update"]);
      assert.deepEqual(ended(result), [[TEAM, ends]]);
      assert.equal(endOf(result.after), ends);
      assert.equal(hasPro(result.after, NOW), false);
      assert.ok(isLive(result.after, managedRow()), "dated, not closed");
      assert.equal(result.plan.heldEntitlementIds.has(managedRow()), false, "nothing to excuse");
      // Rails still says pro and they signed in yesterday: no open bare-pro grant instead.
      assert.deepEqual(result.plan.barePro.active, []);
      assert.deepEqual(result.plan.barePro.held, []);
      assert.deepEqual(result.plan.heldManagedSubscriptions, []);
      assert.equal(result.analysis.after.summary.overGrantUsers, 0);
      // The next day's run has nothing to do and nothing to approve.
      const next = run(lines, result.after, { atMs: NOW + DAY });
      assert.deepEqual(next.plan.ops, []);
      assert.deepEqual(ended(next), []);
    }
  });

  void test("a team that cancels loses the grace, but keeps the days it paid for", () => {
    for (const before of [openRow(), run([team(day(12))], openRow()).after]) {
      const result = run([team(day(12), "cancelled")], before);
      assert.deepEqual(kinds(result), ["entitlement_update"]);
      assert.deepEqual(ended(result), [[TEAM, midnight(13)]]);
      assert.equal(listed(result)[0]?.[1], "cancelled", "not shown as a team that pays");
      assert.equal(receipt(result).changes.byClass[MANAGED_TEAM_NOT_PAID], 1);
      assert.equal(hasPro(result.after, NOW), true);
      assert.equal(hasPro(result.after, Date.parse(midnight(13)) - 1), true);
      assert.equal(hasPro(result.after, Date.parse(midnight(13))), false);
      const built = receipt(result, {
        acceptManagedEnds: receipt(result).backingGrants.managedEnds.sha256,
      });
      assert.doesNotMatch(built.gate.failures.join(), /over-granted|--accept-managed-ends/);
    }
  });

  void test("a held team that pays again: the member is back in, and the past date doesn't stick", () => {
    const out = run([team(day(-10), "cancelled")], openRow()).after;
    assert.equal(hasPro(out, NOW + DAY), false);
    const back = run([team(day(25))], out, { atMs: NOW + 2 * DAY });
    assert.deepEqual(kinds(back), ["entitlement_extend"]);
    assert.deepEqual(ended(back), []);
    assert.equal(endOf(back.after), graceEnd(25));
    assert.equal(hasPro(back.after, NOW + 2 * DAY), true);
    assert.equal(hasPro(back.after, Date.parse(graceEnd(25))), false);
  });

  void test("someone with a plan of their own keeps it: only the managed row ends", () => {
    const before = openRow([team(day(20)), ownPlan()]);
    const result = run([team(day(-10), "cancelled"), ownPlan()], before);
    assert.deepEqual(kinds(result), ["entitlement_update"]);
    assert.deepEqual(ended(result), [[TEAM, midnight(-9)]]);
    assert.equal(hasPro(result.after, NOW), true);
    assert.equal(hasPro(result.after, NOW + 60 * DAY), false, "then their own plan's end counts");
    assert.deepEqual(result.plan.heldManagedSubscriptions, []);
    assert.equal(receipt(result).changes.byClass[MANAGED_TEAM_OTHER_REMOVAL], 0);
  });

  void test("anything else that goes for the same person has its own line", () => {
    const before = openRow([team(day(20)), ownPlan()]);
    // Their own plan ended in Rails too. The same day, somebody else's plan ended.
    const other = subscription("9502", "7502", "active", 1, at(60), [
      member("8502", "302", { member: true, owner: true }),
    ]);
    const people = [PERSON, "302"];
    const both = openRow([team(day(20)), ownPlan(), other], people);
    const result = run([team(day(-10), "cancelled")], both, { people, pro: [PERSON] });
    const built = receipt(result);
    const others = built.backingGrants.managedEnds.otherRemovals;
    assert.ok(others.count > 0);
    assert.equal(built.changes.byClass[MANAGED_TEAM_OTHER_REMOVAL], others.count);
    assert.ok(others.ops.every((op) => op.railsUserIds.join() === PERSON));
    assert.equal(
      built.changes.byClass["entitlement_revoke"],
      others.ops.filter((op) => op.kind === "entitlement_revoke").length,
      "the other person's rows stay on the ordinary line",
    );
    assert.equal(
      Object.values(built.changes.byClass).reduce((sum, count) => sum + count, 0),
      built.changes.total,
    );
    // The approval covers both, and the rest still counts toward the alarm.
    const alone = listOf(run([team(day(-10), "cancelled")], openRow()));
    assert.equal(alone.count, 1);
    assert.notEqual(built.backingGrants.managedEnds.sha256, alone.sha256);
    assert.equal(built.backingGrants.managedEnds.count, 1);
    assert.equal(
      result.analysis.largeRevoke.revokes,
      result.plan.ops.filter((op) => op.kind !== "entitlement_update").length,
    );
    // A later run: the managed row has its end already, and a removal still shows.
    const first = run([team(day(-10), "cancelled"), ownPlan()], before).after;
    const later = run([team(day(-10), "cancelled")], first, { atMs: NOW + DAY });
    assert.deepEqual(ended(later), []);
    assert.equal(managedOtherRemovals(later.plan, first).length, later.plan.ops.length);
    assert.ok(later.plan.ops.length > 0);
    // No date to approve this time, but what goes still needs it.
    assert.equal(listOf(later).count, 0);
    assert.equal(asks(later), true);
    assert.equal(asks(later, { acceptManagedEnds: listOf(later).sha256 }), false);
  });

  void test("someone who bought a course keeps it, and a course bought later still arrives", () => {
    const before = openRow([team(day(20)), course]);
    const bought = courseRows(before);
    assert.equal(bought.length, 1);
    const result = run([team(day(-10), "cancelled"), course], before);
    assert.deepEqual(kinds(result), ["entitlement_update"]);
    assert.deepEqual(courseRows(result.after), bought);
    // Bought after the team stopped paying: nothing about this person is frozen.
    const out = run([team(day(-10), "cancelled")], openRow()).after;
    const later = run([team(day(-10), "cancelled"), course], out, { atMs: NOW + DAY });
    assert.deepEqual(kinds(later), ["entitlement_grant"]);
    assert.equal(courseRows(later.after).length, 1);
    assert.equal(endOf(later.after), midnight(-9));
  });

  void test("no date at all: the row is kept, listed and approved the way it was", () => {
    for (const reason of ["no_period_end", "no_subscription", "cancelled"] as const) {
      const before = openRow();
      const result = run([team(null, reason)], before);
      assert.deepEqual(result.plan.ops, []);
      assert.deepEqual(ended(result), []);
      assert.equal(endOf(result.after), null);
      assert.deepEqual(
        result.plan.heldManagedSubscriptions.map((held) => [held.railsSourceId, held.reason]),
        [[TEAM, reason]],
      );
      assert.equal(receipt(result).heldManagedSubscriptions.count, 1, "listed once");
      const failures = receipt(result).gate.failures.join();
      assert.match(failures, /--accept-stale-managed/);
      assert.doesNotMatch(failures, APPROVE);
    }
  });

  void test("two teams, one ended and one without a date: both rows are kept, and both are listed", () => {
    const OTHER = "7703";
    const both = openRow([team(day(20)), team(day(20), null, PERSON, OTHER)]);
    for (const [first, second] of [
      [TEAM, OTHER],
      [OTHER, TEAM],
    ] as const) {
      const lines = [
        team(day(-10), "cancelled", PERSON, first),
        team(null, "no_period_end", PERSON, second),
      ];
      const result = run(lines, both);
      assert.deepEqual(result.plan.ops, []);
      assert.equal(hasPro(result.after, NOW + 400 * DAY), true);
      assert.deepEqual(
        new Map(
          receipt(result).heldManagedSubscriptions.subscriptions.map((held) => [
            held.railsSourceId,
            held.reason,
          ]),
        ),
        new Map([
          [first, "cancelled"],
          [second, "no_period_end"],
        ]),
      );
      assert.match(receipt(result).gate.failures.join(), /--accept-stale-managed/);
      // Without a live row of its own, the undated team protects nothing.
      const onlyFirst = run(lines, openRow([team(day(20), null, PERSON, first)]));
      assert.deepEqual(ended(onlyFirst), [[first, midnight(-9)]]);
    }
  });

  void test("no date, and a plan of their own: the managed row stays and is listed, and nothing else is frozen", () => {
    const before = openRow([team(day(20)), ownPlan()]);
    const lines = [team(null, "no_period_end"), ownPlan(), course];
    const result = run(lines, before);
    assert.deepEqual(kinds(result), ["entitlement_grant"], "the course arrives");
    assert.ok(isLive(result.after, managedRow()));
    assert.equal(endOf(result.after), null);
    const held = receipt(result).heldManagedSubscriptions;
    assert.deepEqual(
      held.subscriptions.map((entry) => entry.railsSourceId),
      [TEAM],
    );
    const stale = (inputs = {}) =>
      /--accept-stale-managed/.test(receipt(result, inputs).gate.failures.join());
    assert.equal(stale(), true);
    assert.equal(stale({ acceptStaleManaged: held.sha256 }), false);
    // Their own plan goes from Rails: the managed row still gives access.
    const later = run([team(null, "no_period_end")], result.after);
    assert.equal(hasPro(later.after, NOW + 400 * DAY), true);
    // A second team that cancelled ends as usual, because they aren't held.
    const teams = [team(day(-10), "cancelled", PERSON, "7703"), ...lines];
    const second = run(
      teams,
      openRow([team(day(20)), team(day(20), null, PERSON, "7703"), ownPlan()]),
    );
    assert.deepEqual(ended(second), [["7703", midnight(-9)]]);
    assert.ok(isLive(second.after, managedRow()));
    // Deleted in Rails: nothing is kept.
    const gone = run(lines, before, { people: [], pro: [PERSON] });
    assert.equal(isLive(gone.after, managedRow()), false);
    assert.equal(receipt(gone).heldManagedSubscriptions.count, 0);
  });

  void test("no live row to date: nobody new gets a grant from an unpaid team", () => {
    const closed = openRow();
    const gone: CbSnapshot = {
      ...closed,
      entitlements: closed.entitlements.map((row) => Object.assign({}, row, { deletedAt: at(-1) })),
    };
    for (const snapshot of [EMPTY, gone]) {
      const result = run([team(day(-10), "cancelled")], snapshot);
      assert.deepEqual(result.plan.ops, []);
      assert.deepEqual(ended(result), []);
      assert.equal(result.plan.heldManagedSubscriptions.length, 1);
      // The same while a cancelled team still has paid days left.
      const paidDays = run([team(day(12), "cancelled")], snapshot);
      assert.deepEqual(paidDays.plan.ops, []);
      assert.equal(paidDays.plan.heldManagedSubscriptions.length, 1);
    }
  });

  void test("someone deleted in Rails loses the row like any other, instead of getting an end date", () => {
    const result = run([team(day(12), "cancelled")], openRow(), { people: [], pro: [PERSON] });
    assert.deepEqual(kinds(result), ["entitlement_revoke"]);
    assert.deepEqual(ended(result), []);
    assert.equal(hasPro(result.after, NOW), false);
    assert.equal(result.plan.orphanRowsRevoked, 1);
  });

  void test("the plan file keeps the approval, and an older plan file still reads", () => {
    const { plan } = run([team(day(-10), "cancelled")], openRow());
    const gateInputs = defaultGateInputs({ acceptManagedEnds: "a" });
    const to = { userId: "u", organizationId: null };
    const removals = [
      { key: "k", kind: "membership_revoke", railsUserIds: [PERSON], to: null },
      { key: "l", kind: "membership_update", railsUserIds: [PERSON], to: { ...to, seat: false } },
      {
        key: "m",
        kind: "entitlement_update",
        railsUserIds: [],
        to: { ...to, entitlementType: "t", expiresAt: null },
      },
    ];
    const text = serializePlan({
      managedOtherRemovals: removals,
      exportSha256: "e",
      database: "d",
      hostSha256: "h",
      databaseUserSha256: "u",
      pass: "full",
      gateInputs,
      generatedAt: at(0),
      ops: plan.ops,
    });
    const read = parsePlan(text);
    assert.deepEqual(read.ops, plan.ops);
    assert.deepEqual(gateInputsDiff(read.gateInputs, gateInputs), []);
    assert.deepEqual(gateInputsDiff(read.gateInputs, defaultGateInputs()), ["acceptManagedEnds"]);
    assert.deepEqual(read.managedOtherRemovals, removals);
    const older = text
      .replace('"acceptManagedEnds":"a",', "")
      .replace(`,"managedOtherRemovals":${JSON.stringify(removals)}`, "");
    assert.equal(older.includes("managedOtherRemovals"), false);
    assert.equal(parsePlan(older).gateInputs.acceptManagedEnds, null);
    assert.deepEqual(parsePlan(older).managedOtherRemovals, []);
  });

  void test("a resume shows everything that was approved, wherever the run stopped", () => {
    // One team cancelled and one pays. The first person's own plan ended as well.
    const people = [PERSON, "302"];
    const OTHER = "7703";
    const before = openRow([team(day(20)), team(day(20), null, "302", OTHER), ownPlan()], people);
    const lines = [team(day(-10), "cancelled"), team(day(20), null, "302", OTHER)];
    const whole = run(lines, before, { people });
    const approved = listOf(whole);
    assert.equal(approved.count, 2);
    assert.ok(approved.otherRemovals.count > 1);
    assert.ok(whole.plan.ops.some((op) => op.kind === "membership_revoke"));
    const inputs = { acceptManagedEnds: approved.sha256 };
    for (const stop of whole.plan.ops.keys()) {
      const applied = whole.plan.ops.slice(0, stop + 1);
      const rest = run(lines, simulateApply(before, applied, at(0)), { people });
      assert.equal(rest.plan.ops.length, whole.plan.ops.length - applied.length);
      const resumed = receipt(rest, inputs, applied, approved.otherRemovals.ops);
      assert.deepEqual(resumed.backingGrants.managedEnds, {
        ...approved,
        acceptedSha256: approved.sha256,
      });
      assert.doesNotMatch(resumed.gate.failures.join(), APPROVE);
    }
    // One the review didn't have asks again.
    const fewer = approved.otherRemovals.ops.slice(1);
    assert.equal(listOf(whole, inputs, [], fewer).sha256, approved.sha256);
    const odd = {
      key: "6:entitlement_revoke:x",
      kind: "entitlement_revoke",
      railsUserIds: ["9"],
      to: null,
    };
    assert.notEqual(listOf(whole, inputs, [], [odd]).sha256, approved.sha256);
  });

  void test("the approval of other removals names the people and what the row becomes", () => {
    const before = openRow([team(day(20)), ownPlan()]);
    const shorter = (days: number) => run([team(day(-10), "cancelled"), ownPlan(at(days))], before);
    const result = shorter(30);
    const approved = listOf(result);
    const { ops } = approved.otherRemovals;
    assert.ok(ops.length > 0);
    assert.ok(ops.every((op) => op.kind === "entitlement_update" && op.to?.expiresAt === at(30)));
    assert.ok(ops.every((op) => op.to?.entitlementType === "egghead_all_access_subscription"));
    // The same rows, shortened further.
    const further = listOf(shorter(20));
    assert.deepEqual(
      further.otherRemovals.ops.map((op) => op.key),
      ops.map((op) => op.key),
    );
    assert.notEqual(further.sha256, approved.sha256);

    // On a resume a removal can reach fewer people than were reviewed, never more or other ends.
    const [first, ...rest] = ops;
    assert.ok(first?.to);
    const resumed = (reviewed: typeof first) => listOf(result, {}, [], [reviewed, ...rest]);
    const wider = resumed({ ...first, railsUserIds: [...first.railsUserIds, "9"] });
    assert.ok(wider.otherRemovals.ops.some((op) => op.railsUserIds.includes("9")));
    assert.notEqual(wider.sha256, approved.sha256, "the people are in the hash");
    assert.equal(resumed({ ...first, railsUserIds: [] }).sha256, approved.sha256);
    const otherEnd = resumed({ ...first, to: { ...first.to, expiresAt: at(40) } });
    assert.equal(otherEnd.sha256, approved.sha256);

    // A seat that goes shows as one.
    const seat = before.memberships.find((row) => membershipGrants(row));
    assert.ok(seat?.organizationId);
    const membership = {
      ...seat,
      fields: { ...seat.fields, hasAccountMemberRole: false },
      organizationId: seat.organizationId,
      invitedById: seat.userId,
      createdAt: at(0),
    };
    const op = { kind: "membership_update", key: "k", membership, reasons: ["fields"] } as const;
    assert.deepEqual(managedOtherRemovals({ ...result.plan, ops: [op] }, before), [
      {
        key: "k",
        kind: "membership_update",
        railsUserIds: [PERSON],
        to: { userId: seat.userId, organizationId: seat.organizationId, seat: false },
      },
    ]);
  });

  void test("a kept grant shows what it is worth, and a change needs a new approval", () => {
    const undated = [team(null, "no_period_end"), ownPlan()];
    const worth = (result: Run) =>
      heldIn(result).subscriptions.map((held) => [
        held.reason,
        held.liveRow,
        held.expiresAt,
        held.proElsewhere,
      ]);
    const beside = run(undated, openRow([team(day(20)), ownPlan()]));
    assert.deepEqual(worth(beside), [["no_period_end", true, null, true]]);
    assert.equal(heldIn(beside).subscriptions[0]?.entitlementId, managedRow());
    const same = run(undated, beside.after, { atMs: NOW + DAY });
    assert.equal(heldIn(same).sha256, heldIn(beside).sha256, "nothing changed");

    // Their own plan runs out: the managed row is all that is left, and nobody approved that.
    const alone = run(undated, beside.after, { atMs: NOW + 70 * DAY });
    assert.deepEqual(worth(alone), [["no_period_end", true, null, false]]);
    // The team cancels, still without a date.
    const cancelled = run([team(null, "cancelled"), ownPlan()], beside.after);
    // Rails loses the date of a team whose row has an end already.
    const dated = run(undated, run([team(day(20)), ownPlan()], openRow()).after);
    assert.deepEqual(worth(dated), [["no_period_end", true, graceEnd(20), true]]);
    // No live row at all: nothing is kept, and the person is held.
    const none = run([team(null, "no_period_end")], EMPTY);
    assert.deepEqual(worth(none), [["no_period_end", false, null, false]]);
    // A closed row is no live row, whatever end it had.
    const closed = {
      ...dated.after,
      entitlements: dated.after.entitlements.map((row) =>
        Object.assign({}, row, { deletedAt: at(-1) }),
      ),
    };
    const undatedOnly = [team(null, "no_period_end")];
    assert.deepEqual(worth(run(undatedOnly, closed)), [["no_period_end", false, null, false]]);
    // A plan of their own that arrives with this import counts already.
    const arrives = run(undated, openRow());
    assert.deepEqual(worth(arrives), [["no_period_end", true, null, true]]);
    // Two kept grants don't count as Pro elsewhere for each other.
    const two = [team(null, "no_period_end"), team(null, "no_period_end", PERSON, "7703")];
    const both = run(two, openRow([team(day(20)), team(day(20), null, PERSON, "7703")]));
    assert.deepEqual(
      worth(both).map((entry) => entry[3]),
      [false, false],
    );
    const hashes = [beside, alone, cancelled, dated, none, both].map(
      (result) => heldIn(result).sha256,
    );
    assert.equal(new Set(hashes).size, hashes.length);
    for (const result of [alone, cancelled, dated]) {
      const { failures } = receipt(result, { acceptStaleManaged: heldIn(beside).sha256 }).gate;
      assert.match(failures.join(), /--accept-stale-managed/);
    }
  });

  void test("a paid-to date too late to store is refused instead of meaning no end", () => {
    const people = [PERSON, "302"];
    // The last day whose end still fits, and the one after it.
    const fits = run([team("2037-12-18")], openRow());
    assert.equal(endOf(fits.after), "2038-01-18T00:00:00.000Z");
    assert.equal(receipt(fits).backingGrants.endlessManagedGrants.count, 0);
    for (const before of [openRow([team(day(20))], people), EMPTY]) {
      const result = run([team("2037-12-19")], before, { people });
      const built = receipt(result, { allowLargeRevoke: true });
      assert.deepEqual(
        built.backingGrants.endlessManagedGrants.grants.map((grant) => [
          grant.entitlementId,
          grant.currentPeriodEnd,
        ]),
        [[managedRow(), "2037-12-19T00:00:00.000Z"]],
      );
      assert.match(
        built.gate.failures.join(),
        /1 managed grants would never end.*correct the date/,
      );
      // Somebody else's wrong date doesn't stop a run for chosen people.
      const chosen = (id: string) =>
        receipt({ ...result, analysis: analysisForUsers(result.analysis, [id]) }).gate.failures;
      assert.match(chosen(PERSON).join(), /would never end/);
      assert.doesNotMatch(chosen("302").join(), /would never end/);
    }
    // A cancelled team with such a date keeps its row and is listed, like one without a date.
    const cancelled = receipt(run([team("2039-01-01", "cancelled")], openRow()));
    assert.equal(cancelled.backingGrants.endlessManagedGrants.count, 0);
    assert.equal(cancelled.heldManagedSubscriptions.count, 1);
    // Deleted in Rails: nothing is given, so nothing is refused.
    const gone = run([team("2037-12-19")], openRow(), { people: [], pro: [PERSON] });
    assert.equal(receipt(gone).backingGrants.endlessManagedGrants.count, 0);
  });

  void test("every managed row without an end is accounted for by its id", () => {
    const OTHER = "7703";
    const people = [PERSON, "302", "303", "304", "305", "306", "307"];
    const before = openRow(
      people.map((person) => team(day(20), null, person)),
      people,
    );
    const lines = [
      team(day(20)),
      team(day(-10), "cancelled", "302"),
      team(null, "no_period_end", "303"),
      team("2037-12-19", null, "304"),
      team(day(20), null, "305"),
      team(day(20), null, "307", OTHER),
    ];
    const result = run(lines, before, {
      people: people.filter((person) => person !== "305"),
      pro: people.filter((person) => person !== "306"),
    });
    const built = receipt(result);
    assert.equal(accounts(built).count, people.length);
    assert.deepEqual(
      new Map(accounts(built).rows.map((row) => [row.entitlementId, row.outcome])),
      new Map([
        [managedRow(), "gets_an_end"],
        [managedRow(TEAM, "302"), "gets_an_end"],
        [managedRow(TEAM, "303"), "kept"],
        [managedRow(TEAM, "304"), "date_too_late"],
        [managedRow(TEAM, "305"), "removed_deleted_in_rails"],
        [managedRow(TEAM, "306"), "removed_not_pro_in_rails"],
        [managedRow(TEAM, "307"), "removed_not_on_an_active_team"],
      ]),
    );
    assert.doesNotMatch(built.gate.failures.join(), /not accounted for/);
    // Rows with an end and closed rows aren't part of it.
    const settled = run([team(day(20))], run([team(day(20))], openRow()).after);
    assert.equal(accounts(receipt(settled)).count, 0);
    const closed = openRow();
    const gone = {
      ...closed,
      entitlements: closed.entitlements.map((row) => Object.assign({}, row, { deletedAt: at(-1) })),
    };
    assert.equal(accounts(receipt(run([team(day(20))], gone))).count, 0);

    // A row under another id would miss the lists, whether it would be closed or kept.
    const open = openRow();
    const moved = {
      ...open,
      entitlements: open.entitlements.map((row) => Object.assign({}, row, { id: "odd-row" })),
    };
    for (const line of [team(day(20)), team(null, "no_period_end")]) {
      const odd = receipt(run([line], moved));
      assert.deepEqual(accounts(odd).rows, [
        { entitlementId: "odd-row", sourceId: `${TEAM}:${PERSON}`, outcome: "unexplained" },
      ]);
      assert.match(
        odd.gate.failures.join(),
        /1 managed grants without an end are not accounted for/,
      );
    }

    // Somebody the plan can't match keeps the row. One nothing decided about is unexplained.
    const { source, plan } = run([team(day(20))], openRow());
    const undecided = { ...plan, ops: [], managedEnds: [], heldEntitlementIds: new Set<string>() };
    const outcome = (identities: typeof plan.identities) =>
      openManagedRows(source, { ...undecided, identities }, openRow())[0]?.outcome;
    assert.equal(outcome(plan.identities), "unexplained");
    const unmatched = { kind: "unresolved", reason: "empty_email" } as const;
    assert.equal(outcome(new Map([[PERSON, unmatched]])), "kept");
    const closing = {
      ...undecided,
      ops: [{ kind: "entitlement_revoke" as const, key: "k", entitlementId: managedRow() }],
    };
    const [row] = openManagedRows(source, closing, openRow());
    assert.equal(row?.outcome, "unexplained", "closed although the team still has them");
    const identity = analyze(source, openRow(), NOW, { pass: "identity" });
    assert.deepEqual(identity.openManagedRows, []);
  });

  void test("a resume keeps the approval: the rows that got their end before the stop are on the list", () => {
    const people = [PERSON, "302"];
    const lines = [team(day(-10), "cancelled"), team(day(-10), "cancelled", "302")];
    const open = run([team(day(20)), team(day(20), null, "302")], EMPTY, { people }).after;
    const before: CbSnapshot = {
      ...open,
      entitlements: open.entitlements.map((row) => Object.assign({}, row, { expiresAt: null })),
    };
    const whole = run(lines, before, { people });
    const approved = receipt(whole).backingGrants.managedEnds;
    assert.equal(approved.count, 2);
    const appliedOps = whole.plan.ops.slice(0, 1);
    const rest = run(lines, simulateApply(before, appliedOps, at(0)), { people });
    assert.equal(rest.plan.ops.length, 1);
    const resumed = receipt(rest, {}, appliedOps).backingGrants.managedEnds;
    assert.deepEqual([resumed.count, resumed.sha256], [2, approved.sha256]);
    assert.equal(resumed.grants.length, 2);
    // A new run has only the other one to approve.
    const anew = receipt(rest).backingGrants.managedEnds;
    assert.equal(anew.count, 1);
    assert.notEqual(anew.sha256, approved.sha256);
  });

  void test("a bare-pro row from an earlier run is left alone", () => {
    const bare = run([], EMPTY).after;
    const bareId = bare.entitlements[0]?.id ?? "";
    assert.equal(bare.entitlements[0]?.sourceType, "rails_bare_pro_active");
    const both = run([team(day(20))], bare).after;
    const result = run([team(day(-10), "cancelled")], both, {});
    assert.deepEqual(ended(result), [[TEAM, midnight(-9)]]);
    assert.ok(isLive(result.after, bareId));
    assert.equal(endOf(result.after, bareId), null);
  });

  void test("an old stale subscription of theirs still holds its own row", () => {
    const before = openRow([team(day(20)), old(day(5))]);
    const result = run([team(day(-10), "cancelled"), old(day(-60))], before);
    assert.deepEqual(kinds(result), ["entitlement_update"]);
    assert.ok(isLive(result.after, oldRow));
    // Held for that old row, and the one listed end isn't read as taking from a held person.
    const built = receipt(result);
    assert.equal(built.revokesOnHeldUsers.heldUsers, 1);
    assert.equal(built.revokesOnHeldUsers.ops, 0);
  });

  void test("the held check still catches any other end, row or move", () => {
    const before = openRow([team(day(20)), old(day(5))]);
    const { plan } = run([team(day(-10), "cancelled"), old(day(-60))], before);
    const op = plan.ops[0];
    assert.ok(op?.kind === "entitlement_update");
    const caught = (change: object) =>
      revokesOnHeldUsers(
        { ...plan, ops: [{ ...op, entitlement: { ...op.entitlement, ...change } }] },
        before,
      ).ops;
    assert.equal(caught({}), 0);
    assert.equal(caught({ expiresAt: midnight(-20) }), 1, "an earlier end than the list says");
    assert.equal(caught({ userId: "someone-else" }), 1);
    assert.equal(caught({ id: oldRow }), 1, "another row with the same end");
    const revoke = {
      kind: "entitlement_revoke" as const,
      key: "test",
      entitlementId: managedRow(),
    };
    assert.equal(revokesOnHeldUsers({ ...plan, ops: [revoke] }, before).ops, 1);
  });

  void test("the list has its own count and approval, apart from every other one", () => {
    const people = [PERSON, "302", "303"];
    const before = openRow(
      people.map((person) => team(day(20), null, person)),
      people,
    );
    const result = run(
      [
        team(day(-10), "cancelled"),
        team(day(-40), "period_end_stale", "302"),
        team(day(20), null, "303"),
      ],
      before,
      { people },
    );
    const built = receipt(result);
    const block = built.backingGrants.managedEnds;
    assert.equal(block.count, 3);
    assert.equal(built.changes.byClass[MANAGED_TEAM_NOT_PAID], 2);
    assert.equal(built.changes.byClass[MANAGED_TEAM_DATED], 1, "the paid team's row");
    assert.equal(built.changes.byClass["entitlement_update"], 0);
    assert.equal(
      Object.values(built.changes.byClass).reduce((sum, count) => sum + count, 0),
      built.changes.total,
    );
    const failures = (inputs: object) => receipt(result, inputs).gate.failures.join("\n");
    for (const inputs of [
      {},
      { allowLargeRevoke: true },
      { acceptStaleManaged: block.sha256 },
      { acceptCoveredByAccountGrant: block.sha256 },
      { acceptManagedEnds: "0".repeat(64) },
    ]) {
      assert.match(
        failures(inputs),
        /3 managed grants would get a first or an earlier end.*--accept-managed-ends/,
      );
    }
    assert.doesNotMatch(failures({ acceptManagedEnds: block.sha256 }), APPROVE);
    // The approval names the date as well as the person.
    const moved = run(
      [
        team(day(-10), "cancelled"),
        team(day(-41), "period_end_stale", "302"),
        team(day(20), null, "303"),
      ],
      before,
      { people },
    );
    assert.notEqual(receipt(moved).backingGrants.managedEnds.sha256, block.sha256);
    assert.equal(JSON.stringify(built).includes("@example.test"), false);
  });
});
