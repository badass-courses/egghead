// People `pnpm old-team:member` put on an old team or took off one. Rails doesn't know of
// it, so its export says the opposite: the import leaves them as they are, and nobody else.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { NOBODY_BLOCKED } from "../apps/web/src/access/blocked-people";
import {
  OLD_TEAM_MARK,
  OLD_TEAM_MEMBER_SOURCE,
  type OldTeamMark,
} from "../apps/web/src/access/old-team-mark";
import {
  changedByHandPeople,
  heldPeople,
  opPerson,
  type CbMembership,
  type CbSnapshot,
  type DeltaOp,
} from "../apps/web/src/access/rails-access-delta";
import {
  at,
  DAY,
  EMPTY,
  hasPro,
  NOW,
  PERSON,
  railsExport,
  receipt,
  run,
  type Line,
} from "./access-delta-scenario.fixtures";
import { analysisForUsers, railsIdListSha256 } from "./access-delta-run";
import { ids, member, subscription } from "./access-delta.fixtures";

const OTHER = "302";
const people = [PERSON, OTHER];
/** Rails' team: `OTHER` runs it. */
const team = (ends: string, on: readonly string[] = people): Line =>
  subscription(
    "9501",
    "7501",
    "active",
    3,
    ends,
    on.map((person) => member(`85${person}`, person, { member: true, owner: person === OTHER })),
  );
const mark = (state: OldTeamMark["state"]): OldTeamMark => ({
  state,
  at: at(0),
  planSha256: "a".repeat(64),
  supportReference: "case-1",
});
const own = (person = PERSON) => ids.user(person);
/** What the command does to their row, and to their own grants of the team. */
const taken = (snapshot: CbSnapshot, by: unknown = mark("removed")): CbSnapshot => ({
  ...snapshot,
  memberships: snapshot.memberships.map((row) =>
    row.userId === own()
      ? Object.assign({}, row, {
          fields: Object.assign({}, row.fields, {
            hasAccountMemberRole: false,
            [OLD_TEAM_MARK]: by,
          }),
        })
      : row,
  ),
  entitlements: snapshot.entitlements.map((row) =>
    row.userId === own() ? Object.assign({}, row, { deletedAt: at(0) }) : row,
  ),
});
const added = (
  options: { userId?: string; railsUserId?: string; by?: OldTeamMark | null } = {},
): CbMembership => ({
  id: "old-team-member:made-up",
  organizationId: ids.org("7501"),
  userId: options.userId ?? own(),
  role: "member",
  fields: {
    source: OLD_TEAM_MEMBER_SOURCE,
    legacyRailsAccountId: "7501",
    ...(options.railsUserId === undefined ? {} : { legacyRailsUserId: options.railsUserId }),
    hasAccountMemberRole: true,
    hasAccountOwnerRole: false,
    ...(options.by === null ? {} : { [OLD_TEAM_MARK]: options.by ?? mark("added") }),
  },
});
const rowsOf = (snapshot: CbSnapshot, userId = own()) => ({
  accounts: snapshot.users.filter((user) => user.id === userId),
  seats: snapshot.memberships.filter((row) => row.userId === userId),
  grants: snapshot.entitlements.filter((row) => row.userId === userId),
});
const about = (ops: readonly DeltaOp[], person = PERSON) =>
  ops.filter((op) => {
    const { userId, railsUserId } = opPerson(op);
    return railsUserId === person || userId === own(person);
  });
const imported = () => run([team(at(30))], EMPTY, { people, pro: [] }).after;
const next = (snapshot: CbSnapshot, lines = [team(at(60))]) =>
  run(lines, snapshot, { people, pro: [] });

void describe("somebody taken off an old team", () => {
  void test("stays off it when the team renews, and their colleague goes on", () => {
    const before = taken(imported());
    const without = next(taken(imported(), null));
    assert.equal(hasPro(without.after, NOW + 45 * DAY), true, "without the mark they'd be back");
    const result = next(before);
    assert.deepEqual(rowsOf(result.after), rowsOf(before));
    assert.equal(hasPro(result.after, NOW), false);
    assert.equal(hasPro(result.after, NOW + 45 * DAY, OTHER), true);
    assert.deepEqual(about(result.plan.ops, OTHER), about(without.plan.ops, OTHER));
  });

  void test("the receipt names them, on no other list, and no yes is needed", () => {
    const result = next(taken(imported()));
    const { gate, proCrossCheck } = receipt(result);
    assert.deepEqual(gate.failures, []);
    assert.deepEqual(proCrossCheck.changedByHand, { count: 1, railsUserIds: [PERSON] });
    assert.equal(proCrossCheck.blocked.count, 0);
    assert.equal(proCrossCheck.blocked.sha256, railsIdListSha256([]));
    assert.equal(proCrossCheck.activeWithoutAccess.count, 0);
    assert.equal(proCrossCheck.partlyServed.count, 0);
    assert.equal(result.analysis.after.summary.underGrantUsers, 0);
    assert.equal(result.analysis.after.summary.overGrantUsers, 0);
    // A run for a colleague alone doesn't name them.
    const one = { ...result, analysis: { ...result.analysis, changedByHand: [PERSON, OTHER] } };
    assert.deepEqual(analysisForUsers(one.analysis, people).changedByHand, people);
    assert.deepEqual(receipt(run([], EMPTY)).proCrossCheck.changedByHand, {
      count: 0,
      railsUserIds: [],
    });
  });

  void test("nobody is asked about them when Rails still calls them pro", () => {
    const pro = (snapshot: CbSnapshot) => run([team(at(60))], snapshot, { people, pro: [PERSON] });
    const result = pro(taken(imported()));
    assert.equal(hasPro(result.after, NOW), false);
    assert.equal(result.analysis.activeWithoutAccess.length, 0);
    assert.deepEqual(receipt(result).gate.failures, []);
  });

  void test("a mark nobody can read holds them too", () => {
    const before = taken(imported(), "odd");
    assert.deepEqual(rowsOf(next(before).after), rowsOf(before));
  });

  void test("an undo gives them back to the import", () => {
    const undone = taken(imported(), null);
    assert.deepEqual([...changedByHandPeople(railsExport([]), undone)], []);
    assert.equal(hasPro(next(undone).after, NOW), true);
  });
});

void describe("somebody put on an old team", () => {
  const without = (snapshot: CbSnapshot) => ({
    ...snapshot,
    memberships: snapshot.memberships.filter((row) => row.userId !== own()),
    entitlements: snapshot.entitlements.filter((row) => row.userId !== own()),
  });

  void test("keeps the seat, and the team's renewal reaches them", () => {
    const before = without(imported());
    const seated = {
      ...before,
      memberships: [...before.memberships, added({ railsUserId: PERSON })],
    };
    const result = next(seated, [team(at(60), [OTHER])]);
    assert.deepEqual(rowsOf(result.after), rowsOf(seated));
    assert.equal(hasPro(result.after, NOW + 45 * DAY), true);
    assert.deepEqual(receipt(result).gate.failures, []);
    assert.deepEqual(result.analysis.changedByHand, [PERSON]);
  });

  void test("on a row the import made, which it would close again without the mark", () => {
    const before = imported();
    const lines = [team(at(60), [OTHER])];
    const flagged = (by: OldTeamMark | null): CbSnapshot => ({
      ...taken(before),
      memberships: taken(before, by).memberships.map((row) =>
        row.userId === own()
          ? Object.assign({}, row, {
              fields: Object.assign({}, row.fields, { hasAccountMemberRole: true }),
            })
          : row,
      ),
    });
    assert.equal(hasPro(next(flagged(null), lines).after, NOW), false);
    const result = next(flagged(mark("added")), lines);
    assert.equal(hasPro(result.after, NOW + 45 * DAY), true);
    assert.deepEqual(rowsOf(result.after), rowsOf(flagged(mark("added"))));
  });

  void test("somebody the old site never had is nobody's business here", () => {
    const before = imported();
    const seated = { ...before, memberships: [...before.memberships, added({ userId: "new" })] };
    const result = next(seated);
    assert.deepEqual(rowsOf(result.after, "new"), rowsOf(seated, "new"));
    assert.deepEqual(result.analysis.changedByHand, []);
    assert.deepEqual(result.plan.ops, next(before).plan.ops);
    assert.deepEqual(receipt(result).gate.failures, []);
    // Only by our mark: another row that reaches the team's grant still stops the run.
    const unmarked = {
      ...before,
      memberships: [...before.memberships, added({ userId: "new", by: null })],
    };
    assert.deepEqual(receipt(next(unmarked)).gate.failures, [
      "1 users would still be over-granted after apply",
    ]);
  });

  void test("the team ends for them too", () => {
    const before = without(imported());
    const seated = {
      ...before,
      memberships: [...before.memberships, added({ railsUserId: PERSON })],
    };
    assert.equal(hasPro(next(seated, []).after, NOW), false);
  });
});

const account = (id: string, email: string, legacyRailsUserId: string | null) => ({
  id,
  email,
  legacyRailsUserId,
  matchedExportEmails: [],
});
const everybody = railsExport([], NOW, people);
const held = (snapshot: Partial<CbSnapshot>, source = everybody) => [
  ...changedByHandPeople(source, { ...EMPTY, ...snapshot }),
];
void describe("who is held", () => {
  const source = everybody;
  const emailOf = (person: string) => {
    const found = source.users.find((user) => user.railsUserId === person)?.email;
    assert.ok(found);
    return found;
  };

  void test("by the row's Rails id, by their account's, or by its address", () => {
    const users = [account("theirs", emailOf(PERSON), null)];
    const memberships = [added({ userId: "theirs" })];
    assert.deepEqual(held({ memberships: [added({ userId: "gone", railsUserId: PERSON })] }), [
      PERSON,
    ]);
    assert.deepEqual(held({ users: [account("theirs", "x@example.test", PERSON)], memberships }), [
      PERSON,
    ]);
    assert.deepEqual(held({ users, memberships }), [PERSON]);
  });

  void test("not somebody whose account only has the same address", () => {
    const users = [account("theirs", emailOf(PERSON), OTHER)];
    assert.deepEqual(held({ users, memberships: [added({ userId: "theirs" })] }), [OTHER]);
  });

  void test("nobody without a mark, and nobody the old site deleted", () => {
    const row = added({ railsUserId: PERSON, by: null });
    assert.deepEqual(held({ memberships: [row] }), []);
    const deleted = { ...source, orphanRailsUserIds: [PERSON] };
    assert.deepEqual(held({ memberships: [added({ railsUserId: PERSON })] }, deleted), []);
  });

  void test("the block list still counts", () => {
    const snapshot = {
      ...EMPTY,
      blocked: { ...NOBODY_BLOCKED, railsUserIds: [OTHER] },
      memberships: [added({ railsUserId: PERSON })],
    };
    assert.deepEqual([...heldPeople(source, snapshot)].toSorted(), people);
  });
});
