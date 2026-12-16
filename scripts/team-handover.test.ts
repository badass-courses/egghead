// Pure evidence for the team handover planner (team-seats S5, review r1): every
// hold by name, from a clean team changed in one way at a time; the planned
// state; and the handback inverse. The MySQL half is team-handover.mysql.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IMPORTED_ACCESS_TYPE,
  planHandoverAdoption,
  planHandoverRelease,
  type HandoverRecord,
  type ImportedGrant,
  type ImportedMembership,
} from "../apps/web/src/subscriptions/handover-adoption";
import type { SubscriptionSnapshot } from "../apps/web/src/subscriptions/lifecycle";
import { isTeamSubscription } from "../apps/web/src/subscriptions/team-contracts";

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
): ImportedMembership {
  return { id, userId, roles };
}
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
  const planned = planHandoverAdoption(team);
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
  assert.deepEqual(planned.plan.closedGrantIds, ["ent-a", "ent-b", "ent-org", "ent-owner"]);
  // The bystander keeps its membership untouched: no seat, no flag change.
  assert.deepEqual(planned.plan.clearedMembershipIds, ["mem-a", "mem-b", "mem-owner"]);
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
  ["a schedule attached", { scheduleActive: true }, ["schedule_active"]],
  [
    "several at once",
    { billingInFlight: true, railsHolders: 5, snapshot: snapshot({ status: "paused" }) },
    ["billing_in_flight", "roster_unmapped", "status_not_eligible"],
  ],
];

await test("every hold is named, from one changed input, and holds stack", () => {
  for (const [name, overrides, holds] of holdCases)
    assert.deepEqual(
      planHandoverAdoption({ ...team, ...overrides }),
      { status: "held", holds },
      name,
    );
});

await test("a past-due team inside its paid period is eligible", () => {
  for (const status of ["past_due"] as const) {
    const planned = planHandoverAdoption({ ...team, snapshot: snapshot({ status }) });
    assert.equal(planned.status, "planned", status);
    if (planned.status === "planned") assert.equal(planned.plan.state.status, status);
  }
});

await test("an owner who is not a Rails member is adopted seatless (R2 revised)", () => {
  const planned = planHandoverAdoption({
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
  assert.deepEqual(planned.plan.clearedMembershipIds, ["mem-a", "mem-b"]);
});

await test("an owner-only team (canary 0's shape) plans one seat", () => {
  const ownerOnly = [grant(null), grant("owner")];
  const planned = planHandoverAdoption({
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

await test("a handed-back row stops being a CourseBuilder team; an adopted one still is", () => {
  const fields = { ownerId: "owner", membershipKind: "team", seats: 3 };
  assert.equal(isTeamSubscription({ ...fields, handover: { state: "adopted" } }), true);
  assert.equal(isTeamSubscription({ ...fields, handover: { state: "released" } }), false);
});

const record: HandoverRecord = {
  state: "adopted",
  source: "rails_account_subscription",
  sourceId: "42",
  organizationId: ORG,
  adoptedAt: 1,
  releasedAt: null,
  closedGrantIds: ["ent-a", "ent-b", "ent-org", "ent-owner"],
  clearedMembershipIds: ["mem-a", "mem-b", "mem-owner"],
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
const lockedMemberships: ReleaseInput["memberships"] = record.clearedMembershipIds.map((id) => ({
  id,
  organizationId: ORG,
}));
/** The rows with the first one changed: one recorded row no longer as adoption left it. */
function changeFirst<T extends object>(rows: readonly T[], patch: Partial<T>): T[] {
  const [first, ...rest] = rows;
  return first ? [{ ...first, ...patch }, ...rest] : [];
}
const drifted = (() => {
  const planned = planHandoverAdoption(team);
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
  currentPeriodEnd: PERIOD_END + 3600,
};

await test("a handback restores exactly what adoption recorded, drift included", () => {
  assert.deepEqual(planHandoverRelease(releaseInput), {
    status: "planned",
    // b was removed in CourseBuilder, but Rails still lists them: their grant comes back.
    reopenGrantIds: ["ent-a", "ent-b", "ent-org", "ent-owner"],
    restoreMembershipIds: ["mem-a", "mem-b", "mem-owner"],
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
