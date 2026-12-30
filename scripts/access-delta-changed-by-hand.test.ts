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
  DELTA_OP_KINDS,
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
  opsOfEveryKind,
  PERSON,
  railsExport,
  receipt,
  run,
  WHO_AN_OP_IS_ABOUT,
  type Line,
} from "./access-delta-scenario.fixtures";
import {
  analysisForUsers,
  analyze,
  defaultGateInputs,
  railsIdListSha256,
  type DeltaAnalysis,
} from "./access-delta-run";
import { blockedOps } from "./access-delta-blocked";
import {
  gateInputsDiff,
  parsePlan,
  serializePlan,
} from "../apps/web/src/access/rails-access-delta-plan";
import { backingGrant, ids, member, subscription } from "./access-delta.fixtures";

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
/** A plan of their own. */
const ownPlan = (ends: number) =>
  subscription("9701", "7701", "active", 1, at(ends), [
    member("97", PERSON, { member: true, owner: true }),
  ]);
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
/** What the receipt says when Rails has nothing else for them. */
const nothingMissed = (railsUserIds: readonly string[]) => ({
  count: railsUserIds.length,
  railsUserIds,
  missed: [],
  sha256: railsIdListSha256([]),
  acceptedSha256: null,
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
    assert.deepEqual(proCrossCheck.changedByHand, nothingMissed([PERSON]));
    assert.equal(proCrossCheck.blocked.count, 0);
    assert.equal(proCrossCheck.blocked.sha256, railsIdListSha256([]));
    assert.equal(proCrossCheck.activeWithoutAccess.count, 0);
    assert.equal(proCrossCheck.partlyServed.count, 0);
    assert.equal(result.analysis.after.summary.underGrantUsers, 0);
    assert.equal(result.analysis.after.summary.overGrantUsers, 0);
    // A run for a colleague alone doesn't name them.
    const one = { ...result, analysis: { ...result.analysis, changedByHand: [PERSON, OTHER] } };
    assert.deepEqual(analysisForUsers(one.analysis, people).changedByHand, people);
    assert.deepEqual(receipt(run([], EMPTY)).proCrossCheck.changedByHand, nothingMissed([]));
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

  void test("their own plan has ended at Rails, so the export has no line for them", () => {
    const first = run([team(at(30)), ownPlan(5)], EMPTY, { people, pro: [] }).after;
    const before: CbSnapshot = {
      ...first,
      memberships: taken(first).memberships.map((row) =>
        row.organizationId === ids.org("7501")
          ? row
          : Object.assign({}, row, {
              fields: first.memberships.find(({ id }) => id === row.id)?.fields,
            }),
      ),
    };
    const result = run([team(at(60), [OTHER])], before, { people: [OTHER], pro: [] });
    assert.deepEqual(result.analysis.changedByHand, [PERSON]);
    assert.deepEqual(rowsOf(result.after), rowsOf(before));
    // What ended is named, and a person decides.
    assert.ok(result.analysis.missedChanges.length > 0);
    assert.ok(result.analysis.missedChanges.every(({ railsUserId }) => railsUserId === PERSON));
    const { proCrossCheck, gate } = receipt(result);
    assert.equal(gate.failures.length, 1);
    const yes = { acceptChangedByHand: proCrossCheck.changedByHand.sha256 };
    assert.deepEqual(receipt(result, yes).gate.failures, []);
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

  void test("back on the team they were taken off, with nothing else at Rails: no line in the export", () => {
    const left = run([team(at(30), [OTHER])], imported(), { people: [OTHER], pro: [] }).after;
    assert.equal(hasPro(left, NOW), false);
    const seated = (by: OldTeamMark | null): CbSnapshot => ({
      ...left,
      memberships: left.memberships.map((row) =>
        row.userId === own()
          ? Object.assign({}, row, {
              fields: Object.assign({}, row.fields, {
                hasAccountMemberRole: true,
                ...(by === null ? {} : { [OLD_TEAM_MARK]: by }),
              }),
            })
          : row,
      ),
    });
    const lines = [team(at(60), [OTHER])];
    const renewed = (snapshot: CbSnapshot) => run(lines, snapshot, { people: [OTHER], pro: [] });
    assert.equal(hasPro(renewed(seated(null)).after, NOW), false, "without the mark it's gone");
    const result = renewed(seated(mark("added")));
    assert.deepEqual(result.analysis.changedByHand, [PERSON]);
    assert.deepEqual(rowsOf(result.after), rowsOf(seated(mark("added"))));
    assert.equal(hasPro(result.after, NOW + 45 * DAY), true);
    assert.deepEqual(receipt(result).gate.failures, []);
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

  void test("not once Rails has deleted them: the run stops, as without a mark", () => {
    const before = without(imported());
    const lines = [team(at(60), [OTHER]), ownPlan(60)];
    const deleted = railsExport(lines, NOW, [OTHER], []);
    assert.deepEqual(deleted.orphanRailsUserIds, [PERSON]);
    // By the Rails id on the seat, or by the one on their account.
    // Or the seat alone says it, and nothing else ties them to who Rails deleted.
    const onlyTheSeat = added({ userId: "new", railsUserId: PERSON });
    for (const row of [added({ railsUserId: PERSON }), added(), onlyTheSeat]) {
      const analysis = analyze(
        deleted,
        { ...before, memberships: [...before.memberships, row] },
        NOW,
      );
      const { orphanGrants } = receipt({ source: deleted, analysis });
      const yes = { acceptOrphanGrants: orphanGrants.sha256 };
      assert.deepEqual(receipt({ source: deleted, analysis }, yes).gate.failures, [
        "1 users would still be over-granted after apply",
      ]);
    }
  });

  void test("of two Rails ids one is deleted: the seat stays, whichever of them it names", () => {
    const living = "303";
    const lines = [team(at(60), [OTHER]), ownPlan(60)];
    const before = imported();
    const flagged = (seatId: string, accountId: string, by: OldTeamMark | null): CbSnapshot => ({
      ...taken(before),
      users: before.users.map((user) =>
        user.id === own() ? Object.assign({}, user, { legacyRailsUserId: accountId }) : user,
      ),
      memberships: taken(before, by).memberships.map((row) =>
        row.userId === own()
          ? Object.assign({}, row, {
              fields: Object.assign({}, row.fields, {
                legacyRailsUserId: seatId,
                hasAccountMemberRole: true,
              }),
            })
          : row,
      ),
    });
    const seatsAfter = (from: CbSnapshot) => {
      const { source, analysis, after } = run(lines, from, { people: [OTHER, living], pro: [] });
      assert.deepEqual(source.orphanRailsUserIds, [PERSON]);
      return { analysis, seats: rowsOf(after).seats };
    };
    for (const [seatId, accountId] of [
      [PERSON, living],
      [living, PERSON],
    ] as const) {
      const marked = flagged(seatId, accountId, mark("added"));
      const { analysis, seats } = seatsAfter(marked);
      assert.deepEqual(analysis.changedByHand, [living]);
      assert.deepEqual(seats, rowsOf(marked).seats, seatId);
      assert.notDeepEqual(
        seatsAfter(flagged(seatId, accountId, null)).seats,
        rowsOf(marked).seats,
        "without the mark it goes",
      );
    }
  });

  void test("a team that is billed here now is out of it", () => {
    const before = imported();
    const seated = {
      ...before,
      memberships: [...before.memberships, added({ userId: "new" })],
    };
    assert.equal(next(seated).plan.heldMembershipIds.has(added().id), true);
    const handedOver = [{ sourceId: "9501", organizationId: ids.org("7501") }];
    const adopted = next({ ...seated, handedOver });
    assert.equal(adopted.plan.heldMembershipIds.has(added().id), false);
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

const found = (snapshot: CbSnapshot, list: readonly DeltaOp[], orphans: readonly string[] = []) =>
  blockedOps({ users: [], orphanRailsUserIds: [...orphans] }, list, snapshot).onChangedByHand;
const managed = (ends: number) =>
  backingGrant("managed_subscription", "88", PERSON, { currentPeriodEnd: at(ends) });
const failures = (result: ReturnType<typeof run>, acceptChangedByHand: string | null = null) =>
  receipt(result, { acceptChangedByHand }).gate.failures;

/** A run for some people alone, when the plan has nothing for their team. */
const only = (analysis: DeltaAnalysis, chosen: readonly string[]) =>
  analysisForUsers({ ...analysis, plan: { ...analysis.plan, ops: [] } }, chosen);

void describe("the second look", () => {
  const grantId = "their-grant";
  const seated = (options: Parameters<typeof added>[0] = {}): CbSnapshot => ({
    ...EMPTY,
    users: [account(own(), "somebody@example.test", null)],
    memberships: [added(options)],
    entitlements: [
      {
        id: grantId,
        entitlementType: "egghead_all_access_subscription",
        userId: own(),
        organizationId: null,
        organizationMembershipId: null,
        sourceType: "rails_gift",
        sourceId: "12",
        metadata: {},
        expiresAt: null,
        deletedAt: null,
      },
    ],
  });
  const ops = opsOfEveryKind({
    userId: own(),
    railsUserId: PERSON,
    email: "somebody@example.test",
    grantId,
    seatId: added().id,
    organizationId: ids.org("7501"),
    madeEmail: "else@example.test",
  });

  void test("sees every kind of op that would touch them, by the mark alone", () => {
    for (const kind of DELTA_OP_KINDS) {
      const isTheirs = kind !== "user_create" && WHO_AN_OP_IS_ABOUT[kind] !== "nobody";
      const expected = isTheirs ? [ops[kind].key] : [];
      assert.deepEqual(found(seated(), [ops[kind]]), expected, kind);
      assert.deepEqual(found(seated({ railsUserId: PERSON }), [ops[kind]]), expected, kind);
      assert.deepEqual(found(seated({ by: null }), [ops[kind]]), [], kind);
    }
    // An account that would be made for them, by the Rails id on the seat.
    const made = { ...ops.user_create, railsUserId: PERSON };
    assert.deepEqual(found(seated({ railsUserId: PERSON }), [made]), [made.key]);
    // Somebody Rails deleted is planned like anybody else.
    assert.deepEqual(found(seated({ railsUserId: PERSON }), Object.values(ops), [PERSON]), []);
  });

  void test("of two Rails ids, only the deleted one is left out", () => {
    // The seat names one, their account the other.
    const two: CbSnapshot = {
      ...seated({ railsUserId: PERSON }),
      users: [account(own(), "somebody@example.test", OTHER)],
    };
    const ofLiving = opsOfEveryKind({
      userId: own(),
      railsUserId: OTHER,
      email: "somebody@example.test",
      grantId,
      seatId: "another-seat",
      organizationId: ids.org("7601"),
      madeEmail: "else@example.test",
    });
    const theirs = DELTA_OP_KINDS.filter(
      (kind) => kind !== "user_create" && WHO_AN_OP_IS_ABOUT[kind] !== "nobody",
    );
    for (const kind of theirs) {
      const op = ofLiving[kind];
      // Ops for a seat find its owner by the row, and this one isn't in the snapshot.
      const byRow = "membershipId" in op;
      assert.deepEqual(found(two, [op], [PERSON]), byRow ? [] : [op.key], kind);
      assert.deepEqual(found(two, [op], [PERSON, OTHER]), [], kind);
    }
    // What belongs to the deleted id may still be planned: their old seat, and what names them.
    const made = { ...ofLiving.user_create, railsUserId: PERSON };
    assert.deepEqual(found(two, [made]), [made.key]);
    assert.deepEqual(found(two, [made], [PERSON]), []);
    const ofSeat = Object.values(ops).filter((op) => "membershipId" in op);
    assert.ok(ofSeat.length > 0);
    assert.deepEqual(
      found(two, ofSeat),
      ofSeat.map((op) => op.key),
    );
    assert.deepEqual(found(two, ofSeat, [PERSON]), []);
  });

  void test("and any of them stops the run", () => {
    const result = next(taken(imported()));
    const onChangedByHand = [ops.entitlement_grant.key];
    const analysis = {
      ...result.analysis,
      blockedOps: { ...result.analysis.blockedOps, onChangedByHand },
    };
    const [failure, ...others] = receipt({ source: result.source, analysis }).gate.failures;
    assert.match(failure ?? "", /^1 ops touch people an operator changed .* do not apply/);
    assert.deepEqual(others, []);
    assert.deepEqual(only(analysis, [OTHER]).blockedOps.onChangedByHand, []);
  });
});

const owners = (snapshot: CbSnapshot) =>
  snapshot.memberships
    .filter((row) => row.fields["hasAccountOwnerRole"] === true)
    .map((row) => row.userId);
/** A team they run, with whoever is on it. */
const theirTeam = (on: readonly string[]) =>
  subscription(
    "9601",
    "7601",
    "active",
    5,
    at(30),
    on.map((person) => member(`91${person}`, person, { member: true, owner: person === PERSON })),
  );
const giftUntil = (ends: number) => backingGrant("gift", "12", PERSON, { expiresAt: at(ends) });

void describe("what else Rails has for them", () => {
  /** Taken off the team after an import with these lines. */
  const after = (lines: readonly Line[], pro: readonly string[] = []) =>
    taken(run([team(at(30)), ...lines], EMPTY, { people, pro }).after);
  /** The one failure there is, and the yes that settles it. */
  const askedFor = (result: ReturnType<typeof run>) => {
    const { missed, sha256 } = receipt(result).proCrossCheck.changedByHand;
    const [failure, ...others] = failures(result);
    assert.match(
      failure ?? "",
      new RegExp(`^${missed.length} changes in Rails don't reach people .* users ${PERSON}\\. `),
    );
    assert.match(failure ?? "", /--accept-changed-by-hand/);
    assert.deepEqual(others, []);
    assert.deepEqual(failures(result, sha256), []);
    assert.equal(failures(result, railsIdListSha256([PERSON])).length, 1, "a yes to another list");
    return missed.map(({ railsUserId, kind, source, grant, until }) => ({
      railsUserId,
      kind,
      source,
      grant,
      until,
    }));
  };

  void test("a managed team that Rails has renewed is named, and needs a yes", () => {
    const pro = [PERSON];
    // Rails' row for the managed team, as their own grant.
    const first = run([team(at(30)), managed(5)], EMPTY, { people, pro }).after;
    const before: CbSnapshot = {
      ...taken(first),
      entitlements: taken(first).entitlements.map((row) =>
        row.sourceType === "rails_managed_subscription"
          ? Object.assign({}, row, { deletedAt: null })
          : row,
      ),
    };
    const result = run([team(at(60)), managed(50)], before, { people, pro });
    assert.deepEqual(rowsOf(result.after), rowsOf(before), "they are left alone all the same");
    assert.deepEqual(askedFor(result), [
      {
        railsUserId: PERSON,
        kind: "entitlement_extend",
        source: "rails_managed_subscription:88:301",
        grant: "changes",
        // Thirty days after the team's paid-to day.
        until: `${at(81).slice(0, 10)}T00:00:00.000Z`,
      },
    ]);
    // Another end needs another yes.
    const later = run([team(at(60)), managed(51)], before, { people, pro });
    const { sha256 } = receipt(result).proCrossCheck.changedByHand;
    assert.equal(failures(later, sha256).length, 1);
    // A run for a colleague alone has nothing to do with it.
    assert.deepEqual(only(result.analysis, [OTHER]).missedChanges, []);
    assert.equal(only(result.analysis, [PERSON]).missedChanges.length, 1);
  });

  void test("so is a gift that is new in Rails", () => {
    const gift = backingGrant("gift", "12", PERSON, { expiresAt: at(90) });
    const result = run([team(at(60)), gift], after([]), { people, pro: [PERSON] });
    assert.deepEqual(askedFor(result), [
      {
        railsUserId: PERSON,
        kind: "entitlement_grant",
        source: "rails_gift:12:301",
        grant: "opens",
        until: at(90),
      },
    ]);
  });

  void test("and another team that Rails has ended: colleagues there stay as long as they do", () => {
    const second = (status: string) =>
      subscription("9601", "7601", status, 5, at(20), [
        member("91", PERSON, { member: true, owner: false }),
        member("92", OTHER, { member: true, owner: true }),
      ]);
    const first = run([team(at(30)), second("active")], EMPTY, { people, pro: [] }).after;
    const before: CbSnapshot = {
      ...first,
      memberships: first.memberships.map(
        (row) =>
          (row.organizationId === ids.org("7501")
            ? taken(first).memberships.find(({ id }) => id === row.id)
            : row) ?? row,
      ),
      entitlements: first.entitlements.map((row) =>
        row.userId === own() && row.sourceId === "9501"
          ? Object.assign({}, row, { deletedAt: at(0) })
          : row,
      ),
    };
    const missed = askedFor(run([team(at(60)), second("canceled")], before, { people, pro: [] }));
    assert.deepEqual(
      missed.map(({ kind, source, grant }) => [kind, source, grant]),
      [["entitlement_revoke", "rails_account_subscription:9601", "closes"]],
    );
  });

  void test("who runs the team they were changed on, both ways", () => {
    const by = (owner: string): Line =>
      subscription(
        "9501",
        "7501",
        "active",
        3,
        at(60),
        people.map((person) =>
          member(`85${person}`, person, { member: true, owner: person === owner }),
        ),
      );
    const asked = (before: CbSnapshot, owner: string) => {
      const result = run([by(owner)], before, { people, pro: [] });
      const { missed } = receipt(result).proCrossCheck.changedByHand;
      assert.equal(failures(result).length, 1);
      // Only that, and nothing about their seat or their own access.
      assert.deepEqual(
        missed.map(({ railsUserId, kind, grant }) => [railsUserId, kind, grant]),
        [[PERSON, "membership_update", null]],
      );
      return { owner: missed[0]?.owner, after: owners(result.after) };
    };
    // Rails gives them the team. This import takes it from the owner before.
    assert.deepEqual(asked(after([]), PERSON), { owner: "starts", after: [] });
    // They ran it, and Rails gives it to somebody else: then there are two.
    const ran = run([by(PERSON)], EMPTY, { people, pro: [] }).after;
    assert.deepEqual(asked(taken(ran), OTHER), { owner: "stops", after: [own(OTHER), own()] });
  });

  void test("the team's own renewal goes through, also when somebody with a mark runs it", () => {
    const by = (ends: number) =>
      subscription(
        "9501",
        "7501",
        "active",
        3,
        at(ends),
        people.map((person) =>
          member(`85${person}`, person, { member: true, owner: person === PERSON }),
        ),
      );
    const before = taken(run([by(30)], EMPTY, { people, pro: [] }).after);
    const result = run([by(60)], before, { people, pro: [] });
    const teamGrant = result.after.entitlements.find((row) => row.userId === null);
    assert.equal(teamGrant?.expiresAt, at(60));
    assert.equal(hasPro(result.after, NOW + 45 * DAY, OTHER), true);
    assert.deepEqual(result.analysis.missedChanges, []);
    assert.deepEqual(failures(result), []);
  });

  void test("a colleague whom Rails puts on another team of theirs gets the seat", () => {
    const third = "303";
    const everybody = [...people, third];
    const imports = (lines: readonly Line[], from: CbSnapshot) =>
      run(lines, from, { people: everybody, pro: [] });
    const first = imports([team(at(30)), theirTeam([PERSON])], EMPTY).after;
    const before: CbSnapshot = {
      ...first,
      memberships: first.memberships.map(
        (row) =>
          (row.organizationId === ids.org("7501")
            ? taken(first).memberships.find(({ id }) => id === row.id)
            : row) ?? row,
      ),
    };
    const result = imports([team(at(30)), theirTeam([PERSON, third])], before);
    assert.equal(hasPro(result.after, NOW, third), true);
    // Nothing that is only missing because of the mark goes unnamed.
    const unmarked: CbSnapshot = {
      ...before,
      memberships: before.memberships.map((row) =>
        Object.assign({}, row, {
          fields: Object.fromEntries(
            Object.entries(row.fields).filter(([name]) => name !== OLD_TEAM_MARK),
          ),
        }),
      ),
    };
    const others = (from: CbSnapshot) => {
      const { ops } = imports([team(at(30)), theirTeam([PERSON, third])], from).plan;
      const theirs = new Set(about(ops));
      return ops.filter((op) => !theirs.has(op));
    };
    assert.ok(others(before).length > 0);
    assert.deepEqual(others(before), others(unmarked));
  });

  void test("a yes to one address isn't a yes to another, and a closed grant says so", () => {
    const before = after([]);
    const asOf = (email: string) => {
      const source = railsExport([team(at(60))], NOW, people, []);
      const users = source.users.map((user) =>
        user.railsUserId === PERSON ? Object.assign({}, user, { email }) : user,
      );
      const moved = { ...source, users };
      const base = run([team(at(60))], before, { people, pro: [] });
      return Object.assign({}, base, { source: moved, analysis: analyze(moved, before, NOW) });
    };
    const [one, two] = [asOf("one@example.test"), asOf("two@example.test")];
    const { missed, sha256 } = receipt(one).proCrossCheck.changedByHand;
    const [change] = missed;
    assert.equal(change?.kind, "user_email_update");
    assert.deepEqual([change?.grant, change?.owner, change?.until], [null, null, null]);
    assert.equal(two.analysis.missedChanges[0]?.key, change?.key);
    assert.deepEqual(failures(one, sha256), []);
    assert.equal(failures(two, sha256).length, 1);
    // The same list again has the same sha.
    assert.equal(receipt(asOf("one@example.test")).proCrossCheck.changedByHand.sha256, sha256);

    const pro = [PERSON];
    const has: CbSnapshot = {
      ...after([giftUntil(90)], pro),
      entitlements: after([giftUntil(90)], pro).entitlements.map((row) =>
        row.sourceType === "rails_gift" ? Object.assign({}, row, { deletedAt: null }) : row,
      ),
    };
    const grants = (lines: readonly Line[], rails: readonly string[]) =>
      run([team(at(60)), ...lines], has, { people, pro: rails }).analysis.missedChanges.map(
        ({ grant, until }) => [grant, until],
      );
    assert.deepEqual(grants([giftUntil(120)], pro), [["changes", at(120)]]);
    assert.deepEqual(grants([], []), [["closes", null]]);
  });

  void test("the yes covers all the list says, and doesn't depend on when it's asked", () => {
    const third = "303";
    const second = (on: readonly string[]) =>
      subscription(
        "9601",
        "7601",
        "active",
        5,
        at(30),
        on.map((person) =>
          member(`91${person}`, person, { member: true, owner: person === third }),
        ),
      );
    const everybody = [...people, third];
    const imports = (lines: readonly Line[], from: CbSnapshot) =>
      run(lines, from, { people: everybody, pro: [] });
    const first = imports([team(at(30)), second([PERSON, third])], EMPTY).after;
    const isSecond = (row: CbMembership) =>
      row.userId === own() && row.organizationId === ids.org("7601");
    const before = (runsIt: boolean): CbSnapshot => ({
      ...first,
      memberships: first.memberships.map((row) => {
        if (row.userId !== own()) return row;
        const marked = taken(first).memberships.find(({ id }) => id === row.id) ?? row;
        return isSecond(row)
          ? Object.assign({}, row, {
              fields: Object.assign({}, row.fields, { hasAccountOwnerRole: runsIt }),
            })
          : marked;
      }),
    });
    // Rails takes them off another team, and by the next run they run that team here.
    const lines = [team(at(60)), second([third])];
    const seatOf = (runsIt: boolean) => {
      const { analysis, source } = imports(lines, before(runsIt));
      const { missed, sha256 } = receipt({ analysis, source }).proCrossCheck.changedByHand;
      return { sha256, seat: missed.find(({ kind }) => kind === "membership_revoke") };
    };
    const [member1, owner1] = [seatOf(false), seatOf(true)];
    assert.equal(member1.seat?.opSha256, owner1.seat?.opSha256, "the op is the same");
    assert.deepEqual([member1.seat?.owner, owner1.seat?.owner], [null, "stops"]);
    assert.notEqual(member1.sha256, owner1.sha256);

    // The same export an hour later is the same list.
    const gift = backingGrant("gift", "12", PERSON, { expiresAt: at(90) });
    const source = railsExport([...lines, gift], NOW, everybody, [PERSON]);
    const shaAt = (nowMs: number) => {
      const analysis = analyze(source, before(false), nowMs);
      const { missed, sha256 } = receipt({ source, analysis }).proCrossCheck.changedByHand;
      assert.ok(missed.length > 1);
      return sha256;
    };
    assert.equal(shaAt(NOW), shaAt(NOW + 60 * 60 * 1000));
  });

  void test("an identity pass asks only about their address", () => {
    const before = after([]);
    const moved: CbSnapshot = {
      ...before,
      users: before.users.map((user) =>
        user.id === own() ? Object.assign({}, user, { email: "old@example.test" }) : user,
      ),
    };
    const gift = backingGrant("gift", "12", PERSON, { expiresAt: at(90) });
    const source = railsExport([team(at(60)), gift], NOW, people, [PERSON]);
    const kinds = (pass: "full" | "identity") =>
      analyze(source, moved, NOW, { pass }).missedChanges.map((change) => change.kind);
    assert.deepEqual(kinds("identity"), ["user_email_update"]);
    assert.deepEqual(kinds("full").toSorted(), ["entitlement_grant", "user_email_update"]);
  });

  void test("nothing about somebody who is on the block list too", () => {
    const gift = backingGrant("gift", "12", PERSON, { expiresAt: at(90) });
    const before = { ...after([]), blocked: { ...NOBODY_BLOCKED, railsUserIds: [PERSON] } };
    const result = run([team(at(60)), gift], before, { people, pro: [PERSON] });
    assert.deepEqual(result.analysis.missedChanges, []);
  });

  void test("the list of people who keep Pro says why they can't be on it", () => {
    const reasons = (before: CbSnapshot) =>
      run([team(at(60))], before, { people, pro: [PERSON], carry: [PERSON] })
        .analysis.carryProblems.filter((problem) => problem.railsUserId === PERSON)
        .map((problem) => problem.reason);
    assert.ok(reasons(after([])).includes("changed_by_hand"));
    const blocked = { ...after([]), blocked: { ...NOBODY_BLOCKED, railsUserIds: [PERSON] } };
    assert.ok(reasons(blocked).includes("erased_or_suppressed"), "the block list counts first");
    assert.ok(!reasons(blocked).includes("changed_by_hand"));
  });

  void test("a plan from before this yes existed can still be carried on", () => {
    const text = serializePlan({
      exportSha256: "",
      database: "fixture_test",
      hostSha256: "",
      databaseUserSha256: "",
      pass: "full",
      gateInputs: defaultGateInputs(),
      generatedAt: at(0),
      ops: [],
      blockedRailsUserIds: [],
      blockedLosses: [],
    });
    const file: { gateInputs: Record<string, unknown> } = JSON.parse(text);
    assert.equal(Reflect.deleteProperty(file.gateInputs, "acceptChangedByHand"), true);
    const older = parsePlan(JSON.stringify(file)).gateInputs;
    assert.deepEqual(gateInputsDiff(older, defaultGateInputs()), []);
    const yes = defaultGateInputs({ acceptChangedByHand: "a".repeat(64) });
    assert.deepEqual(gateInputsDiff(yes, defaultGateInputs()), ["acceptChangedByHand"]);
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
    const email = source.users.find((user) => user.railsUserId === person)?.email;
    assert.ok(email);
    return email;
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

  void test("also somebody the export has no line for, by the row's Rails id or the account's", () => {
    // As the real export is: a line only for people Rails still gives something.
    const without = railsExport([], NOW, [OTHER]);
    const users = [account("theirs", "x@example.test", PERSON)];
    const memberships = [added({ userId: "theirs" })];
    assert.deepEqual(held({ users, memberships }, without), [PERSON]);
    const byRow = [added({ userId: "gone", railsUserId: PERSON })];
    assert.deepEqual(held({ memberships: byRow }, without), [PERSON]);
    // Nobody can be named without either, or without a mark.
    assert.deepEqual(held({ memberships }, without), []);
    assert.deepEqual(held({ users, memberships: [added({ userId: "x", by: null })] }, without), []);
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
