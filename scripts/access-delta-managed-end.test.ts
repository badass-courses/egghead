// Managed team grants end with the last day the team paid for, in UTC. Rails can
// leave a team switched on after it stops paying, so an existing row takes that
// date too. Pure tests; the MySQL suite in access-delta.test.ts applies and rolls back.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  managedAccessEnd,
  MANAGED_TEAM_NOT_PAID,
  type CbSnapshot,
} from "../apps/web/src/access/rails-access-delta";
import { revokesOnHeldUsers } from "./access-delta-run";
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

void describe("managed team grants end with the paid-to day", () => {
  void test("the whole paid-to day counts, in UTC, and no date gives no end", () => {
    assert.equal(managedAccessEnd("2026-12-01"), "2026-12-02T00:00:00.000Z");
    assert.equal(managedAccessEnd("2026-12-31"), "2027-01-01T00:00:00.000Z");
    assert.equal(managedAccessEnd("2028-02-28 23:30:00"), "2028-02-29T00:00:00.000Z");
    assert.equal(managedAccessEnd(null), null);
    assert.equal(managedAccessEnd("not a date"), null);
  });

  void test("a paid team's row gets its end date, and nobody loses access that day", () => {
    const before = openRow();
    assert.equal(hasPro(before, NOW + 400 * DAY), true, "the open row never ends");
    const result = run([team(day(20))], before);
    assert.deepEqual(kinds(result), ["entitlement_update"]);
    assert.equal(endOf(result.after), midnight(21));
    assert.deepEqual(ended(result), [], "a paid team is not on the list");
    assert.equal(hasPro(result.after, Date.parse(midnight(21)) - 1), true);
    assert.equal(hasPro(result.after, Date.parse(midnight(21))), false);
    const built = receipt(result);
    assert.equal(built.changes.byClass[MANAGED_TEAM_NOT_PAID], 0);
    assert.equal(built.changes.byClass["entitlement_update"], 1);
    assert.doesNotMatch(built.gate.failures.join(), /accept-ended-managed/);
  });

  void test("the import on the paid-to day itself changes nothing, and a payment moves the end forward", () => {
    const dated = run([team(day(20))], openRow()).after;
    const lastDay = run([team(day(20))], dated, { atMs: NOW + 20 * DAY });
    assert.deepEqual(lastDay.plan.ops, []);
    assert.equal(hasPro(lastDay.after, NOW + 20 * DAY), true);
    const paid = run([team(day(50))], dated, { atMs: NOW + 20 * DAY });
    assert.deepEqual(kinds(paid), ["entitlement_extend"]);
    assert.equal(endOf(paid.after), midnight(51));
  });

  void test("a team that stopped paying ends with its last paid-to day", () => {
    for (const reason of ["cancelled", "period_end_stale", null] as const) {
      const result = run([team(day(-10), reason)], openRow());
      assert.deepEqual(kinds(result), ["entitlement_update"]);
      assert.deepEqual(ended(result), [[TEAM, midnight(-9)]]);
      assert.equal(endOf(result.after), midnight(-9));
      assert.equal(hasPro(result.after, NOW), false);
      assert.ok(isLive(result.after, managedRow()), "dated, not closed");
      // Rails still says pro and they signed in yesterday: no open bare-pro grant instead.
      assert.deepEqual(result.plan.barePro.active, []);
      assert.deepEqual(result.plan.barePro.held, []);
      assert.deepEqual(result.plan.heldManagedSubscriptions, []);
      assert.equal(result.analysis.after.summary.overGrantUsers, 0);
      // The next day's run has nothing to do and nothing to approve.
      const next = run([team(day(-10), reason)], result.after, { atMs: NOW + DAY });
      assert.deepEqual(next.plan.ops, []);
      assert.deepEqual(ended(next), []);
    }
  });

  void test("a cancelled team keeps the days it paid for", () => {
    const result = run([team(day(12), "cancelled")], openRow());
    assert.deepEqual(ended(result), [[TEAM, midnight(13)]]);
    assert.equal(hasPro(result.after, NOW), true);
    assert.equal(hasPro(result.after, Date.parse(midnight(13)) - 1), true);
    assert.equal(hasPro(result.after, Date.parse(midnight(13))), false);
    const built = receipt(result, {
      acceptEndedManaged: receipt(result).backingGrants.endedManagedGrants.sha256,
    });
    assert.doesNotMatch(built.gate.failures.join(), /over-granted|ended/);
  });

  void test("a held team that pays again: the member is back in, and the past date doesn't stick", () => {
    const out = run([team(day(-10), "cancelled")], openRow()).after;
    assert.equal(hasPro(out, NOW + DAY), false);
    const back = run([team(day(25))], out, { atMs: NOW + 2 * DAY });
    assert.deepEqual(kinds(back), ["entitlement_extend"]);
    assert.deepEqual(ended(back), []);
    assert.equal(endOf(back.after), midnight(26));
    assert.equal(hasPro(back.after, NOW + 2 * DAY), true);
    assert.equal(hasPro(back.after, Date.parse(midnight(26))), false);
  });

  void test("someone with a plan of their own keeps it: only the managed row ends", () => {
    const before = openRow([team(day(20)), ownPlan()]);
    const result = run([team(day(-10), "cancelled"), ownPlan()], before);
    assert.deepEqual(kinds(result), ["entitlement_update"]);
    assert.deepEqual(ended(result), [[TEAM, midnight(-9)]]);
    assert.equal(hasPro(result.after, NOW), true);
    assert.equal(hasPro(result.after, NOW + 60 * DAY), false, "then their own plan's end counts");
    assert.deepEqual(result.plan.heldManagedSubscriptions, []);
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
        team(day(-3), "period_end_stale", "302"),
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
        team(day(-2), "period_end_stale", "302"),
        team(day(20), null, "303"),
      ],
      before,
      { people },
    );
    assert.notEqual(receipt(moved).backingGrants.endedManagedGrants.sha256, block.sha256);
    assert.equal(JSON.stringify(built).includes("@example.test"), false);
  });
});
