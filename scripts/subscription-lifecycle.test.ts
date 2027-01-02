import assert from "node:assert/strict";
import { test } from "node:test";
import { rosterVersion } from "../apps/web/src/subscriptions/roster-version";
import {
  assignSubscriptionSeat,
  capacityChange,
  prepareSubscriptionReduction,
  reconcileBilling,
  removeSubscriptionSeat,
  subscriptionAvailableSeats,
  subscriptionBeneficiaries,
  subscriptionInviteState,
  subscriptionSnapshotSchema,
  type SubscriptionSnapshot,
  type SubscriptionState,
} from "../apps/web/src/subscriptions/lifecycle";
import {
  adoptLegacySubscriptionState,
  rowAvailableSeats,
} from "../apps/web/src/subscriptions/legacy-adoption";

const now = 2_000_000;
function state(kind: "team" | "individual" = "team"): SubscriptionState {
  return {
    ownerId: "owner",
    kind,
    seats: kind === "team" ? 3 : 1,
    status: "active",
    currentPeriodEnd: 5000,
    revision: null,
    reduction: null,
    assignments: kind === "team" ? [] : [{ userId: "owner", assignedAt: 1 }],
  };
}
function snapshot(
  status: SubscriptionSnapshot["status"],
  createdAt: number,
  seats = 3,
): SubscriptionSnapshot {
  return {
    stripeSubscriptionId: "synthetic-subscription",
    status,
    seats,
    currentPeriodEnd: 5000,
    event: {
      id: `synthetic-event-${createdAt}`,
      createdAt,
      observedAt: createdAt,
      kind: "subscription_update",
    },
  };
}

await test("individual renewal, suspension, recovery and cancellation keep one beneficiary", () => {
  let current = state("individual");
  for (const [index, status] of ["active", "past_due", "unpaid", "active", "canceled"].entries()) {
    current = reconcileBilling(
      current,
      snapshot(subscriptionSnapshotSchema.shape.status.parse(status), index + 1, 1),
    ).state;
    assert.deepEqual(
      subscriptionBeneficiaries(current, now),
      status === "active" || status === "past_due" ? ["owner"] : [],
    );
    assert.equal(current.assignments.length, 1);
  }
});

await test("past_due keeps its beneficiary inside the paid period and suspends at the boundary", () => {
  const current = reconcileBilling(state("individual"), snapshot("past_due", 1, 1)).state;
  const boundary = 5_000_000;
  assert.deepEqual(subscriptionBeneficiaries(current, boundary - 1), ["owner"]);
  assert.deepEqual(subscriptionBeneficiaries(current, boundary), []);
  assert.deepEqual(subscriptionBeneficiaries(current, boundary + 1), []);
  assert.equal(current.assignments.length, 1);
});

await test("suspension preserves assignments; removing a member during suspension survives recovery", () => {
  let current = state();
  current = assignSubscriptionSeat(current, "owner", "a", now).state;
  current = assignSubscriptionSeat(current, "owner", "b", now).state;
  current = reconcileBilling(current, snapshot("unpaid", 1)).state;
  assert.deepEqual(subscriptionBeneficiaries(current, now), []);
  assert.equal(current.assignments.length, 2);
  current = removeSubscriptionSeat(current, "owner", "a").state;
  current = reconcileBilling(current, snapshot("active", 2)).state;
  assert.deepEqual(subscriptionBeneficiaries(current, now), ["b"]);
});

await test("billing-only owners confirm the actual capacity, without claiming a seat", () => {
  const team = teamWith(["a", "b", "c", "d", "e", "f", "g", "h"], 8);
  const keep = ["a", "b", "c", "d", "e"];
  assert.equal(
    prepareSubscriptionReduction(team, "owner", 5, keep, now).status,
    "invalid-selection",
  );
  const over = reconcileBilling(team, snapshot("active", 1, 5)).state;
  assert.equal(subscriptionInviteState(over, now), "paused");
  assert.equal(subscriptionBeneficiaries(over, now).length, 8);
  assert.equal(
    prepareSubscriptionReduction(over, "owner", 4, keep.slice(0, 4), now).status,
    "invalid-selection",
  );
  const resolved = prepareSubscriptionReduction(over, "owner", 5, keep, now).state;
  assert.deepEqual(subscriptionBeneficiaries(resolved, now), keep);
  assert.equal(
    prepareSubscriptionReduction(resolved, "owner", 5, keep, now).status,
    "invalid-selection",
  );
  const increased = reconcileBilling(over, snapshot("active", 2, 9)).state;
  assert.equal(subscriptionAvailableSeats(increased, now), 1);
  assert.equal(
    prepareSubscriptionReduction(increased, "owner", 5, keep, now).status,
    "invalid-selection",
  );
});

await test("a reduction must retain the owner: empty and owner-less selections are refused", () => {
  let current = state();
  for (const userId of ["owner", "a", "b"])
    current = assignSubscriptionSeat(current, "owner", userId, now).state;
  for (const retained of [[], ["a"], ["a", "b"]])
    assert.equal(
      prepareSubscriptionReduction(current, "owner", 2, retained, now).status,
      "invalid-selection",
      `retained ${JSON.stringify(retained)}`,
    );
  // The same rule in capacity review, where a valid selection applies at once.
  const reviewed = reconcileBilling(current, snapshot("active", 1, 2)).state;
  assert.equal(
    prepareSubscriptionReduction(reviewed, "owner", 2, [], now).status,
    "invalid-selection",
  );
  assert.equal(
    prepareSubscriptionReduction(reviewed, "owner", 2, ["a", "b"], now).status,
    "invalid-selection",
  );
  assert.equal(
    prepareSubscriptionReduction(reviewed, "owner", 2, ["owner", "a"], now).status,
    "prepared",
  );
});

await test("an unplanned seat cut keeps everyone's access until the owner selects a valid roster", () => {
  let current = state();
  for (const userId of ["owner", "a", "b"])
    current = assignSubscriptionSeat(current, "owner", userId, now).state;
  current = reconcileBilling(current, snapshot("active", 1, 2)).state;
  // Rails keeps everyone on an unplanned cut; so does CourseBuilder (team-seats S3).
  assert.deepEqual(subscriptionBeneficiaries(current, now), ["owner", "a", "b"]);
  // Invites stay paused while the roster is above the paid seats.
  assert.equal(subscriptionAvailableSeats(current, now), 0);
  assert.equal(subscriptionInviteState(current, now), "paused");
  assert.equal(
    prepareSubscriptionReduction(current, "intruder", 2, ["a"], now).status,
    "invalid-selection",
  );
  assert.equal(
    prepareSubscriptionReduction(current, "owner", 2, ["a", "a"], now).status,
    "invalid-selection",
  );
  current = prepareSubscriptionReduction(current, "owner", 2, ["owner", "b"], now).state;
  assert.deepEqual(subscriptionBeneficiaries(current, now), ["owner", "b"]);
});

await test("over capacity never outlives the paid-through rule", () => {
  const over = reconcileBilling(teamWith(["owner", "a", "b"]), snapshot("active", 1, 2)).state;
  assert.deepEqual(subscriptionBeneficiaries(over, now), ["owner", "a", "b"]);
  // Over capacity and then lapsed, unpaid, incomplete or canceled: nobody.
  for (const status of ["unpaid", "incomplete", "incomplete_expired", "paused"] as const)
    assert.deepEqual(
      subscriptionBeneficiaries(reconcileBilling(over, snapshot(status, 2, 2)).state, now),
      [],
      status,
    );
  const canceled = subscriptionSnapshotSchema.parse({
    ...snapshot("canceled", 2, 2),
    event: { ...snapshot("canceled", 2, 2).event, kind: "subscription_deleted" },
  });
  assert.deepEqual(subscriptionBeneficiaries(reconcileBilling(over, canceled).state, now), []);
  // Past the paid-through date, even while Stripe still says active.
  assert.deepEqual(subscriptionBeneficiaries(over, 5000 * 1000), []);
  assert.deepEqual(subscriptionBeneficiaries(over, 5000 * 1000 + 1), []);
  // Cut while already unpaid: still nobody.
  const unpaid = reconcileBilling(teamWith(["owner", "a", "b"]), snapshot("unpaid", 1, 3)).state;
  assert.deepEqual(
    subscriptionBeneficiaries(reconcileBilling(unpaid, snapshot("unpaid", 2, 2)).state, now),
    [],
  );
});

await test("old selections cannot restrict invites or silently remove people", () => {
  const team = {
    ...teamWith(["owner", "a", "b"], 4),
    reduction: { seats: 2, retainedUserIds: ["owner", "a"], savedAt: now, periodEnd: 5000 },
  };
  assert.equal(subscriptionAvailableSeats(team, now), 1);
  const cut = reconcileBilling(team, snapshot("active", 1, 2)).state;
  assert.equal(cut.reduction, null);
  assert.equal(capacityChange(team, cut), "entered");
  assert.deepEqual(subscriptionBeneficiaries(cut, now), ["owner", "a", "b"]);
});

await test("capacityChange reports entering and leaving over capacity, once each", () => {
  const team = teamWith(["owner", "a", "b"]);
  const over = reconcileBilling(team, snapshot("active", 1, 2)).state;
  assert.equal(capacityChange(team, over), "entered");
  // Staying over capacity across a later event is not a new entry.
  const still = reconcileBilling(over, snapshot("active", 2, 1)).state;
  assert.equal(capacityChange(over, still), null);
  // The owner's pick at the current count clears it.
  const picked = prepareSubscriptionReduction(over, "owner", 2, ["owner", "a"], now).state;
  assert.equal(capacityChange(over, picked), "cleared");
  // A seat increase back to the roster clears it too.
  assert.equal(
    capacityChange(over, reconcileBilling(over, snapshot("active", 2, 3)).state),
    "cleared",
  );
  // A later cut enters again.
  assert.equal(
    capacityChange(picked, reconcileBilling(picked, snapshot("active", 3, 1)).state),
    "entered",
  );
  assert.equal(capacityChange(team, team), null);
});

await test("stale and repeated observations cannot undo removal or newer billing state", () => {
  let current = assignSubscriptionSeat(state(), "owner", "a", now).state;
  current = reconcileBilling(current, snapshot("active", 10)).state;
  current = removeSubscriptionSeat(current, "owner", "a").state;
  assert.equal(reconcileBilling(current, snapshot("active", 10)).status, "unchanged");
  assert.equal(reconcileBilling(current, snapshot("unpaid", 9)).status, "unchanged");
  assert.deepEqual(subscriptionBeneficiaries(current, now), []);
  current = reconcileBilling(current, snapshot("active", 11)).state;
  assert.deepEqual(subscriptionBeneficiaries(current, now), []);
});

await test("expiry and final cancellation are independent of assignment and permit missing canceled periods", () => {
  const individual = state("individual");
  assert.deepEqual(subscriptionBeneficiaries(individual, 5_000_000), []);
  const canceled = subscriptionSnapshotSchema.parse({
    ...snapshot("canceled", 1, 1),
    currentPeriodEnd: null,
  });
  assert.deepEqual(
    subscriptionBeneficiaries(reconcileBilling(individual, canceled).state, now),
    [],
  );
  assert.throws(() => subscriptionSnapshotSchema.parse({ ...canceled, status: "active" }));
});

await test("final cancellation is terminal even when a later stale checkout observation arrives", () => {
  const canceled = reconcileBilling(state("individual"), snapshot("canceled", 2, 1)).state;
  const result = reconcileBilling(canceled, {
    ...snapshot("active", 3, 1),
    event: { ...snapshot("active", 3, 1).event, kind: "checkout" },
  });
  assert.equal(result.status, "unchanged");
  assert.deepEqual(subscriptionBeneficiaries(result.state, now), []);
});

await test("generated command histories agree with an independent assignment and billing model", () => {
  for (let seed = 1; seed <= 80; seed++) {
    let current = state();
    const assigned = new Set<string>();
    let eligible = true;
    let random = seed;
    for (let step = 1; step <= 50; step++) {
      random = (random * 1664525 + 1013904223) >>> 0;
      const command = random % 4;
      const userId = `member-${random % 5}`;
      if (command === 0) {
        current = assignSubscriptionSeat(current, "owner", userId, now).state;
        if (eligible && assigned.size < 3) assigned.add(userId);
      } else if (command === 1) {
        current = removeSubscriptionSeat(current, "owner", userId).state;
        assigned.delete(userId);
      } else {
        eligible = command === 2;
        current = reconcileBilling(current, snapshot(eligible ? "active" : "unpaid", step)).state;
      }
      assert.deepEqual(
        new Set(subscriptionBeneficiaries(current, now)),
        eligible ? assigned : new Set(),
      );
      assert.deepEqual(
        new Set(current.assignments.map((assignment) => assignment.userId)),
        assigned,
      );
    }
  }
});

function teamWith(userIds: string[], seats = 3) {
  let current = { ...state(), seats };
  for (const userId of userIds)
    current = assignSubscriptionSeat(current, "owner", userId, now).state;
  return current;
}

await test("only an over-capacity roster can be confirmed", () => {
  const current = teamWith(["owner", "a", "b"]);
  assert.equal(
    prepareSubscriptionReduction(current, "owner", 3, ["owner", "a"], now).status,
    "invalid-selection",
  );
  // The bug this guards: a plan at the current quantity fired on the next renewal.
  assert.deepEqual(
    subscriptionBeneficiaries(reconcileBilling(current, snapshot("active", 1, 3)).state, now),
    ["owner", "a", "b"],
  );
  const reviewed = reconcileBilling(current, snapshot("active", 1, 2)).state;
  const resolved = prepareSubscriptionReduction(reviewed, "owner", 2, ["owner", "a"], now);
  assert.equal(resolved.status, "prepared");
  assert.deepEqual(subscriptionBeneficiaries(resolved.state, now), ["owner", "a"]);
});

await test("invite availability and the seat writer agree in every state", () => {
  const later = now + 1000;
  const states = [
    teamWith(["owner"]),
    teamWith(["owner", "a", "b"]),
    reconcileBilling(teamWith(["owner", "a", "b"]), snapshot("active", 1, 2)).state,
    prepareSubscriptionReduction(teamWith(["owner", "a"], 4), "owner", 2, ["owner"], now).state,
    prepareSubscriptionReduction(teamWith(["owner", "a"], 4), "owner", 3, ["owner"], now).state,
    reconcileBilling(teamWith(["owner"]), snapshot("unpaid", 1)).state,
    state("individual"),
  ];
  for (const candidate of states) {
    const available = subscriptionAvailableSeats(candidate, later);
    const attempt = assignSubscriptionSeat(candidate, "owner", "newcomer", later).status;
    assert.equal(attempt === "assigned", available > 0, JSON.stringify({ available, attempt }));
  }
  // Advance selections have no effect on available seats.
  assert.equal(subscriptionAvailableSeats(states[3] ?? state(), later), 2);
});

await test("a one-seat purchase whose paid quantity rises becomes a team, and never turns back", () => {
  const promoted = reconcileBilling(state("individual"), snapshot("active", 1, 3)).state;
  assert.equal(promoted.kind, "team");
  assert.deepEqual(
    promoted.assignments.map((assignment) => assignment.userId),
    ["owner"],
  );
  assert.equal(subscriptionAvailableSeats(promoted, now), 2);
  assert.equal(assignSubscriptionSeat(promoted, "owner", "a", now).status, "assigned");
  const lowered = reconcileBilling(promoted, snapshot("active", 2, 1)).state;
  assert.equal(lowered.kind, "team");
  // One paid seat at quantity one stays individual.
  assert.equal(
    reconcileBilling(state("individual"), snapshot("active", 1, 1)).state.kind,
    "individual",
  );
});

const legacyGrant = (userId: string, deleted = false, status = "active") => ({
  userId,
  createdAt: new Date(2000),
  deletedAt: deleted ? new Date(3000) : null,
  expiresAt: new Date(9_000_000_000),
  metadata: { status },
});

await test("duplicate legacy grants give the same roster version in either query order", () => {
  const grants = [
    legacyGrant("owner"),
    { ...legacyGrant("a", true), createdAt: new Date(1000) },
    legacyGrant("a"),
    legacyGrant("b"),
    { ...legacyGrant("a"), createdAt: new Date(4000) },
  ];
  const row = {
    fields: { ownerId: "owner", seats: 2 },
    rowStatus: "active",
    rowCreatedAt: new Date(1000),
    merchantOwnerId: null,
  };
  const page = adoptLegacySubscriptionState({ ...row, grants });
  const locked = adoptLegacySubscriptionState({ ...row, grants: grants.toReversed() });
  assert.equal(rosterVersion(page), rosterVersion(locked));
  assert.equal(locked.assignments.length, 3);
  assert.equal(locked.assignments.find((member) => member.userId === "a")?.assignedAt, 2000);
});

await test("legacy rows: the invite page and the seat writer agree on availability", () => {
  const created = new Date(1000);
  const grant = legacyGrant;
  const cases = [
    // A team row with no grants has no known period: the writer offers nothing,
    // so the page must not offer three seats (round-4 item 2.2).
    { fields: { ownerId: "owner", seats: 3 }, grants: [] },
    { fields: { ownerId: "owner", seats: 3 }, grants: [grant("owner")] },
    { fields: { ownerId: "owner", seats: 2 }, grants: [grant("owner"), grant("a")] },
    { fields: { ownerId: "owner", seats: 3 }, grants: [grant("owner"), grant("a", true)] },
    {
      fields: { ownerId: "owner", seats: 3 },
      grants: [grant("owner", true, "unpaid"), grant("a", true, "unpaid")],
    },
    {
      fields: { ownerId: "owner", seats: 1, membershipKind: "individual" },
      grants: [grant("owner")],
    },
    { fields: { seats: 3 }, grants: [grant("owner")] },
  ];
  for (const { fields, grants } of cases) {
    const available = rowAvailableSeats({
      fields,
      rowStatus: "active",
      rowCreatedAt: created,
      grants,
      now,
    });
    let writer = "not-found";
    try {
      const adopted = adoptLegacySubscriptionState({
        fields,
        merchantOwnerId: null,
        rowStatus: "active",
        rowCreatedAt: created,
        grants,
      });
      writer = assignSubscriptionSeat(adopted, "owner", "newcomer", now).status;
    } catch {
      writer = "not-found";
    }
    assert.equal(
      writer === "assigned",
      available > 0,
      JSON.stringify({ fields, available, writer }),
    );
  }
  assert.equal(
    rowAvailableSeats({
      fields: { ownerId: "owner", seats: 3 },
      rowStatus: "active",
      rowCreatedAt: created,
      grants: [grant("owner")],
      now,
    }),
    2,
  );
});

type ReferenceModel = {
  seats: number;
  status: SubscriptionSnapshot["status"];
  periodEnd: number;
  assigned: Map<string, number>;
};
const referenceGrants = (status: string) =>
  status === "active" || status === "past_due" || status === "trialing";
await test("generated histories with reviews, seat changes, renewals and cancellation match a reference model", () => {
  type Model = ReferenceModel;
  const statuses = ["active", "active", "active", "past_due", "unpaid"] as const;
  const grants = referenceGrants;

  let commands = 0;
  for (let seed = 1; seed <= 120; seed++) {
    let random = seed;
    const next = (n: number) => {
      random = (random * 1664525 + 1013904223) >>> 0;
      return random % n;
    };
    let current: SubscriptionState = {
      ...state(),
      currentPeriodEnd: 10_000,
      assignments: [{ userId: "owner", assignedAt: 1 }],
    };
    const model: Model = {
      seats: 3,
      status: "active",
      periodEnd: 10_000,
      assigned: new Map([["owner", 1]]),
    };
    for (let step = 1; step <= 60; step++) {
      const at = now + step * 10;
      const userId = `member-${next(6)}`;
      const command = next(20);
      commands++;
      if (command < 6) {
        // Assign.
        const result = assignSubscriptionSeat(current, "owner", userId, at);
        current = result.state;
        const live = model.status !== "canceled" && grants(model.status);
        const room = model.seats - model.assigned.size;
        if (live && !model.assigned.has(userId) && room > 0) model.assigned.set(userId, at);
      } else if (command < 9) {
        // Remove; the owner always keeps their seat.
        current = removeSubscriptionSeat(current, "owner", userId).state;
        if (userId !== "owner") model.assigned.delete(userId);
      } else if (command < 12) {
        // Plan a reduction (or resolve a capacity review) keeping the owner and maybe one member.
        const seats = 1 + next(model.seats);
        const retained = [
          "owner",
          ...[...model.assigned.keys()].filter((id) => id !== "owner" && next(2) === 0),
        ].slice(0, seats);
        const result = prepareSubscriptionReduction(current, "owner", seats, retained, at);
        current = result.state;
        const review =
          grants(model.status) && model.assigned.size > model.seats && seats === model.seats;
        if (review) {
          for (const id of model.assigned.keys())
            if (!retained.includes(id)) model.assigned.delete(id);
        } else assert.equal(result.status, "invalid-selection");
      } else {
        // A billing observation: maybe a seat change, a renewal into the next period,
        // a status change, or (rarely) final cancellation.
        const seats = next(3) === 0 ? 1 + next(5) : model.seats;
        const renewed = next(3) === 0;
        const periodEnd = renewed ? model.periodEnd + 1000 : model.periodEnd;
        const status = next(25) === 0 ? "canceled" : (statuses[next(statuses.length)] ?? "active");
        const observed: SubscriptionSnapshot = {
          stripeSubscriptionId: "synthetic-subscription",
          status,
          seats,
          currentPeriodEnd: periodEnd,
          event: {
            id: `evt-${seed}-${step}`,
            createdAt: step,
            observedAt: step,
            kind: "subscription_update",
          },
        };
        current = reconcileBilling(current, observed).state;
        if (model.status !== "canceled" || status === "canceled") {
          model.seats = seats;
          model.status = status;
          model.periodEnd = periodEnd;
        }
      }
      // Over capacity keeps the roster's grants; only the paid-through rule decides.
      const expected =
        (model.status === "active" || model.status === "past_due") && model.periodEnd * 1000 > at
          ? new Set(model.assigned.keys())
          : new Set();
      const context = JSON.stringify({ seed, step, command });
      assert.deepEqual(new Set(subscriptionBeneficiaries(current, at)), expected, context);
      assert.deepEqual(
        new Set(current.assignments.map((assignment) => assignment.userId)),
        new Set(model.assigned.keys()),
        context,
      );
      assert.equal(current.reduction, null, context);
      assert.equal(current.seats, model.seats, context);
      // The page's availability and the writer always agree.
      const available = subscriptionAvailableSeats(current, at);
      const probe = assignSubscriptionSeat(current, "owner", "probe", at).status;
      assert.equal(probe === "assigned", available > 0, context);
      // An invite is "open" exactly when the writer would assign.
      assert.equal(subscriptionInviteState(current, at) === "open", available > 0, context);
    }
  }
  assert.ok(commands >= 7000);
});

await test("invites say paused for a team waiting on billing or capacity review, not claimed", () => {
  const later = now + 1000;
  const full = teamWith(["owner", "a", "b"]);
  assert.equal(subscriptionInviteState(teamWith(["owner"]), later), "open");
  assert.equal(subscriptionInviteState(full, later), "full");
  const reviewing = reconcileBilling(full, snapshot("active", 1, 2)).state;
  assert.equal(subscriptionInviteState(reviewing, later), "paused");
  for (const status of ["unpaid", "paused", "incomplete"] as const)
    assert.equal(
      subscriptionInviteState(
        reconcileBilling(teamWith(["owner"]), snapshot(status, 1)).state,
        later,
      ),
      "paused",
      status,
    );
  assert.equal(
    subscriptionInviteState(
      reconcileBilling(teamWith(["owner"]), snapshot("canceled", 1)).state,
      later,
    ),
    "closed",
  );
  assert.equal(subscriptionInviteState(state("individual"), later), "closed");
});

await test("legacy rosters of 101-200 users are a data error, never a ZodError; pages offer nothing", async () => {
  const { SubscriptionDataError } = await import("../apps/web/src/subscriptions/alerts");
  const { rowInviteState } = await import("../apps/web/src/subscriptions/legacy-adoption");
  const grants = Array.from({ length: 150 }, (_, index) => legacyGrant(`user-${index}`));
  const row = {
    fields: { ownerId: "user-0", seats: 100 },
    rowStatus: "active",
    rowCreatedAt: new Date(1000),
    grants,
  };
  assert.throws(
    () => adoptLegacySubscriptionState({ ...row, merchantOwnerId: null }),
    (error: unknown) =>
      error instanceof SubscriptionDataError && error.code === "roster-budget-exceeded",
  );
  assert.equal(rowAvailableSeats({ ...row, now }), 0);
  assert.equal(rowInviteState({ ...row, now }), "closed");
});

await test("a main-era bulk:false row raised to 3 seats keeps its members, in commands and reconcile", () => {
  // Main wrote no lifecycle fields for a one-seat purchase; the members came later.
  const grants = [legacyGrant("owner"), legacyGrant("member-a"), legacyGrant("member-b")];
  const base = {
    fields: {},
    merchantOwnerId: "owner",
    rowStatus: "active",
    rowCreatedAt: new Date(1000),
    grants,
  };
  const raised: SubscriptionSnapshot = {
    ...snapshot("active", 10, 3),
    initialKind: "individual",
  };
  const reconciled = adoptLegacySubscriptionState({ ...base, initialSnapshot: raised });
  const commanded = adoptLegacySubscriptionState(base);
  for (const adopted of [reconciled, commanded]) {
    assert.equal(adopted.kind, "team");
    assert.deepEqual(adopted.assignments.map((assignment) => assignment.userId).toSorted(), [
      "member-a",
      "member-b",
      "owner",
    ]);
  }
  // The renewal then keeps all three as beneficiaries.
  assert.deepEqual(
    subscriptionBeneficiaries(reconcileBilling(reconciled, raised).state, now).toSorted(),
    ["member-a", "member-b", "owner"],
  );
  // A true one-seat purchase with no members stays individual.
  const solo = adoptLegacySubscriptionState({
    ...base,
    grants: [legacyGrant("owner")],
    initialSnapshot: { ...snapshot("active", 10, 1), initialKind: "individual" },
  });
  assert.equal(solo.kind, "individual");
});

await test("team grace advances through reminders once and never overrides paid access", async () => {
  const { graceDeadline, gracePhase, isGracePhase, trackGrace, DAY } =
    await import("../apps/web/src/subscriptions/team-grace");
  const over = trackGrace(
    { ...teamWith(["a", "b", "c"]), seats: 2, currentPeriodEnd: now / 1000 + (10 * DAY) / 1000 },
    now,
  );
  const deadline = graceDeadline(now);
  assert.equal(over.grace?.startedAt, now);
  for (const day of [0, 3, 6] as const) {
    const at = now + day * DAY;
    assert.deepEqual({ ...gracePhase(over, at) }, { _tag: "Remind", day, deadline });
    assert.ok(
      isGracePhase("Waiting")(
        gracePhase({ ...over, grace: { startedAt: now, notified: day } }, at),
      ),
    );
  }
  assert.ok(
    isGracePhase("Waiting")(
      gracePhase({ ...over, grace: { startedAt: now, notified: 6 } }, deadline - 1),
    ),
  );
  assert.ok(isGracePhase("Enforce")(gracePhase(over, deadline)));
  assert.ok(isGracePhase("Waiting")(gracePhase(over, now + 10 * DAY)));
  assert.ok(isGracePhase("Waiting")(gracePhase({ ...over, status: "unpaid" }, deadline)));
  assert.equal(trackGrace({ ...over, seats: 3 }, now + DAY).grace, undefined);
});

await test("activity protects only seated owners, then recency, tenure and stable ties", async () => {
  const { retainedByActivity } = await import("../apps/web/src/subscriptions/team-grace");
  const activity = new Map([
    ["a", 10],
    ["b", 11],
  ]);
  const team = { ...teamWith(["c", "a", "b", "owner"], 4), seats: 2 };
  assert.deepEqual(retainedByActivity(team, activity), ["owner", "b"]);
  const unseated = { ...team, ownerId: "billing" };
  assert.deepEqual(retainedByActivity(unseated, activity), ["b", "a"]);
  const ties = unseated.assignments.map((a) => (a.userId === "c" ? { ...a, assignedAt: 1 } : a));
  for (const assignments of [ties, ties.toReversed()]) {
    assert.deepEqual(retainedByActivity({ ...unseated, assignments }, new Map()), ["c", "a"]);
  }
});

await test("the Effect worker verifies billing before reminders and before removals", async () => {
  const { Effect } = await import("effect");
  const { TeamGrace, BillingUnavailable, reviewTeam, DAY } =
    await import("../apps/web/src/subscriptions/team-grace");
  const start = Date.now();
  const current = {
    ...teamWith(["a", "b", "c"]),
    seats: 2,
    currentPeriodEnd: Math.floor(start / 1000) + 86400,
  };
  const calls: string[] = [];
  const run = (age: number, verified: boolean) =>
    Effect.runPromiseExit(
      Effect.provideService(
        reviewTeam({ ...current, grace: { startedAt: start - age, notified: -1 } }),
        TeamGrace,
        {
          verify: Effect.gen(function* () {
            calls.push("read");
            if (!verified) return yield* new BillingUnavailable();
            return "fresh";
          }),
          remind: (revision, day) =>
            Effect.sync(() => {
              calls.push(revision + " reminder " + day);
            }),
          enforce: (revision) =>
            Effect.sync(() => {
              calls.push(revision + " enforce");
            }),
        },
      ),
    );
  await run(3 * DAY, true);
  await run(9 * DAY, false);
  await run(9 * DAY, true);
  assert.deepEqual(calls, ["read", "fresh reminder 3", "read", "read", "fresh enforce"]);
});

await test("the seventh Pacific calendar day ends at 11:59 PM across both clock changes", async () => {
  const { graceDeadline } = await import("../apps/web/src/subscriptions/team-grace");
  for (const [start, cutoff] of [
    ["2027-01-01T18:27:54.647Z", "2027-01-09T07:59:00.000Z"],
    ["2027-03-08T06:30:00Z", "2027-03-15T06:59:00.000Z"],
    ["2027-11-01T06:30:00Z", "2027-11-08T07:59:00.000Z"],
  ] as const)
    assert.equal(new Date(graceDeadline(Date.parse(start))).toISOString(), cutoff);
});

await test("the team reminder uses separate paragraphs, a team link and signature in both formats", async () => {
  const { teamGraceEmail } = await import("../apps/web/src/subscriptions/team-grace-email");
  const { subject, text, html } = teamGraceEmail(
    { ...teamWith(["a", "b", "c", "d", "e"], 5), seats: 3 },
    Date.parse("2027-01-09T07:59:00Z"),
    new URL("http://localhost:3008/team"),
  );
  assert.equal(subject, "Choose who keeps team access to egghead");
  const paragraphs = [
    "hey there,",
    "Choose who keeps access by Fri, Jan 8, 2027 at 11:59 PM PT. Your team has 5 members and 3 paid seats.",
    "Otherwise, members with no completed lessons since joining lose access first, followed by those whose last completion was longest ago.",
    "A seated owner keeps access. You can also add seats.",
  ];
  assert.deepEqual(text.split("\n\n"), [
    ...paragraphs,
    "Manage team seats: http://localhost:3008/team",
    "- egghead",
  ]);
  assert.deepEqual(
    html.split("\n"),
    [...paragraphs, '<a href="http://localhost:3008/team">Manage team seats</a>', "- egghead"].map(
      (line) => `<p>${line}</p>`,
    ),
  );
});

await test("the team reminder greets the owner by first name and escapes HTML", async () => {
  const { teamGraceEmail } = await import("../apps/web/src/subscriptions/team-grace-email");
  const render = (name: string | null) =>
    teamGraceEmail(state(), now, new URL("http://localhost:3008/team"), name);
  for (const name of [null, "  "]) assert.ok(render(name).text.startsWith("hey there,\n\n"));
  assert.ok(render("  Alex  Smith ").html.startsWith("<p>hey Alex,</p>"));
  const escaped = render("A&B<test>");
  assert.ok(escaped.text.startsWith("hey A&B<test>,"));
  assert.ok(escaped.html.startsWith("<p>hey A&amp;B&lt;test&gt;,</p>"));
});

await test("only the final reminder uses urgent copy and it follows Pacific midnight", async () => {
  const { teamGraceEmail } = await import("../apps/web/src/subscriptions/team-grace-email");
  const render = (day: 3 | 6, at: string) =>
    teamGraceEmail(
      state(),
      Date.parse("2027-01-09T07:59:00Z"),
      new URL("http://localhost:3008/team"),
      "Zac Jones",
      day,
      Date.parse(at),
    );
  const early = render(3, "2027-01-04T18:27:54Z");
  assert.equal(early.subject, "Choose who keeps team access to egghead");
  assert.ok(early.text.startsWith("hey Zac,\n\nChoose who keeps access by"));
  const final = render(6, "2027-01-08T07:59:59Z");
  assert.equal(final.subject, "Final reminder: Choose who keeps team access to egghead");
  const opening =
    "You have until tomorrow to choose who keeps access. The deadline is Fri, Jan 8, 2027 at 11:59 PM PT.";
  assert.ok(final.text.startsWith("hey Zac,\n\n" + opening));
  assert.ok(final.html.includes("<p>" + opening));
  const late = render(6, "2027-01-08T08:00:00Z");
  assert.ok(late.text.includes("Today is the last day to choose who keeps access."));
  assert.ok(!late.html.includes("tomorrow"));
});
