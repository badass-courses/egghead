// People on the block list: the import leaves them exactly as they are, their team
// goes on without them, and nobody is left out unseen. Pure tests; the MySQL suite
// in access-delta.test.ts covers the reads and writes.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { storedLiftOpensFor } from "../apps/web/src/access/account-lift";
import {
  BLOCK_LIST_NOT_CHECKED,
  blockListLookup,
  findBlocked,
  NOBODY_BLOCKED,
  type BlockListRow,
} from "../apps/web/src/access/blocked-people";
import {
  computeDeltaPlan,
  opPerson,
  withoutPeople,
  type CbSnapshot,
  type DeltaOp,
} from "../apps/web/src/access/rails-access-delta";
import {
  gateInputsDiff,
  parsePlan,
  serializePlan,
} from "../apps/web/src/access/rails-access-delta-plan";
import { opsOnBlocked } from "./access-delta-blocked";
import {
  analysisForUsers,
  analyze,
  defaultGateInputs,
  railsIdListSha256,
} from "./access-delta-run";
import {
  at,
  EMPTY,
  hasPro,
  NOW,
  PERSON,
  railsExport,
  receipt,
  run,
  type Line,
  type Run,
} from "./access-delta-scenario.fixtures";
import { backingGrant, ids, member, subscription } from "./access-delta.fixtures";

const OTHER = "302";
const people = [PERSON, OTHER];
const team = (status: string, ends: string, on = people): Line =>
  subscription(
    "9501",
    "7501",
    status,
    on.length,
    ends,
    on.map((person) => member(`85${person}`, person, { member: true, owner: person === OTHER })),
  );
const hold = (snapshot: CbSnapshot, railsUserIds: readonly string[] = [PERSON]): CbSnapshot => ({
  ...snapshot,
  blocked: { ...NOBODY_BLOCKED, railsUserIds },
});
const accept = { acceptBlockedPeople: railsIdListSha256([PERSON]) };
const failures = (result: Run, inputs = {}) => receipt(result, inputs).gate.failures;
/** Everything CourseBuilder has for one person: account, seats and grants. */
function rowsOf(snapshot: CbSnapshot, person = PERSON) {
  const accounts = snapshot.users.filter((user) => user.legacyRailsUserId === person);
  const own = new Set(accounts.map((user) => user.id));
  return {
    accounts,
    seats: snapshot.memberships.filter((row) => own.has(row.userId)),
    grants: snapshot.entitlements.filter((row) => row.userId !== null && own.has(row.userId)),
  };
}
const own = (snapshot: CbSnapshot) =>
  snapshot.entitlements.filter((row) => row.userId === ids.user(PERSON));
const managed = (end: string, person = PERSON): Line => ({
  ...backingGrant("managed_subscription", "7702", person, { currentPeriodEnd: end }),
  heldReason: null,
});
const reach = (ops: readonly DeltaOp[], person = PERSON) =>
  ops.filter((op) => {
    const { userId, railsUserId } = opPerson(op);
    return railsUserId === person || userId === ids.user(person);
  });

void describe("somebody blocked stays exactly as they are", () => {
  void test("no account, seat or grant for them, and their team goes on", () => {
    const lines = [team("active", at(30))];
    const everybody = run(lines, EMPTY, { people });
    const result = run(lines, hold(EMPTY), { people });
    assert.ok(reach(everybody.plan.ops).length > 0);
    assert.deepEqual(reach(result.plan.ops), []);
    assert.deepEqual(rowsOf(result.after), { accounts: [], seats: [], grants: [] });
    assert.equal(hasPro(result.after, NOW, OTHER), true);
    assert.deepEqual(reach(result.plan.ops, OTHER), reach(everybody.plan.ops, OTHER));
  });

  void test("nothing they have moves, ends or gets a new address", () => {
    const before = run([team("active", at(30))], EMPTY, { people }).after;
    const drifted = {
      ...before,
      users: before.users.map((user) =>
        user.legacyRailsUserId === PERSON
          ? Object.assign({}, user, { email: "before@example.test" })
          : user,
      ),
    };
    const next: readonly (readonly Line[])[] = [
      [team("active", at(60))],
      [team("canceled", at(-40))],
      [team("active", at(60), [OTHER])],
      [],
    ];
    for (const lines of next) {
      const free = run(lines, drifted, { people });
      assert.ok(reach(free.plan.ops).length > 0, "without the hold they would change");
      const result = run(lines, hold(drifted), { people });
      assert.deepEqual(rowsOf(result.after), rowsOf(drifted));
      assert.deepEqual(result.analysis.opsOnBlocked, []);
      assert.equal(
        failures(result, accept).some((failure) => failure.includes("over-granted")),
        false,
      );
      // The colleague gets what they get anyway.
      assert.deepEqual(reach(result.plan.ops, OTHER), reach(free.plan.ops, OTHER));
    }
  });

  void test("the team's own grant ends with the team, whatever seat they still have", () => {
    const before = run([team("active", at(5))], EMPTY, { people }).after;
    const result = run([], hold(before), { people });
    assert.ok(before.entitlements.some((row) => row.userId === null && row.deletedAt === null));
    assert.ok(
      result.after.entitlements.every((row) => row.userId !== null || row.deletedAt !== null),
    );
    assert.deepEqual(rowsOf(result.after), rowsOf(before));
    assert.deepEqual(failures(result, accept), []);
  });

  void test("an account found by its address alone is theirs too", () => {
    const { after } = run([team("active", at(30))], EMPTY, { people });
    const unlinked = {
      ...after,
      users: after.users.map((user) =>
        user.legacyRailsUserId === PERSON
          ? Object.assign({}, user, { legacyRailsUserId: null })
          : user,
      ),
      entitlements: after.entitlements.map((row) =>
        Object.assign({}, row, {
          metadata: Object.fromEntries(
            Object.entries(row.metadata).filter(([key]) => key !== "railsUserId"),
          ),
        }),
      ),
    };
    const result = run([team("active", at(60), [OTHER])], hold(unlinked), { people });
    assert.ok(own(unlinked).length > 0);
    assert.deepEqual(own(result.after), own(unlinked));
    assert.equal(
      result.plan.ops.some((op) => op.kind === "user_link"),
      false,
    );
  });

  void test("a managed team member keeps the grant and the date they have", () => {
    const before = run([managed(at(20).slice(0, 10))]).after;
    const lines = [managed(at(-10).slice(0, 10))];
    assert.ok(run(lines, before).plan.ops.length > 0, "without the hold it would get a new end");
    const result = run(lines, hold(before));
    assert.deepEqual(result.plan.ops, []);
    assert.deepEqual(result.after.entitlements, before.entitlements);
    assert.deepEqual(result.plan.heldManagedSubscriptions, []);
    assert.deepEqual(failures(result, accept), []);
  });

  void test("an identity pass writes them nothing either, and asks the same questions", () => {
    const { after } = run([team("active", at(30))], EMPTY, { people });
    const drifted = {
      ...after,
      users: after.users.map((user) =>
        Object.assign({}, user, { email: `old-${user.legacyRailsUserId ?? ""}@example.test` }),
      ),
    };
    const source = railsExport([team("active", at(30))], NOW, people);
    const analysis = analyze(source, hold(drifted), NOW, { pass: "identity" });
    assert.deepEqual(
      analysis.plan.ops.map((op) => opPerson(op).railsUserId),
      [OTHER],
    );
    assert.match(receipt({ source, analysis }).gate.failures.join(), /block list/);
  });
});

void describe("the gate says who is left out", () => {
  const old = [team("active", at(-90), [PERSON])];

  void test("each run needs a yes to exactly that list", () => {
    const result = run(old, hold(EMPTY), { people: [PERSON], pro: [] });
    const { blocked } = receipt(result).proCrossCheck;
    assert.deepEqual([blocked.count, blocked.sha256], [1, railsIdListSha256([PERSON])]);
    assert.equal(failures(result).length, 1);
    assert.match(failures(result).join(), /1 people have an address on the block list/);
    assert.deepEqual(failures(result, accept), []);
    const other = { acceptBlockedPeople: railsIdListSha256([OTHER]) };
    assert.equal(failures(result, other).length, 1);
    assert.deepEqual(failures(run([]), {}), [], "nobody blocked, nothing to accept");
  });

  void test("a running plan stops the run, and no yes gets past it", () => {
    const owner = subscription("9501", "7501", "active", 1, at(30), [
      member("8501", PERSON, { member: false, owner: true }),
    ]);
    const running: readonly (readonly [Line, string])[] = [
      [team("active", at(30)), "plan:9501"],
      [team("past_due", at(30)), "plan:9501"],
      [owner, "plan:9501"],
      [
        backingGrant("legacy_subscription", "7801", PERSON, {
          currentPeriodEnd: at(9).slice(0, 10),
        }),
        "legacy_subscription:7801",
      ],
    ];
    for (const [line, plan] of running) {
      const result = run([line], hold(EMPTY), { people });
      const { blocked } = receipt(result).proCrossCheck;
      assert.deepEqual(blocked.people[0]?.runningPlans, [plan]);
      assert.equal(blocked.withRunningPlan, 1);
      assert.match(failures(result, accept).join(), /have a running plan in Rails/);
    }
    for (const line of [team("active", at(-1)), team("past_due", at(-90))])
      assert.equal(
        receipt(run([line], hold(EMPTY), { people, pro: [OTHER] })).proCrossCheck.blocked
          .withRunningPlan,
        0,
      );
  });

  void test("a seat on a managed team that pays is named, and a yes to the list is enough", () => {
    const lines = (days: number) => people.map((id) => managed(at(days).slice(0, 10), id));
    const before = run(lines(9), EMPTY, { people }).after;
    for (const snapshot of [EMPTY, before]) {
      const result = run(lines(40), hold(snapshot), { people });
      const { blocked } = receipt(result).proCrossCheck;
      assert.equal(blocked.withRunningPlan, 0);
      assert.deepEqual(blocked.onPaidManagedTeams, {
        count: 1,
        people: [{ railsUserId: PERSON, managedSubscriptionIds: ["7702"] }],
      });
      assert.match(
        failures(result).join(),
        /1 of them are on managed teams that are paid, .*: user 301 on managed subscription 7702;/,
      );
      assert.equal(
        failures(result, accept).some((failure) => failure.includes("block list")),
        false,
      );
      assert.deepEqual(rowsOf(result.after), rowsOf(snapshot), "not given, and not touched");
      assert.equal(hasPro(result.after, Date.parse(at(39)), OTHER), true);
    }
    const ended = receipt(run(lines(-90), hold(EMPTY), { people })).proCrossCheck.blocked;
    assert.equal(ended.onPaidManagedTeams.count, 0);
  });

  void test("without the key nobody was looked up, so nothing passes", () => {
    for (const pass of ["full", "identity"] as const) {
      const source = railsExport([]);
      const snapshot = { ...EMPTY, blocked: BLOCK_LIST_NOT_CHECKED };
      const analysis = analyze(source, snapshot, NOW, { pass });
      const { gate, proCrossCheck } = receipt({ source, analysis });
      assert.equal(proCrossCheck.blocked.checked, false);
      assert.match(gate.failures.join(), /EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY/);
    }
  });

  void test("they are on this list and on no other", () => {
    const lines = [team("active", at(-900))];
    const free = run(lines, EMPTY, { people });
    assert.equal(receipt(free).proCrossCheck.activeWithoutAccess.count, 2);
    const result = run(lines, hold(EMPTY), { people });
    const { activeWithoutAccess, blocked } = receipt(result).proCrossCheck;
    assert.deepEqual(
      activeWithoutAccess.people.map((person) => person.railsUserId),
      [OTHER],
    );
    assert.equal(blocked.activePro, 1);
    const held = run(lines, hold(EMPTY), { people, carry: [PERSON] });
    assert.deepEqual(
      held.analysis.carryProblems.map((entry) => [entry.railsUserId, entry.reason]),
      [[PERSON, "erased_or_suppressed"]],
    );
    assert.deepEqual(reach(held.plan.ops), []);
    const chosen = analysisForUsers(result.analysis, [OTHER]);
    assert.deepEqual(chosen.blockedPeople, []);
  });

  void test("an op that reaches them anyway is a bug, and the gate says so", () => {
    const lines = [team("active", at(30))];
    const source = railsExport(lines, NOW, people);
    const { after } = run(lines, EMPTY, { people });
    const later = railsExport([team("canceled", at(-40), [OTHER])], NOW, people);
    for (const [from, snapshot] of [
      [source, EMPTY],
      [later, after],
    ] as const) {
      const { ops } = computeDeltaPlan(from, snapshot, NOW);
      const found = opsOnBlocked(from, ops, hold(snapshot));
      assert.ok(found.length > 0);
      assert.ok(found.length < ops.length, "the team's own rows and the colleague's aren't theirs");
      const analysis = { ...analyze(from, hold(snapshot), NOW), opsOnBlocked: found };
      assert.match(receipt({ source: from, analysis }).gate.failures.join(), /ops touch people/);
    }
  });

  void test("the export without somebody still has their team and everybody else", () => {
    const source = railsExport([team("active", at(30))], NOW, people);
    assert.equal(withoutPeople(source, new Set()), source);
    const without = withoutPeople(source, new Set([PERSON]));
    assert.deepEqual(
      without.subscriptions[0]?.members.map((entry) => entry.railsUserId),
      [OTHER],
    );
    assert.equal(JSON.stringify({ ...without, manifest: null }).includes(`"${PERSON}"`), false);
  });

  void test("the saved plan names them, and an older plan holds nobody", () => {
    const inputs = defaultGateInputs(accept);
    const text = serializePlan({
      exportSha256: "",
      database: "fixture_test",
      hostSha256: "",
      databaseUserSha256: "",
      pass: "full",
      gateInputs: inputs,
      generatedAt: at(0),
      ops: [],
      blockedRailsUserIds: [PERSON],
    });
    const saved = parsePlan(text);
    assert.deepEqual(saved.blockedRailsUserIds, [PERSON]);
    assert.deepEqual(gateInputsDiff(saved.gateInputs, defaultGateInputs()), [
      "acceptBlockedPeople",
    ]);
    const file: { gateInputs: Record<string, unknown>; blockedRailsUserIds?: unknown } =
      JSON.parse(text);
    Reflect.deleteProperty(file, "blockedRailsUserIds");
    Reflect.deleteProperty(file.gateInputs, "acceptBlockedPeople");
    const older = parsePlan(JSON.stringify(file));
    assert.deepEqual(older.blockedRailsUserIds, []);
    assert.deepEqual(gateInputsDiff(older.gateInputs, defaultGateInputs()), []);
  });
});

void describe("who counts as blocked", () => {
  const key = "synthetic-block-list-key";
  const listed = "listed@example.test";
  const lift = {
    liftedAt: at(-5),
    railsReturnedAt: at(-6),
    railsReturnedUserId: PERSON,
    reErasedAt: null,
  };
  const none = {
    liftedAt: null,
    railsReturnedAt: null,
    railsReturnedUserId: null,
    reErasedAt: null,
  };
  const find = async (
    rows: readonly Omit<BlockListRow, "hmac">[],
    emails: readonly (string | null)[],
    railsUserId = PERSON,
  ) => {
    const hmac = await suppressionHmac(listed, key);
    const lookup = blockListLookup(
      rows.map((row) => Object.assign({}, row, { hmac })),
      key,
      NOW,
    );
    const { railsUserIds, liftedRailsUserIds } = await findBlocked(
      [{ railsUserId, emails }],
      lookup,
    );
    return [railsUserIds, liftedRailsUserIds];
  };

  void test("any address of theirs is enough, written any way", async () => {
    const yes = [[listed], [" LISTED@example.test\t"], ["kept@example.test", listed]];
    for (const found of await Promise.all(yes.map((emails) => find([none], emails))))
      assert.deepEqual(found, [[PERSON], []]);
    assert.deepEqual(await find([none], ["kept@example.test", null, " "]), [[], []]);
    assert.deepEqual(await find([], [listed]), [[], []]);
    // Ruby keeps these two characters, so they are another address.
    const no = ["\u00a0", "\ufeff"].map((mark) => [`${mark}${listed}`]);
    for (const found of await Promise.all(no.map((emails) => find([none], emails))))
      assert.deepEqual(found, [[], []]);
  });

  void test("a lift opens it for exactly that Rails account, and not after a new erasure", async () => {
    assert.deepEqual(await find([lift], [listed]), [[], [PERSON]]);
    assert.deepEqual(await find([lift], [listed], OTHER), [[OTHER], []]);
    const changes = [
      { reErasedAt: at(-1) },
      { liftedAt: at(1) },
      { liftedAt: null },
      { railsReturnedAt: null },
      { railsReturnedUserId: null },
    ];
    const closed = await Promise.all(
      changes.map((change) => find([{ ...lift, ...change }], [listed])),
    );
    for (const found of closed) assert.deepEqual(found, [[PERSON], []]);
    assert.deepEqual(await find([{ ...lift, reErasedAt: at(-20) }], [listed]), [[], [PERSON]]);
    assert.equal(storedLiftOpensFor(lift, null, NOW), false);
  });
});
