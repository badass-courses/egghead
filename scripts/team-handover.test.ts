// Pure evidence for the team handover planner (team-seats S5): every hold by
// name, the planned state, and the handback inverse. The MySQL half lives in
// team-handover.mysql.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IMPORTED_ACCESS_TYPE,
  planHandoverAdoption,
  planHandoverRelease,
  type ImportedGrant,
  type ImportedMembership,
} from "../apps/web/src/subscriptions/handover-adoption";
import type { SubscriptionSnapshot } from "../apps/web/src/subscriptions/lifecycle";
import { isTeamSubscription } from "../apps/web/src/subscriptions/team-contracts";

const PERIOD_END = 2_000_000_000;
const ORG = "eh_org_1";

function grant(userId: string | null, overrides: Partial<ImportedGrant> = {}): ImportedGrant {
  return {
    id: `ent-${userId ?? "org"}`,
    entitlementType: IMPORTED_ACCESS_TYPE,
    userId,
    organizationId: ORG,
    organizationMembershipId: userId === null ? null : `mem-${userId}`,
    createdAt: new Date(userId === "b" ? 1000 : 2000),
    ...overrides,
  };
}
function membership(
  userId: string,
  roles: { owner?: boolean; member?: boolean } = { member: true },
): ImportedMembership {
  return {
    id: `mem-${userId}`,
    userId,
    hasAccountOwnerRole: roles.owner === true,
    hasAccountMemberRole: roles.member === true,
  };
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
const team = {
  grants: [grant(null), grant("owner"), grant("a"), grant("b")],
  memberships: [
    membership("owner", { owner: true, member: true }),
    membership("a"),
    membership("b"),
    // A Rails account_user with neither role (CourseBuilder role `user`).
    membership("bystander", {}),
  ],
  snapshot: snapshot(),
  railsHolders: 3,
  billingInFlight: false,
};

await test("a clean team plans its roster from member grants only, oldest grant first", () => {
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
});

await test("every hold is named, and holds stack", () => {
  const cases: Array<[string, Partial<typeof team>, readonly string[]]> = [
    ["no grants", { grants: [] }, ["no_imported_grants"]],
    [
      "a grant of another type",
      { grants: [...team.grants.slice(0, 3), grant("b", { entitlementType: "other" })] },
      ["unexpected_grant"],
    ],
    [
      "grants across organizations",
      { grants: [...team.grants.slice(0, 3), grant("b", { organizationId: "eh_org_2" })] },
      ["malformed_member_grant", "mixed_organizations"],
    ],
    [
      "a member with two grants",
      { grants: [...team.grants, grant("a", { id: "ent-a2" })], railsHolders: 3 },
      ["duplicate_member"],
    ],
    [
      "a member grant without a membership",
      {
        grants: [...team.grants.slice(0, 3), grant("b", { organizationMembershipId: null })],
      },
      ["malformed_member_grant"],
    ],
    ["Rails counts a member the import missed", { railsHolders: 4 }, ["roster_unmapped"]],
    [
      "fewer paid seats than members",
      { snapshot: snapshot({ seats: 2 }) },
      ["seats_over_capacity"],
    ],
    ["unpaid", { snapshot: snapshot({ status: "unpaid" }) }, ["status_not_eligible"]],
    ["canceled", { snapshot: snapshot({ status: "canceled" }) }, ["status_not_eligible"]],
    ["billing in flight", { billingInFlight: true }, ["billing_in_flight"]],
    [
      "no owner",
      { memberships: [membership("owner"), membership("a"), membership("b")] },
      ["owner_not_unique"],
    ],
    [
      "two owners",
      {
        memberships: [
          membership("owner", { owner: true, member: true }),
          membership("a", { owner: true, member: true }),
          membership("b"),
        ],
      },
      ["owner_not_unique"],
    ],
    [
      "several at once",
      { billingInFlight: true, railsHolders: 5, snapshot: snapshot({ status: "paused" }) },
      ["billing_in_flight", "roster_unmapped", "status_not_eligible"],
    ],
  ];
  for (const [name, overrides, holds] of cases)
    assert.deepEqual(
      planHandoverAdoption({ ...team, ...overrides }),
      { status: "held", holds },
      name,
    );
});

await test("past due and trialing teams are eligible; the plan keeps their status", () => {
  for (const status of ["past_due", "trialing"] as const) {
    const planned = planHandoverAdoption({ ...team, snapshot: snapshot({ status }) });
    assert.equal(planned.status, "planned", status);
    if (planned.status === "planned") assert.equal(planned.plan.state.status, status);
  }
});

await test("an owner-only team (canary 0's shape) plans one seat", () => {
  const planned = planHandoverAdoption({
    ...team,
    grants: [grant(null), grant("owner")],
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

await test("a handback reopens only today's roster and reports the drift", () => {
  const planned = planHandoverAdoption(team);
  assert.equal(planned.status, "planned");
  if (planned.status !== "planned") return;
  const state = {
    ...planned.plan.state,
    assignments: [
      ...planned.plan.state.assignments.filter((assignment) => assignment.userId !== "b"),
      { userId: "newcomer", assignedAt: 3000 },
    ],
  };
  const release = planHandoverRelease({
    record: {
      state: "adopted",
      source: "rails_account_subscription",
      sourceId: "42",
      adoptedAt: 1,
      releasedAt: null,
      closedGrantIds: planned.plan.closedGrantIds,
      clearedMembershipIds: planned.plan.clearedMembershipIds,
    },
    state,
    closedGrants: team.grants.map(({ id, userId }) => ({ id, userId })),
    clearedMemberships: team.memberships
      .filter((row) => row.hasAccountMemberRole)
      .map(({ id, userId }) => ({ id, userId })),
  });
  assert.deepEqual(release, {
    reopenGrantIds: ["ent-a", "ent-org", "ent-owner"],
    restoreMembershipIds: ["mem-a", "mem-owner"],
    addedInCourseBuilder: 1,
    removedInCourseBuilder: 1,
  });
});
