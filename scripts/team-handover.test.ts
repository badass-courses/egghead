// Pure evidence for the team handover planner (team-seats S5, review r1): every
// hold by name, from a clean team changed in one way at a time; the planned
// state; and the handback inverse. The MySQL half is team-handover.mysql.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HANDOVER_ID_LIST_LIMIT,
  IMPORTED_ACCESS_TYPE,
  planHandoverAdoption,
  rosterDrift,
  comparedWithRails,
  handoverRoster,
  planHandoverRelease,
  type HandoverRecord,
  type ImportedGrant,
  type ImportedMembership,
} from "../apps/web/src/subscriptions/handover-adoption";
import { membershipFacts } from "../apps/web/src/subscriptions/handover-membership";
import type { SubscriptionSnapshot } from "../apps/web/src/subscriptions/lifecycle";
import {
  handoverState,
  isHandedBack,
  isTeamSubscription,
} from "../apps/web/src/subscriptions/team-contracts";

const NOW = 1_800_000_000_000;
const PERIOD_END = NOW / 1000 + 30 * 24 * 3600;
const LATER = new Date(PERIOD_END * 1000);
const ORG = "eh_org_1";

function grant(userId: string | null, overrides: Partial<ImportedGrant> = {}): ImportedGrant {
  return {
    id: `ent-${userId ?? "org"}`,
    entitlementType: IMPORTED_ACCESS_TYPE,
    userId,
    organizationId: ORG,
    organizationMembershipId: userId === null ? null : `mem-${userId}`,
    createdAt: new Date(userId === "b" ? 1000 : 2000),
    expiresAt: LATER,
    ...overrides,
  };
}
function membership(
  userId: string | null,
  roles: ImportedMembership["roles"] = { owner: false, member: true },
  id = `mem-${userId ?? "none"}`,
  change: ImportedMembership["change"] = null,
): ImportedMembership {
  return { id, userId, roles, change };
}
const CHANGED_AT = 1500;
/** As `pnpm old-team:member` leaves a row. */
const byHand = (userId: string, state: "added" | "removed", onTeam = state === "added") =>
  membership(userId, { owner: false, member: onTeam }, undefined, { state, at: CHANGED_AT });
/** Each fixture person's Rails user id, as the import writes it on their user row. */
const railsIdFor = (userId: string) => `r_${userId}`;
type PlanInput = Parameters<typeof planHandoverAdoption>[0];
/**
 * Plan with Rails' holder ids and the users' Rails ids defaulting to the member
 * grants' people: the tests below that aren't about identity (M1) keep Rails and
 * the roster in step.
 */
const plan = (
  input: Omit<PlanInput, "railsHolderIds" | "railsUserIds"> &
    Partial<Pick<PlanInput, "railsHolderIds" | "railsUserIds">>,
) => {
  const { people } = handoverRoster(input.grants, []);
  return planHandoverAdoption({
    ...input,
    railsHolderIds: input.railsHolderIds ?? people.map(railsIdFor),
    railsUserIds:
      input.railsUserIds ?? new Map(people.map((userId) => [userId, railsIdFor(userId)] as const)),
  });
};
function snapshot(overrides: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    stripeSubscriptionId: "sub_1",
    stripeCustomerId: "cus_1",
    status: "active",
    seats: 3,
    seatsReported: true,
    currentPeriodEnd: PERIOD_END,
    event: { id: "evt_adopt", createdAt: 10, observedAt: 20, kind: "subscription_update" },
    ...overrides,
  };
}
const grants = [grant(null), grant("owner"), grant("a"), grant("b")];
const team = {
  grants,
  memberships: [
    membership("owner", { owner: true, member: true }),
    membership("a"),
    membership("b"),
    // A Rails account_user with neither role (CourseBuilder role `user`).
    membership("bystander", { owner: false, member: false }),
  ],
  organizationGrantIds: grants.map((row) => row.id),
  truncated: false,
  snapshot: snapshot(),
  railsHolders: 3,
  billingInFlight: false,
  scheduleActive: false,
  now: NOW,
};
const replace = (rows: readonly ImportedGrant[], userId: string | null, next: ImportedGrant) =>
  rows.map((row) => (row.userId === userId ? next : row));

await test("a clean team plans its roster by identity, oldest grant first", () => {
  const planned = plan(team);
  assert.equal(planned.status, "planned");
  if (planned.status !== "planned") return;
  assert.equal(planned.plan.ownerId, "owner");
  assert.equal(planned.plan.organizationId, ORG);
  assert.deepEqual(
    planned.plan.state.assignments.map((assignment) => assignment.userId),
    ["b", "a", "owner"],
  );
  assert.equal(planned.plan.state.kind, "team");
  assert.equal(planned.plan.state.seats, 3);
  assert.equal(planned.plan.state.revision?.id, "evt_adopt");
  // Each closed grant and cleared membership is recorded with its person (r2 N5).
  assert.deepEqual(planned.plan.closedGrants, [
    { id: "ent-a", userId: "a" },
    { id: "ent-b", userId: "b" },
    { id: "ent-org", userId: null },
    { id: "ent-owner", userId: "owner" },
  ]);
  // The bystander keeps its membership untouched: no seat, no flag change.
  assert.deepEqual(planned.plan.clearedMemberships, [
    { id: "mem-a", userId: "a" },
    { id: "mem-b", userId: "b" },
    { id: "mem-owner", userId: "owner" },
  ]);
  assert.deepEqual(
    [...planned.plan.membershipFor].toSorted(([a], [b]) => a.localeCompare(b)),
    [
      ["a", "mem-a"],
      ["b", "mem-b"],
      ["owner", "mem-owner"],
    ],
  );
});

// One changed input each. Every hold the planner can name appears here.
const holdCases: Array<[string, Partial<typeof team>, readonly string[]]> = [
  ["no grants", { grants: [], organizationGrantIds: [] }, ["no_imported_grants"]],
  [
    "no grants, read truncated",
    { grants: [], truncated: true },
    ["no_imported_grants", "read_truncated"],
  ],
  ["a locking read hit its limit", { truncated: true }, ["read_truncated"]],
  [
    "a grant of another type",
    { grants: replace(grants, "b", grant("b", { entitlementType: "other" })) },
    ["unexpected_grant"],
  ],
  [
    "grants across organizations",
    { grants: replace(grants, "b", grant("b", { organizationId: "eh_org_2" })) },
    ["malformed_member_grant", "mixed_organizations"],
  ],
  [
    "no organization grant",
    {
      grants: grants.filter((row) => row.userId !== null),
      organizationGrantIds: ["ent-owner", "ent-a", "ent-b"],
    },
    ["organization_grant_not_unique"],
  ],
  [
    "two organization grants",
    {
      grants: [...grants, grant(null, { id: "ent-org2" })],
      organizationGrantIds: [...team.organizationGrantIds, "ent-org2"],
    },
    ["organization_grant_not_unique"],
  ],
  [
    "a grant already expired",
    { grants: replace(grants, "a", grant("a", { expiresAt: new Date(NOW - 1) })) },
    ["stale_grant"],
  ],
  [
    "a grant with no expiry",
    { grants: replace(grants, null, grant(null, { expiresAt: null })) },
    ["stale_grant"],
  ],
  [
    "a member with two grants",
    {
      grants: [...grants, grant("a", { id: "ent-a2" })],
      organizationGrantIds: [...team.organizationGrantIds, "ent-a2"],
    },
    ["duplicate_member"],
  ],
  [
    "a member grant without a membership",
    { grants: replace(grants, "b", grant("b", { organizationMembershipId: null })) },
    ["malformed_member_grant"],
  ],
  [
    "a member grant bound to someone else's membership",
    { grants: replace(grants, "b", grant("b", { organizationMembershipId: "mem-a" })) },
    ["membership_mismatch"],
  ],
  [
    "a membership with no user",
    { memberships: [...team.memberships, membership(null)] },
    ["membership_malformed"],
  ],
  [
    "a membership whose fields don't decode",
    { memberships: [...team.memberships, membership("c", null)] },
    ["membership_malformed"],
  ],
  [
    "a user with two memberships",
    {
      memberships: [
        ...team.memberships,
        membership("bystander", { owner: false, member: false }, "mem-bystander-2"),
      ],
    },
    ["duplicate_membership"],
  ],
  [
    // Sol B1 / Opus B1: a stale grant for X stands in for flagged Y at equal counts.
    "grant users and flag users differ at equal counts",
    {
      grants: replace(grants, "b", grant("x", { id: "ent-x", organizationMembershipId: "mem-x" })),
      organizationGrantIds: ["ent-org", "ent-owner", "ent-a", "ent-x"],
      memberships: [...team.memberships, membership("x", { owner: false, member: false })],
    },
    ["roster_mismatch"],
  ],
  ["Rails counts a member the import missed", { railsHolders: 4 }, ["roster_unmapped"]],
  [
    "no owner",
    {
      memberships: team.memberships.map((row) =>
        row.userId === "owner" ? membership("owner") : row,
      ),
    },
    ["owner_not_unique"],
  ],
  [
    "two owners",
    {
      memberships: team.memberships.map((row) =>
        row.userId === "a" ? membership("a", { owner: true, member: true }) : row,
      ),
    },
    ["owner_not_unique"],
  ],
  [
    "another live grant on the organization",
    { organizationGrantIds: [...team.organizationGrantIds, "ent-elsewhere"] },
    ["organization_shared"],
  ],
  ["seats not reported", { snapshot: snapshot({ seatsReported: false }) }, ["seats_unreported"]],
  [
    "seats reported as absent",
    { snapshot: snapshot({ seatsReported: undefined }) },
    ["seats_unreported"],
  ],
  [
    "more seats than a team can hold",
    { snapshot: snapshot({ seats: 101 }) },
    ["seats_out_of_range"],
  ],
  ["fewer paid seats than members", { snapshot: snapshot({ seats: 2 }) }, ["seats_over_capacity"]],
  ["unpaid", { snapshot: snapshot({ status: "unpaid" }) }, ["status_not_eligible"]],
  ["canceled", { snapshot: snapshot({ status: "canceled" }) }, ["status_not_eligible"]],
  // Trialing never grants, so adopting would leave the team with no access.
  ["trialing", { snapshot: snapshot({ status: "trialing" }) }, ["status_not_eligible"]],
  [
    "past due beyond its paid-through date",
    { snapshot: snapshot({ status: "past_due", currentPeriodEnd: NOW / 1000 - 60 }) },
    ["not_paid_through"],
  ],
  [
    "active with no period end",
    { snapshot: snapshot({ currentPeriodEnd: null }) },
    ["not_paid_through"],
  ],
  ["billing in flight", { billingInFlight: true }, ["billing_in_flight"]],
  [
    // r2 N1: 100 members plus the organization grant is 101 ids in one statement.
    "a full 100-member team",
    (() => {
      const users = Array.from({ length: HANDOVER_ID_LIST_LIMIT }, (_, index) => `m${index}`);
      const full = [grant(null), grant("owner"), ...users.slice(1).map((user) => grant(user))];
      return {
        grants: full,
        organizationGrantIds: full.map((row) => row.id),
        memberships: [
          membership("owner", { owner: true, member: true }),
          ...users.slice(1).map((user) => membership(user)),
        ],
        railsHolders: HANDOVER_ID_LIST_LIMIT,
        snapshot: snapshot({ seats: HANDOVER_ID_LIST_LIMIT }),
      };
    })(),
    ["roster_too_large"],
  ],
  ["a schedule attached", { scheduleActive: true }, ["schedule_active"]],
  [
    "several at once",
    { billingInFlight: true, railsHolders: 5, snapshot: snapshot({ status: "paused" }) },
    ["billing_in_flight", "roster_unmapped", "status_not_eligible"],
  ],
];

await test("every hold is named, from one changed input, and holds stack", () => {
  for (const [name, overrides, holds] of holdCases)
    assert.deepEqual(plan({ ...team, ...overrides }), { status: "held", holds }, name);
});

await test("a past-due team inside its paid period is eligible", () => {
  for (const status of ["past_due"] as const) {
    const planned = plan({ ...team, snapshot: snapshot({ status }) });
    assert.equal(planned.status, "planned", status);
    if (planned.status === "planned") assert.equal(planned.plan.state.status, status);
  }
});

await test("an owner who is not a Rails member is adopted seatless (R2 revised)", () => {
  const planned = plan({
    ...team,
    grants: grants.filter((row) => row.userId !== "owner"),
    organizationGrantIds: ["ent-org", "ent-a", "ent-b"],
    memberships: team.memberships.map((row) =>
      row.userId === "owner" ? membership("owner", { owner: true, member: false }) : row,
    ),
    railsHolders: 2,
  });
  assert.equal(planned.status, "planned");
  if (planned.status !== "planned") return;
  assert.equal(planned.plan.ownerId, "owner");
  assert.deepEqual(
    planned.plan.state.assignments.map((assignment) => assignment.userId),
    ["b", "a"],
  );
  // The owner's own membership is not a member row, so its flag is not touched.
  assert.deepEqual(
    planned.plan.clearedMemberships.map((row) => row.id),
    ["mem-a", "mem-b"],
  );
});

await test("a 99-member team is the largest that fits the writer's id lists (r2 N1)", () => {
  const users = Array.from({ length: HANDOVER_ID_LIST_LIMIT - 1 }, (_, index) => `m${index}`);
  const full = [grant(null), grant("owner"), ...users.slice(1).map((user) => grant(user))];
  const planned = plan({
    ...team,
    grants: full,
    organizationGrantIds: full.map((row) => row.id),
    memberships: [
      membership("owner", { owner: true, member: true }),
      ...users.slice(1).map((user) => membership(user)),
    ],
    railsHolders: HANDOVER_ID_LIST_LIMIT - 1,
    snapshot: snapshot({ seats: HANDOVER_ID_LIST_LIMIT }),
  });
  assert.equal(planned.status, "planned");
  if (planned.status === "planned")
    assert.equal(planned.plan.closedGrants.length, HANDOVER_ID_LIST_LIMIT);
});

await test("a seatless owner with no members plans an empty roster (r2 N2)", () => {
  const planned = plan({
    ...team,
    grants: [grant(null)],
    organizationGrantIds: ["ent-org"],
    memberships: [membership("owner", { owner: true, member: false })],
    railsHolders: 0,
  });
  assert.equal(planned.status, "planned");
  if (planned.status !== "planned") return;
  assert.equal(planned.plan.ownerId, "owner");
  assert.deepEqual(planned.plan.state.assignments, []);
  assert.deepEqual(planned.plan.clearedMemberships, []);
  assert.deepEqual(planned.plan.closedGrants, [{ id: "ent-org", userId: null }]);
});

await test("an owner-only team (canary 0's shape) plans one seat", () => {
  const ownerOnly = [grant(null), grant("owner")];
  const planned = plan({
    ...team,
    grants: ownerOnly,
    organizationGrantIds: ownerOnly.map((row) => row.id),
    memberships: [membership("owner", { owner: true, member: true })],
    railsHolders: 1,
    snapshot: snapshot({ seats: 1 }),
  });
  assert.equal(planned.status, "planned");
  if (planned.status === "planned")
    assert.deepEqual(
      planned.plan.state.assignments.map((assignment) => assignment.userId),
      ["owner"],
    );
});

const record: HandoverRecord = {
  state: "adopted",
  source: "rails_account_subscription",
  sourceId: "42",
  organizationId: ORG,
  adoptedAt: 1,
  releasedAt: null,
  closedGrants: [
    { id: "ent-a", userId: "a" },
    { id: "ent-b", userId: "b" },
    { id: "ent-org", userId: null },
    { id: "ent-owner", userId: "owner" },
  ],
  clearedMemberships: [
    { id: "mem-a", userId: "a" },
    { id: "mem-b", userId: "b" },
    { id: "mem-owner", userId: "owner" },
  ],
};
const closed = new Date(NOW);
type ReleaseInput = Parameters<typeof planHandoverRelease>[0];
const lockedGrants: ReleaseInput["grants"] = grants.map(({ id, userId }) => ({
  id,
  userId,
  sourceType: "rails_account_subscription",
  sourceId: "42",
  organizationId: ORG,
  deletedAt: closed,
}));
const lockedMemberships: ReleaseInput["memberships"] = record.clearedMemberships.map(
  ({ id, userId }) => ({ id, organizationId: ORG, userId, fieldsType: "OBJECT" }),
);
const courseBuilderGrants: ReleaseInput["courseBuilderGrants"] = ["cb-a", "cb-newcomer"].map(
  (id) => ({ id, organizationId: ORG }),
);
/** The rows with the first one changed: one recorded row no longer as adoption left it. */
function changeFirst<T extends object>(rows: readonly T[], patch: Partial<T>): T[] {
  const [first, ...rest] = rows;
  return first ? [{ ...first, ...patch }, ...rest] : [];
}
const drifted = (() => {
  const planned = plan(team);
  if (planned.status !== "planned") throw new Error("fixture must plan");
  return {
    ...planned.plan.state,
    assignments: [
      ...planned.plan.state.assignments.filter((assignment) => assignment.userId !== "b"),
      { userId: "newcomer", assignedAt: 3000 },
    ],
  };
})();
const releaseInput: ReleaseInput = {
  record,
  state: drifted,
  grants: lockedGrants,
  memberships: lockedMemberships,
  courseBuilderGrants,
  truncated: false,
  currentPeriodEnd: PERIOD_END + 3600,
};

await test("a handback restores exactly what adoption recorded, drift included", () => {
  assert.deepEqual(planHandoverRelease(releaseInput), {
    status: "planned",
    // b was removed in CourseBuilder, but Rails still lists them: their grant comes back.
    reopenGrantIds: ["ent-a", "ent-b", "ent-org", "ent-owner"],
    restoreMembershipIds: ["mem-a", "mem-b", "mem-owner"],
    closeGrantIds: ["cb-a", "cb-newcomer"],
    expiresAt: new Date((PERIOD_END + 3600) * 1000),
    addedInCourseBuilder: 1,
    removedInCourseBuilder: 1,
  });
});

await test("a handback holds without a fresh period end or when a recorded row moved", () => {
  const cases: Array<[string, Partial<ReleaseInput>, readonly string[]]> = [
    ["no period end", { currentPeriodEnd: null }, ["period_end_unknown"]],
    ["a recorded grant is gone", { grants: lockedGrants.slice(1) }, ["restore_mismatch"]],
    [
      "a recorded grant moved to another source",
      { grants: changeFirst(lockedGrants, { sourceId: "43" }) },
      ["restore_mismatch"],
    ],
    [
      "a recorded grant moved to another organization",
      {
        grants: changeFirst(lockedGrants, { organizationId: "eh_org_2" }),
      },
      ["restore_mismatch"],
    ],
    [
      "a recorded grant is already live",
      { grants: changeFirst(lockedGrants, { deletedAt: null }) },
      ["restore_mismatch"],
    ],
    [
      "a recorded membership is gone",
      { memberships: lockedMemberships.slice(1) },
      ["restore_mismatch"],
    ],
    [
      "a recorded membership moved organization",
      {
        memberships: changeFirst(lockedMemberships, { organizationId: "eh_org_2" }),
      },
      ["restore_mismatch"],
    ],
    [
      // r2 N5: the recorded membership id now belongs to someone else.
      "a recorded membership reassigned to another person",
      { memberships: changeFirst(lockedMemberships, { userId: "someone-else" }) },
      ["restore_mismatch"],
    ],
    [
      "a recorded grant now on another person",
      { grants: changeFirst(lockedGrants, { userId: "someone-else" }) },
      ["restore_mismatch"],
    ],
    [
      // r2 N4: CourseBuilder's own grant for the subscription sits in another organization.
      "a CourseBuilder grant outside the recorded organization",
      { courseBuilderGrants: changeFirst(courseBuilderGrants, { organizationId: "eh_org_2" }) },
      ["restore_mismatch"],
    ],
    [
      "more CourseBuilder grants than one statement takes",
      {
        courseBuilderGrants: Array.from({ length: HANDOVER_ID_LIST_LIMIT + 1 }, (_, index) => ({
          id: `cb-${index}`,
          organizationId: ORG,
        })),
      },
      ["roster_too_large"],
    ],
    [
      // r3 B3: the CourseBuilder grant read filled its limit; a named hold, not a collision.
      "the CourseBuilder grant read is truncated",
      { truncated: true },
      ["read_truncated"],
    ],
    [
      // r3 B5: JSON_SET on a scalar, array or JSON null writes nothing; hold instead.
      "a recorded membership's fields are a JSON scalar",
      { memberships: changeFirst(lockedMemberships, { fieldsType: "INTEGER" }) },
      ["membership_malformed"],
    ],
    [
      "a recorded membership's fields are a JSON array",
      { memberships: changeFirst(lockedMemberships, { fieldsType: "ARRAY" }) },
      ["membership_malformed"],
    ],
    [
      "a recorded membership's fields are JSON null",
      { memberships: changeFirst(lockedMemberships, { fieldsType: "NULL" }) },
      ["membership_malformed"],
    ],
    [
      "both",
      { currentPeriodEnd: null, memberships: [] },
      ["period_end_unknown", "restore_mismatch"],
    ],
  ];
  for (const [name, overrides, holds] of cases)
    assert.deepEqual(
      planHandoverRelease({ ...releaseInput, ...overrides }),
      { status: "held", holds },
      name,
    );
});

await test("a SQL NULL membership is restorable: JSON_SET starts it from an empty object (r3 B5)", () => {
  const planned = planHandoverRelease({
    ...releaseInput,
    memberships: changeFirst(lockedMemberships, { fieldsType: null }),
  });
  assert.equal(planned.status, "planned");
});

await test("only a full handover record counts; a partial one fails closed, no key is untouched (r3 B1)", () => {
  const released = { handover: { ...record, state: "released", releasedAt: 2 } };
  assert.equal(handoverState(released), "released");
  assert.equal(isHandedBack(released), true);
  assert.equal(handoverState({ handover: record }), "adopted");
  assert.equal(isHandedBack({ handover: record }), false);
  // A never-handed-over row with only a state: not a record. Refused, never read as released.
  for (const partial of [
    { handover: { state: "released" } },
    { handover: { state: "adopted" } },
    { handover: { ...record, closedGrants: "x" } },
    { handover: null },
    { handover: "released" },
  ]) {
    assert.equal(handoverState(partial), "malformed", JSON.stringify(partial));
    assert.equal(isHandedBack(partial), true, JSON.stringify(partial));
  }
  // No handover key: a plain team row, unchanged.
  const plain = { ownerId: "owner", seats: 5, membershipKind: "team" };
  for (const fields of [plain, {}, null, undefined]) {
    assert.equal(handoverState(fields), "none");
    assert.equal(isHandedBack(fields), false);
  }
  assert.equal(isTeamSubscription(plain), true);
  assert.equal(isTeamSubscription({ ...plain, handover: { state: "released" } }), false);
});

await test("a handed-back row stops being a CourseBuilder team; an adopted one still is", () => {
  const fields = { ownerId: "owner", membershipKind: "team", seats: 3 };
  assert.equal(isTeamSubscription({ ...fields, handover: record }), true);
  assert.equal(
    isTeamSubscription({ ...fields, handover: { ...record, state: "released", releasedAt: 2 } }),
    false,
  );
});

await test("a record adoption could never write is malformed: one org grant, unique ids (r4 B1)", () => {
  const released = { ...record, state: "released" as const, releasedAt: 2 };
  assert.equal(handoverState({ handover: released }), "released");
  const people = record.closedGrants.filter((row) => row.userId !== null);
  const orgGrant = { id: "ent-org", userId: null };
  for (const [name, patch] of [
    ["empty lists", { closedGrants: [], clearedMemberships: [] }],
    ["no organization grant", { closedGrants: people }],
    [
      "two organization grants",
      { closedGrants: [...people, orgGrant, { id: "ent-org-2", userId: null }] },
    ],
    [
      "a grant named twice",
      { closedGrants: [...record.closedGrants, { id: "ent-a", userId: "a" }] },
    ],
    [
      "a membership named twice",
      { clearedMemberships: [...record.clearedMemberships, { id: "mem-a", userId: "a" }] },
    ],
  ] as const) {
    const fields = { handover: { ...released, ...patch } };
    assert.equal(handoverState(fields), "malformed", name);
    assert.equal(isHandedBack(fields), true, name);
  }
});

// ---------------------------------------------------------------------------
// PR 189 M1: the roster by identity, against Rails' holders

await test("a same-count swap in Rails holds roster_drift; a matching roster adopts (PR 189 M1)", () => {
  // Rails swapped b for c: still three holders, so the count check can't see it.
  assert.deepEqual(plan({ ...team, railsHolderIds: ["r_owner", "r_a", "r_c"] }), {
    status: "held",
    holds: ["roster_drift"],
  });
  assert.equal(plan({ ...team, railsHolderIds: ["r_b", "r_owner", "r_a"] }).status, "planned");
  // A roster member whose user row carries no Rails id is drift too, never a pass.
  const unmapped = new Map([
    ["owner", railsIdFor("owner")],
    ["a", null],
    ["b", railsIdFor("b")],
  ]);
  assert.deepEqual(plan({ ...team, railsUserIds: unmapped }), {
    status: "held",
    holds: ["roster_drift"],
  });
  // A count that differs is both: unmapped by count, drifted by identity.
  assert.deepEqual(
    plan({ ...team, railsHolders: 4, railsHolderIds: ["r_owner", "r_a", "r_b", "r_d"] }),
    {
      status: "held",
      holds: ["roster_drift", "roster_unmapped"],
    },
  );
});

await test("rosterDrift compares identities, and a missing or repeated id is drift (PR 189 M1)", () => {
  assert.equal(rosterDrift(["1", "2"], ["2", "1"]), false);
  assert.equal(rosterDrift([], []), false);
  assert.equal(rosterDrift(["1", "2"], ["1", "3"]), true);
  assert.equal(rosterDrift(["1", "2"], ["1", null]), true);
  assert.equal(rosterDrift(["1", "1"], ["1", "1"]), true);
  assert.equal(rosterDrift(["1"], ["1", "2"]), true);
});

await test("one roster definition: each member grant's person once, with their user row's Rails id (PR 189 M1 r1)", () => {
  const rows = [{ userId: null }, { userId: "b" }, { userId: "a" }, { userId: "b" }];
  const roster = handoverRoster(rows, []);
  const rosterRailsIds = (ids: ReadonlyMap<string, string | null>) =>
    comparedWithRails(roster, ids).rosterIds;
  assert.deepEqual(roster, { people: ["b", "a"], changed: [] });
  // A person with no user row, or no Rails id on it, is null: drift, never a pass.
  assert.deepEqual(rosterRailsIds(new Map([["a", "2"]])), [null, "2"]);
  assert.deepEqual(
    rosterRailsIds(
      new Map([
        ["a", "2"],
        ["b", "1"],
      ]),
    ),
    ["1", "2"],
  );
});

await test("drift runs over the planner's own roster: an expired grant is stale, never drift (PR 189 r2 S3)", () => {
  // Bob's grant ran out but Bob is still a Rails member: one roster, one hold.
  const expired = team.grants.map((row) =>
    row.userId === "b" ? { ...row, expiresAt: new Date(1000) } : row,
  );
  assert.deepEqual(plan({ ...team, grants: expired }), {
    status: "held",
    holds: ["stale_grant"],
  });
  // The facts' roster is the planner's: every member grant's person, expired or not.
  assert.deepEqual(
    handoverRoster(expired, []).people.toSorted(),
    handoverRoster(team.grants, []).people.toSorted(),
  );
});

// People an operator put on the team here or took off it: Rails' list doesn't have that.
const withRow = (...rows: ImportedMembership[]) => [
  ...team.memberships.filter((row) => !rows.some((next) => next.userId === row.userId)),
  ...rows,
];
const railsIds = new Map(["owner", "a", "b"].map((userId) => [userId, railsIdFor(userId)]));

await test("somebody added here moves over with their seat, and Rails needn't know them", () => {
  const input = {
    ...team,
    memberships: withRow(byHand("new", "added")),
    snapshot: snapshot({ seats: 4 }),
  };
  // Never on the old site, or there without this team, or by now on its list as well.
  for (const [ids, holders] of [
    [railsIds, ["r_owner", "r_a", "r_b"]],
    [new Map([...railsIds, ["new", "r_new"]]), ["r_owner", "r_a", "r_b"]],
    [new Map([...railsIds, ["new", "r_new"]]), ["r_owner", "r_a", "r_b", "r_new"]],
  ] as const) {
    const planned = plan({
      ...input,
      railsUserIds: ids,
      railsHolderIds: holders,
      railsHolders: holders.length,
    });
    assert.ok(planned.status === "planned", JSON.stringify(planned));
    const { state, membershipFor, clearedMemberships, closedGrants, ...counts } = planned.plan;
    // In the order they came: the others' grants are from 1000 and 2000.
    assert.deepEqual(state.assignments, [
      { userId: "b", assignedAt: 1000 },
      { userId: "new", assignedAt: CHANGED_AT },
      { userId: "a", assignedAt: 2000 },
      { userId: "owner", assignedAt: 2000 },
    ]);
    assert.equal(membershipFor.get("new"), "mem-new");
    assert.ok(clearedMemberships.some((row) => row.userId === "new"));
    assert.equal(closedGrants.length, 4);
    assert.deepEqual([counts.addedHere, counts.takenOffHere], [1, 0]);
  }
  // They count for the seats.
  assert.deepEqual(plan({ ...input, railsUserIds: railsIds, snapshot: snapshot() }), {
    status: "held",
    holds: ["seats_over_capacity"],
  });
});

await test("somebody taken off here stays off, though Rails still lists them", () => {
  const input = {
    ...team,
    grants: grants.filter((row) => row.userId !== "b"),
    organizationGrantIds: ["ent-org", "ent-owner", "ent-a"],
    memberships: withRow(byHand("b", "removed")),
    railsHolderIds: ["r_owner", "r_a", "r_b"],
    railsUserIds: railsIds,
  };
  const planned = plan(input);
  assert.ok(planned.status === "planned", JSON.stringify(planned));
  assert.deepEqual(
    planned.plan.state.assignments.map(({ userId }) => userId),
    ["a", "owner"],
  );
  assert.deepEqual([planned.plan.addedHere, planned.plan.takenOffHere], [0, 1]);
  // Rails has taken them off by now, too.
  const gone = plan({ ...input, railsHolderIds: ["r_owner", "r_a"], railsHolders: 2 });
  assert.equal(gone.status, "planned");
  // Without the mark, that's a list that differs.
  const unmarked = plan({
    ...input,
    memberships: withRow(membership("b", { owner: false, member: false })),
  });
  assert.deepEqual(unmarked, { status: "held", holds: ["roster_drift", "roster_unmapped"] });
});

await test("a change here excuses nobody else, and nothing that contradicts it", () => {
  const marked = { ...team, railsUserIds: railsIds, snapshot: snapshot({ seats: 4 }) };
  const cases: [string, Partial<PlanInput>, string[]][] = [
    [
      "Rails replaced somebody else at the same count",
      {
        memberships: withRow(byHand("new", "added")),
        railsHolderIds: ["r_owner", "r_a", "r_other"],
      },
      ["roster_drift"],
    ],
    [
      "added, and the seat is gone again",
      { memberships: withRow(byHand("new", "added", false)) },
      ["roster_mismatch"],
    ],
    [
      "taken off, and still with a grant of their own",
      { memberships: withRow(byHand("b", "removed")) },
      ["changed_by_hand_unclear", "roster_mismatch"],
    ],
    [
      "taken off, and still with a seat",
      {
        grants: grants.filter((row) => row.userId !== "b"),
        organizationGrantIds: ["ent-org", "ent-owner", "ent-a"],
        memberships: withRow(byHand("b", "removed", true)),
      },
      ["changed_by_hand_unclear", "roster_mismatch"],
    ],
    [
      "more people to look up than one statement takes",
      {
        memberships: [
          ...team.memberships,
          ...Array.from({ length: HANDOVER_ID_LIST_LIMIT - 2 }, (_, n) =>
            byHand(`x${n}`, "removed"),
          ),
        ],
      },
      ["roster_too_large"],
    ],
  ];
  for (const [name, change, holds] of cases)
    assert.deepEqual(
      plan({ railsHolderIds: ["r_owner", "r_a", "r_b"], ...marked, ...change }),
      { status: "held", holds },
      name,
    );
});

const row = (fields: unknown) => membershipFacts({ id: "m", userId: "u", fields });

await test("a membership row's mark: who was changed and when, and one nobody can read holds", () => {
  const mark = {
    state: "added",
    at: "2026-12-30T12:00:00.000Z",
    planSha256: "a".repeat(64),
    supportReference: "case-1",
  };
  const roles = { owner: false, member: true };
  assert.deepEqual(row({ hasAccountMemberRole: true, oldTeamChange: mark }), {
    id: "m",
    userId: "u",
    roles,
    change: { state: "added", at: Date.parse(mark.at) },
  });
  assert.deepEqual(row({ hasAccountMemberRole: true }).change, null);
  assert.deepEqual(row({ hasAccountMemberRole: true, oldTeamChange: null }).roles, roles);
  for (const odd of [{}, "added", { ...mark, state: "moved" }, { ...mark, at: "yesterday" }])
    assert.equal(row({ hasAccountMemberRole: true, oldTeamChange: odd }).roles, null);
  assert.equal(row({ hasAccountMemberRole: "yes" }).roles, null);
  assert.deepEqual(row(null).roles, { owner: false, member: false });
});
