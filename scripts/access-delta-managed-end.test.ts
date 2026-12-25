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
  simulateApply,
  type CbSnapshot,
} from "../apps/web/src/access/rails-access-delta";
import {
  gateInputsDiff,
  parsePlan,
  serializePlan,
} from "../apps/web/src/access/rails-access-delta-plan";
import {
  defaultGateInputs,
  managedOtherRemovals,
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
const team = (paidTo: string | null, heldReason: Held = null, person = PERSON): Line => ({
  ...backingGrant(
    "managed_subscription",
    TEAM,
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
  result.plan.endedManagedGrants.map((entry) => [entry.railsSourceId, entry.expiresAt]);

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
    assert.deepEqual(ended(result), [], "a paid team is not on the list");
    assert.equal(hasPro(result.after, Date.parse(graceEnd(20)) - 1), true);
    assert.equal(hasPro(result.after, Date.parse(graceEnd(20))), false);
    const built = receipt(result);
    assert.equal(built.changes.byClass[MANAGED_TEAM_NOT_PAID], 0);
    assert.equal(built.changes.byClass["entitlement_update"], 1);
    assert.doesNotMatch(built.gate.failures.join(), /accept-ended-managed/);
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
      assert.equal(hasPro(result.after, NOW), true);
      assert.equal(hasPro(result.after, Date.parse(midnight(13)) - 1), true);
      assert.equal(hasPro(result.after, Date.parse(midnight(13))), false);
      const built = receipt(result, {
        acceptEndedManaged: receipt(result).backingGrants.endedManagedGrants.sha256,
      });
      assert.doesNotMatch(built.gate.failures.join(), /over-granted|--accept-ended/);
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
    const others = built.backingGrants.endedManagedGrants.otherRemovals;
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
    // The approval covers the managed rows; the rest still counts toward the alarm.
    assert.equal(built.backingGrants.endedManagedGrants.count, 1);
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
      const asks = receipt(result).gate.failures.join();
      assert.match(asks, /--accept-stale-managed/);
      assert.doesNotMatch(asks, /--accept-ended-managed/);
    }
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
    const gateInputs = defaultGateInputs({ acceptEndedManaged: "a" });
    const text = serializePlan({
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
    assert.deepEqual(gateInputsDiff(read.gateInputs, defaultGateInputs()), ["acceptEndedManaged"]);
    const older = text.replace('"acceptEndedManaged":"a",', "");
    assert.notEqual(older, text);
    assert.equal(parsePlan(older).gateInputs.acceptEndedManaged, null);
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
    const approved = receipt(whole).backingGrants.endedManagedGrants;
    assert.equal(approved.count, 2);
    const appliedOps = whole.plan.ops.slice(0, 1);
    const rest = run(lines, simulateApply(before, appliedOps, at(0)), { people });
    assert.equal(rest.plan.ops.length, 1);
    const resumed = receipt(rest, {}, appliedOps).backingGrants.endedManagedGrants;
    assert.deepEqual([resumed.count, resumed.sha256], [2, approved.sha256]);
    assert.equal(resumed.grants.length, 2);
    // A new run has only the other one to approve.
    const anew = receipt(rest).backingGrants.endedManagedGrants;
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
    const block = built.backingGrants.endedManagedGrants;
    assert.equal(block.count, 2);
    assert.equal(built.changes.byClass[MANAGED_TEAM_NOT_PAID], 2);
    assert.equal(built.changes.byClass["entitlement_update"], 1, "the paid team's row");
    assert.equal(
      Object.values(built.changes.byClass).reduce((sum, count) => sum + count, 0),
      built.changes.total,
    );
    const asks = (inputs: object) => receipt(result, inputs).gate.failures.join("\n");
    for (const inputs of [
      {},
      { allowLargeRevoke: true },
      { acceptStaleManaged: block.sha256 },
      { acceptCoveredByAccountGrant: block.sha256 },
      { acceptEndedManaged: "0".repeat(64) },
    ]) {
      assert.match(asks(inputs), /2 managed grants would end .*--accept-ended-managed/);
    }
    assert.doesNotMatch(asks({ acceptEndedManaged: block.sha256 }), /managed grants would end/);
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
    assert.notEqual(receipt(moved).backingGrants.endedManagedGrants.sha256, block.sha256);
    assert.equal(JSON.stringify(built).includes("@example.test"), false);
  });
});
