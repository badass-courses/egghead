import assert from "node:assert/strict";
import { test } from "node:test";
import { publicReceipt, resolveHolds, mergePlans, type StripeEvidence } from "./erasure-cb-model";
import { temporalEvidence } from "./erasure-cb-evidence";
import { preAxiomHold, preAxiomCoverageBlockers } from "./erasure-cb-preaxiom";
import { fixture, planFixture, subscriptionStatusCases } from "./erasure-cb-preaxiom.fixtures";
import { readStripe, createGuestLedger, guestLedgerDiagnostics } from "./erasure-cb-stripe";
import { sequence } from "./erasure-cb-sequence";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
const key = "synthetic-pre-axiom-key";

async function r4Batch() {
  const target = await fixture(),
    peer = await fixture();
  const peerEmail = "r4-peer@example.invalid";
  peer.hmac = await suppressionHmac(peerEmail, key);
  const user = peer.snapshot["egghead_User"]?.[0],
    tombstone = peer.snapshot["egghead_ErasureSuppression"]?.[0];
  assert.ok(user && tombstone);
  Object.assign(user, {
    id: "peer",
    email: peerEmail,
    legacyRailsUserId: "18",
    fields: '{"legacyRailsUserId":"18"}',
  });
  tombstone["hmac"] = peer.hmac;
  peer.facts.resolvedRailsUserId = "18";
  for (const binding of peer.facts.preAxiomBindings ?? []) binding.railsUserId = "18";
  // Distinct own-login bindings can share the Rails account's Stripe customer.
  // A real open dispute on that customer affects both, without a fake blocker.
  target.facts.customerIds = ["cus_shared"];
  peer.facts.customerIds = ["cus_shared"];
  return {
    inputs: [target, peer] as const,
    identities: [
      {
        id: "synthetic",
        hmac: target.hmac,
        emails: ["preaxiom@example.invalid"],
        customerIds: ["cus_shared"],
        rails: target.facts,
      },
      {
        id: "peer",
        hmac: peer.hmac,
        emails: [peerEmail],
        customerIds: ["cus_shared"],
        rails: peer.facts,
      },
    ],
  };
}

async function r4Plan(batch: Awaited<ReturnType<typeof r4Batch>>, stripe: StripeEvidence) {
  const pieces = await Promise.all(
    batch.inputs.map(async (input) => {
      input.stripe = stripe;
      return planFixture(input);
    }),
  );
  const merged = mergePlans(pieces);
  return resolveHolds({
    candidates: merged.candidates,
    blockers: [
      ...merged.blockers,
      ...preAxiomCoverageBlockers({
        rails: new Map(batch.identities.map((identity) => [identity.hmac, identity.rails])),
        matches: new Map(
          batch.identities.map((identity) => [
            identity.id,
            { hmac: identity.hmac, rawEmails: identity.emails },
          ]),
        ),
        stripe,
        incompleteReads: 0,
      }),
    ],
  });
}

void test("preaxiom r4 dispute pagination and read failures hold the affected batch", async (t) => {
  await sequence(["page-two", "unknown-owner", "timeout", "page-budget"] as const, async (mode) => {
    await t.test(mode, async () => {
      const batch = await r4Batch();
      let disputePages = 0;
      const stripe = await readStripe({
        key: "synthetic-stripe-key",
        hmacKey: key,
        identities: batch.identities,
        asOf: Date.parse("2026-12-10T18:00:00Z"),
        onFault: () => {},
        http: async (raw, init) => {
          assert.equal(init?.method, "GET");
          assert.ok(init?.signal instanceof AbortSignal);
          const url = new URL(raw instanceof Request ? raw.url : raw);
          if (url.pathname !== "/v1/disputes") return Response.json({ data: [], has_more: false });
          assert.equal(
            url.searchParams.has("created[gte]"),
            false,
            "disputes have no historical cutoff",
          );
          disputePages++;
          if (mode === "timeout")
            throw new DOMException("synthetic dispute timeout", "TimeoutError");
          if (mode === "page-budget") {
            assert.equal(
              url.searchParams.get("starting_after"),
              disputePages === 1 ? null : `dp_${disputePages - 1}`,
            );
            return Response.json({
              data: [{ id: `dp_${disputePages}`, status: "won", charge: "ch_closed" }],
              has_more: true,
            });
          }
          if (mode === "page-two" && disputePages === 1)
            return Response.json({
              data: [{ id: "dp_closed", status: "won", charge: "ch_closed" }],
              has_more: true,
            });
          if (mode === "page-two")
            assert.equal(url.searchParams.get("starting_after"), "dp_closed");
          return Response.json({
            data: [
              {
                id: "dp_open",
                status: "needs_response",
                charge: {
                  id: "ch_open",
                  created: 1,
                  paid: true,
                  refunded: false,
                  customer: mode === "unknown-owner" ? null : "cus_shared",
                },
              },
            ],
            has_more: false,
          });
        },
      });
      const plan = await r4Plan(batch, stripe),
        receipt = publicReceipt({ plan, key, source: "fixture", schema: "fixture", asOf: 0 });
      const reason = mode === "page-two" ? "paid" : "stripe_unknown";
      assert.equal(plan.candidates.length, 2);
      assert.ok(
        plan.candidates.every(
          (candidate) => candidate.group !== "delete" && candidate.holdReason === reason,
        ),
      );
      assert.equal(receipt.groups.delete, 0);
      assert.deepEqual(receipt.holdReasons, { [reason]: 2 });
      if (mode === "page-two") {
        assert.equal(disputePages, 2);
        assert.ok(
          [...stripe.values()].every((value) => value.openDisputes === 1 && value.complete),
        );
      } else {
        assert.deepEqual(plan.blockers, ["PRE_AXIOM_PARTIAL_READ"]);
        assert.ok(
          plan.candidates.every((candidate) =>
            candidate.blockers.includes("PRE_AXIOM_PARTIAL_READ"),
          ),
        );
        assert.ok(
          [...stripe.values()].every(
            (value) =>
              value.complete === false && value.coverageGaps?.includes("STRIPE_DISPUTES_UNKNOWN"),
          ),
        );
      }
      if (mode === "page-budget")
        assert.equal(disputePages, 100, "budget fails before GET101, not on a malformed cursor");
      console.log(
        JSON.stringify({
          event: "preaxiom_r4_dispute_probe",
          mode,
          disputePages,
          heldUsers: plan.candidates.length,
          deletedUsers: receipt.groups.delete,
          batchBlockers: plan.blockers,
          holdReasons: receipt.holdReasons,
        }),
      );
    });
  });
});

void test("preaxiom r4 Stripe failures survive later successful GETs and refresh", async (t) => {
  await t.test("unresolved direct GET then successful GET in the same read", async () => {
    const batch = await r4Batch(),
      calls: string[] = [];
    const stripe = await readStripe({
      key: "synthetic-stripe-key",
      hmacKey: key,
      identities: batch.identities.map((identity) => ({
        ...identity,
        ...(identity.id === "synthetic"
          ? { subscriptionIds: ["sub_missing", "sub_recovered"] }
          : {}),
      })),
      asOf: Date.parse("2026-12-10T18:00:00Z"),
      onFault: () => {},
      http: async (raw, init) => {
        assert.equal(init?.method, "GET");
        const url = new URL(raw instanceof Request ? raw.url : raw);
        calls.push(url.pathname);
        if (url.pathname === "/v1/subscriptions/sub_missing")
          return Response.json({}, { status: 404 });
        if (url.pathname === "/v1/subscriptions/sub_recovered")
          return Response.json({
            id: "sub_recovered",
            created: 1,
            status: "canceled",
            customer: "cus_recovered",
          });
        return Response.json({ data: [], has_more: false });
      },
    });
    assert.ok(
      calls.indexOf("/v1/subscriptions/sub_recovered") >
        calls.indexOf("/v1/subscriptions/sub_missing"),
    );
    assert.equal(stripe.get("synthetic")?.complete, false);
    assert.ok(stripe.get("synthetic")?.coverageGaps?.includes("STRIPE_ID_UNRESOLVED"));
    assert.equal(stripe.get("peer")?.complete, true, "the clean peer's own reads succeeded");
    const plan = await r4Plan(batch, stripe);
    assert.deepEqual(plan.blockers, ["PRE_AXIOM_PARTIAL_READ"]);
    assert.ok(
      plan.candidates.every(
        (candidate) =>
          candidate.group !== "delete" && candidate.blockers.includes("PRE_AXIOM_PARTIAL_READ"),
      ),
    );
    console.log(
      JSON.stringify({
        event: "preaxiom_r4_sticky_get",
        earlierFailure: 404,
        laterSuccess: 200,
        heldUsers: plan.candidates.length,
        deletedUsers: 0,
      }),
    );
  });
  await t.test(
    "failed guest scan cannot be washed away by a later successful refresh",
    async () => {
      const batch = await r4Batch(),
        guestLedger = createGuestLedger();
      let guestReads = 0,
        successfulReads = 0;
      const waits: number[] = [];
      const http: typeof fetch = async (raw, init) => {
        assert.equal(init?.method, "GET");
        const url = new URL(raw instanceof Request ? raw.url : raw);
        if (url.pathname === "/v1/charges" && !url.searchParams.has("customer")) {
          guestReads++;
          throw new DOMException("synthetic guest timeout", "TimeoutError");
        }
        successfulReads++;
        return Response.json({ data: [], has_more: false });
      };
      const input = {
        key: "synthetic-stripe-key",
        hmacKey: key,
        identities: batch.identities,
        asOf: Date.parse("2026-12-10T18:00:00Z"),
        onFault: () => {},
        guestLedger,
        http,
        wait: async (ms: number) => {
          waits.push(ms);
        },
      };
      const first = await readStripe(input),
        before = successfulReads;
      assert.ok(first.get("synthetic")?.coverageGaps?.includes("GUEST_CHARGES_UNCHECKED"));
      const refreshed = await readStripe(input);
      assert.ok(successfulReads > before);
      assert.equal(guestReads, 4, "four bounded attempts, never a scan restart on refresh");
      assert.deepEqual(waits, [250, 500, 1000]);
      assert.equal(guestLedger.state.kind, "unavailable");
      const diagnostics = guestLedgerDiagnostics(guestLedger);
      assert.equal(diagnostics.guestFailure?.code, "timeout");
      assert.equal(diagnostics.guestFailure?.pagesRead, 0);
      assert.equal(diagnostics.unattributedPaidGuestCharges, null);
      assert.equal(diagnostics.guestFullScans, 1);
      assert.equal(diagnostics.guestDeltaScans, 0);
      assert.ok(
        [...refreshed.values()].every((value) =>
          value.coverageGaps?.includes("GUEST_CHARGES_UNCHECKED"),
        ),
      );
      const plan = await r4Plan(batch, refreshed);
      assert.deepEqual(plan.blockers, ["PRE_AXIOM_PARTIAL_READ"]);
      assert.ok(plan.candidates.every((candidate) => candidate.group !== "delete"));
      console.log(
        JSON.stringify({
          event: "preaxiom_r4_sticky_refresh",
          guestReads,
          successfulLaterReads: successfulReads - before,
          heldUsers: plan.candidates.length,
          deletedUsers: 0,
        }),
      );
    },
  );
});

void test("clockless own-login binding admits only the existing delete scope", async () => {
  const input = await fixture();
  input.snapshot["egghead_ResourceProgress"] = [
    {
      userId: "synthetic",
      resourceId: "imported",
      fields: JSON.stringify({ source: "rails_progress_import" }),
    },
  ];
  const plan = await planFixture(input);
  assert.equal(plan.candidates[0]?.group, "delete");
  assert.equal(plan.candidates[0]?.authoritySource, "pre-axiom-binding");
  assert.deepEqual(plan.candidates[0]?.blockers, []);
  assert.ok(
    plan.candidates[0]?.changes.every((change) => change.table !== "egghead_ErasureSuppression"),
  );
  const receipt = publicReceipt({
    plan,
    key,
    source: "synthetic",
    schema: "synthetic",
    asOf: Date.parse("2026-12-10T18:00:00Z"),
  });
  assert.deepEqual(receipt.authoritySources, { "pre-axiom-binding": 1 });
  assert.deepEqual(receipt.holdReasons, {});
});

void test("each four-condition violation yields exactly one named hold without a clock", async () => {
  const cases: [string, (input: Awaited<ReturnType<typeof fixture>>) => void][] = [
    [
      "binding_unclear",
      (input) => {
        delete input.snapshot["egghead_User"]?.[0]?.["legacyRailsUserId"];
      },
    ],
    [
      "binding_unclear",
      (input) => {
        const user = input.snapshot["egghead_User"]?.[0];
        if (user) user["fields"] = '{"legacyRailsUserId":"18"}';
      },
    ],
    [
      "binding_unclear",
      (input) => {
        const binding = input.facts.preAxiomBindings?.[0];
        if (binding) binding.optOutSource = "contact";
      },
    ],
    [
      "binding_unclear",
      (input) => {
        const binding = input.facts.preAxiomBindings?.[0];
        if (binding) binding.namesClear = false;
      },
    ],
    [
      "binding_unclear",
      (input) => {
        const binding = input.facts.preAxiomBindings?.[0];
        if (binding) binding.scrambled = false;
      },
    ],
    [
      "binding_unclear",
      (input) => {
        const binding = input.facts.preAxiomBindings?.[0];
        if (binding) binding.canContact = true;
      },
    ],
    [
      "returned",
      (input) => {
        const binding = input.facts.preAxiomBindings?.[0];
        if (binding) binding.otherLiveUsers = 1;
      },
    ],
    ...[
      "Session",
      "Account",
      "VerificationToken",
      "Purchase",
      "MerchantCharge",
      "PersonalAccessToken",
      "DeviceAccessToken",
      "DeviceVerification",
      "UserRole",
      "UserPermission",
      "LessonProgress",
      "ResourceProgress",
    ].map((table): [string, (input: Awaited<ReturnType<typeof fixture>>) => void] => [
      `cb_activity:${table}`,
      (input) => {
        input.snapshot[`egghead_${table}`] = [
          {
            id: `synthetic-${table}`,
            userId: "synthetic",
            createdAt: "1900-01-01T00:00:00Z",
            fields: '{"source":"native"}',
          },
        ];
      },
    ]),
    [
      "cb_activity:Entitlement",
      (input) => {
        input.snapshot["egghead_Entitlement"] = [
          { id: "grant", userId: "synthetic", sourceType: "stripe_subscription" },
        ];
      },
    ],
    [
      "authored",
      (input) => {
        input.snapshot["egghead_Comment"] = [
          { id: "comment", userId: "synthetic", text: "synthetic" },
        ];
      },
    ],
    [
      "authored",
      (input) => {
        input.snapshot["egghead_ContentResource"] = [{ id: "content", createdById: "synthetic" }];
      },
    ],
    [
      "authored",
      (input) => {
        input.snapshot["egghead_Organization"] = [
          { id: "org", personalOrganizationUserId: "synthetic" },
        ];
      },
    ],
    [
      "cb_activity:OrganizationMembership",
      (input) => {
        input.snapshot["egghead_OrganizationMembership"] = [
          { id: "member", userId: "synthetic", organizationId: "org" },
        ];
        input.snapshot["egghead_Organization"] = [
          { id: "org", personalOrganizationUserId: "another" },
        ];
      },
    ],
    [
      "paid",
      (input) => {
        input.stripe.set("synthetic", { live: 1, latest: 0, complete: true, openDisputes: 0 });
      },
    ],
    [
      "paid",
      (input) => {
        input.stripe.set("synthetic", { live: 0, latest: 0, complete: true, openDisputes: 1 });
      },
    ],
    [
      "paid",
      (input) => {
        input.facts.preAxiomLiveSubscriptions = 1;
      },
    ],
    [
      "stripe_unknown",
      (input) => {
        delete input.facts.preAxiomLiveSubscriptions;
      },
    ],
    [
      "stripe_unknown",
      (input) => {
        input.stripe.clear();
      },
    ],
    [
      "stripe_unknown",
      (input) => {
        input.stripe.set("synthetic", { live: 0, latest: 0, complete: false });
      },
    ],
  ];
  await sequence(cases, async ([reason, alter]) => {
    const input = await fixture();
    alter(input);
    const plan = await planFixture(input);
    assert.equal(plan.candidates[0]?.group, "erasure-time-unknown", reason);
    assert.equal(plan.candidates[0]?.holdReason, reason);
    const receipt = publicReceipt({ plan, key, source: "fixture", schema: "fixture", asOf: 0 });
    assert.deepEqual(receipt.holdReasons, { [reason]: 1 });
  });
});

void test("known Axiom and custody precedence; unresolved sources or binding disagreement never fall back", async () => {
  await sequence(
    ["axiom-completed-deletion-start", "custody-erase-receipt"] as const,
    async (source) => {
      const input = await fixture();
      input.facts.erasureAt = "2026-01-01T00:00:00Z";
      input.facts.authoritySource = source;
      input.facts.activityAfterDeletion = 0;
      const plan = await planFixture(input);
      assert.equal(plan.candidates[0]?.authoritySource, source);
      assert.equal(plan.candidates[0]?.group, "delete");
      input.facts.resolvedRailsUserId = "18";
      const conflicted = await planFixture(input);
      assert.equal(conflicted.candidates[0]?.holdReason, "AUTHORITY_SOURCE_CONFLICT");
      assert.notEqual(conflicted.candidates[0]?.group, "delete");
      input.facts.resolvedRailsUserId = null;
      assert.equal((await planFixture(input)).candidates[0]?.holdReason, "binding_unclear");
    },
  );
  const input = await fixture();
  input.facts.authorityConflict = true;
  assert.equal((await planFixture(input)).candidates[0]?.holdReason, "AUTHORITY_SOURCE_CONFLICT");
  input.facts.authorityConflict = false;
  input.facts.custodyUnresolvedUpperBound = true;
  const unresolved = await planFixture(input);
  assert.equal(unresolved.candidates[0]?.holdReason, "custody_unresolved_upper_bound");
  assert.equal(unresolved.candidates[0]?.group, "erasure-time-unknown");
  assert.deepEqual(
    publicReceipt({ plan: unresolved, key, source: "fixture", schema: "fixture", asOf: 0 })
      .holdReasons,
    { custody_unresolved_upper_bound: 1 },
  );
  input.facts.custodyUnresolvedUpperBound = false;
  input.facts.preAxiomReadComplete = false;
  const partial = await planFixture(input);
  assert.notEqual(partial.candidates[0]?.group, "delete");
  assert.ok(partial.blockers.includes("PRE_AXIOM_PARTIAL_READ"));
});

void test("clockless classification ignores creation and update dates; partial reads hold the whole batch", async () => {
  const input = await fixture();
  const user = input.snapshot["egghead_User"]?.[0];
  assert.ok(user);
  await sequence([null, "1900-01-01T00:00:00Z", "2099-01-01T00:00:00Z"], async (created) => {
    user["createdAt"] = created;
    user["updatedAt"] = "2099-01-01T00:00:00Z";
    assert.equal((await planFixture(input)).candidates[0]?.group, "delete");
  });
  const matches = new Map([
    ["synthetic", { hmac: input.hmac, rawEmails: ["preaxiom@example.invalid"] }],
  ]);
  const rails = new Map([[input.hmac, input.facts]]);
  assert.deepEqual(temporalEvidence({ data: input.snapshot, matches, rails, key }).codes, []);
  input.facts.coverage = "partial"; // Legacy temporal incompleteness is not a clockless read failure.
  input.facts.subscriptions = [];
  assert.equal((await planFixture(input)).candidates[0]?.group, "delete");
  const plan = await planFixture(input);
  const blockers = preAxiomCoverageBlockers({
    rails,
    stripe: input.stripe,
    matches,
    incompleteReads: 1,
  });
  assert.deepEqual(blockers, ["PRE_AXIOM_PARTIAL_READ"]);
  assert.equal(
    resolveHolds({ candidates: plan.candidates, blockers }).candidates.filter(
      (candidate) => candidate.group === "delete",
    ).length,
    0,
  );
  input.facts.erasureAt = "2026-01-01T00:00:00Z";
  assert.deepEqual(
    preAxiomCoverageBlockers({ rails, stripe: input.stripe, matches, incompleteReads: 1 }),
    [],
  );
});

void test("complete but ambiguous binding holds only that person; actual partial reads hold both", async () => {
  const ambiguous = await fixture(),
    clean = await fixture();
  const original = ambiguous.facts.preAxiomBindings?.[0];
  assert.ok(original);
  ambiguous.facts.preAxiomBindings?.push({ ...original, railsUserId: "18" });
  ambiguous.facts.resolvedRailsUserId = null;
  ambiguous.facts.coverage = "partial"; // identity ambiguity, not an incomplete read
  clean.hmac = await suppressionHmac("other@example.invalid", key);
  const user = clean.snapshot["egghead_User"]?.[0],
    tombstone = clean.snapshot["egghead_ErasureSuppression"]?.[0];
  assert.ok(user && tombstone);
  user["id"] = "second";
  user["email"] = "other@example.invalid";
  tombstone["hmac"] = clean.hmac;
  clean.stripe = new Map([["second", { live: 0, latest: 0, complete: true, openDisputes: 0 }]]);
  const plan = mergePlans([await planFixture(ambiguous), await planFixture(clean)]);
  assert.equal(
    plan.candidates.find((candidate) => candidate.id === "synthetic")?.holdReason,
    "AUTHORITY_SOURCE_CONFLICT",
  );
  assert.deepEqual(
    publicReceipt({ plan, key, source: "fixture", schema: "fixture", asOf: 0 }).holdReasons,
    { AUTHORITY_SOURCE_CONFLICT: 1 },
  );
  assert.equal(plan.candidates.find((candidate) => candidate.id === "second")?.group, "delete");
  const matches = new Map([
    ["synthetic", { hmac: ambiguous.hmac, rawEmails: [] }],
    ["second", { hmac: clean.hmac, rawEmails: [] }],
  ]);
  const rails = new Map([
    [ambiguous.hmac, ambiguous.facts],
    [clean.hmac, clean.facts],
  ]);
  const stripe = new Map([...ambiguous.stripe, ...clean.stripe]);
  assert.deepEqual(preAxiomCoverageBlockers({ rails, stripe, matches, incompleteReads: 0 }), []);
  ambiguous.facts.preAxiomReadComplete = false;
  const blockers = preAxiomCoverageBlockers({ rails, stripe, matches, incompleteReads: 0 });
  assert.equal(
    resolveHolds({ candidates: plan.candidates, blockers }).candidates.some(
      (candidate) => candidate.group === "delete",
    ),
    false,
  );
});

void test("clockless authority cannot override existing paid or coverage holds", async () => {
  const kinds = ["stripe-recent-paid", "stripe-in-flight", "rails-purchase", "coverage"] as const;
  await sequence(kinds, async (kind) => {
    const input = await fixture();
    if (kind === "stripe-recent-paid" || kind === "stripe-in-flight")
      input.stripe.set("synthetic", {
        live: 0,
        latest: 0,
        complete: true,
        openDisputes: 0,
        ...(kind === "stripe-in-flight" ? { moneyInFlight: true } : { recentPaid: true }),
      });
    else if (kind === "rails-purchase")
      input.facts.purchases.push({
        createdAt: "2026-12-01T00:00:00Z",
        unrefunded: true,
        selfInitiated: false,
      });
    else
      input.snapshot["egghead_UnreviewedNativeActivity"] = [
        { id: "unmapped", userId: "synthetic" },
      ];
    const plan = await planFixture(input);
    assert.notEqual(plan.candidates[0]?.group, "delete", kind);
    if (kind.startsWith("stripe")) assert.equal(plan.candidates[0]?.holdReason, "paid", kind);
    assert.equal(
      plan.candidates[0]?.authoritySource,
      undefined,
      "a held candidate gets no clockless deletion commitment",
    );
    if (kind !== "coverage") {
      assert.equal(plan.candidates[0]?.holdReason, "paid");
      assert.deepEqual(
        publicReceipt({ plan, key, source: "fixture", schema: "fixture", asOf: 0 }).holdReasons,
        { paid: 1 },
      );
    }
  });
});

void test("missing and blank subscription status in both sources, or an unknown JSON status, holds", async () => {
  await sequence(["Subscription", "MerchantSubscription"], async (table) => {
    await sequence(
      [
        {},
        { status: null, fields: "{}" },
        { status: "", fields: '{"status":""}' },
        { fields: '{"status":"unknown"}' },
        { status: "", fields: '{"status":"canceled"}' },
      ],
      async (statusFields) => {
        const input = await fixture();
        input.snapshot[`egghead_${table}`] = [
          { id: "fallback-status", userId: "synthetic", ...statusFields },
        ];
        const plan = await planFixture(input);
        assert.notEqual(plan.candidates[0]?.group, "delete");
        assert.equal(plan.candidates[0]?.holdReason, "stripe_unknown");
      },
    );
  });
});

void test("independent subscription status sources cannot mask a hold", async (t) => {
  await sequence(["Subscription", "MerchantSubscription"], async (table) => {
    await sequence(subscriptionStatusCases, async (entry) => {
      await t.test(`${table}: ${entry.name}`, async () => {
        const input = await fixture();
        input.snapshot[`egghead_${table}`] = [
          { id: "paired-status", userId: "synthetic", status: entry.top, fields: entry.fields },
        ];
        const user = input.snapshot["egghead_User"]?.[0];
        assert.ok(user);
        assert.equal(
          preAxiomHold({
            user,
            rails: input.facts,
            selected: new Map(Object.entries(input.snapshot)),
            stripe: input.stripe.get("synthetic"),
          }),
          entry.reason,
        );
        const plan = await planFixture(input);
        // A terminal predicate is not permission to clear the independently
        // reviewed financial-metadata hold on nonempty fields.status objects.
        if (entry.reason !== null || (entry.fields !== null && entry.fields !== "{}")) {
          assert.notEqual(plan.candidates[0]?.group, "delete");
          if (entry.reason === null)
            assert.ok(
              plan.candidates[0]?.blockers.includes(
                `unreviewed financial metadata: egghead_${table}`,
              ),
            );
        } else assert.equal(plan.candidates[0]?.group, "delete");
        assert.equal(plan.candidates[0]?.holdReason, entry.reason ?? undefined);
        assert.deepEqual(
          publicReceipt({ plan, key, source: "fixture", schema: "fixture", asOf: 0 }).holdReasons,
          entry.reason === null ? {} : { [entry.reason]: 1 },
        );
      });
    });
  });
});

void test("CB subscription status must be recognized; only explicit terminal states are not live", async () => {
  await sequence(["Subscription", "MerchantSubscription"], async (table) => {
    await sequence(
      [
        undefined,
        "",
        "unexpected",
        0,
        "active",
        "past_due",
        "trialing",
        "unpaid",
        "incomplete",
        "paused",
        "canceled",
        "incomplete_expired",
      ],
      async (status) => {
        const input = await fixture();
        input.snapshot[`egghead_${table}`] = [
          {
            id: "status-fixture",
            userId: "synthetic",
            ...(status === undefined ? {} : { status }),
          },
        ];
        const plan = await planFixture(input);
        const terminal = status === "canceled" || status === "incomplete_expired";
        const unknown =
          status === undefined || status === "" || status === "unexpected" || status === 0;
        assert.equal(
          plan.candidates[0]?.group === "delete",
          terminal,
          `${table}: ${String(status)}`,
        );
        if (!terminal) {
          const reason = unknown ? "stripe_unknown" : "paid";
          assert.equal(plan.candidates[0]?.holdReason, reason);
          assert.deepEqual(
            publicReceipt({ plan, key, source: "fixture", schema: "fixture", asOf: 0 }).holdReasons,
            { [reason]: 1 },
          );
        }
      },
    );
  });
});

void test("dispute permission failure is stripe_unknown; open disputed guest identity is paid, GET-only", async () => {
  await sequence([true, false], async (denied) => {
    const input = await fixture();
    const evidence = await readStripe({
      key: "synthetic-stripe-key",
      hmacKey: key,
      identities: [
        {
          id: "synthetic",
          hmac: input.hmac,
          emails: ["preaxiom@example.invalid"],
          customerIds: [],
          rails: input.facts,
        },
      ],
      asOf: Date.parse("2026-12-10T18:00:00Z"),
      onFault: () => {},
      http: async (url, init) => {
        assert.equal(init?.method, "GET");
        const path = new URL(
          typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
        ).pathname;
        if (path === "/v1/disputes")
          return new Response(
            JSON.stringify(
              denied
                ? { error: { message: "synthetic permission denied" } }
                : {
                    data: [
                      {
                        id: "dp_synthetic",
                        status: "needs_response",
                        charge: {
                          id: "ch_synthetic",
                          created: 1,
                          paid: true,
                          refunded: false,
                          customer: null,
                          billing_details: { email: "preaxiom@example.invalid" },
                        },
                      },
                    ],
                    has_more: false,
                  },
            ),
            { status: denied ? 403 : 200 },
          );
        return new Response(JSON.stringify({ data: [], has_more: false }));
      },
    });
    input.stripe = evidence;
    const plan = await planFixture(input);
    assert.equal(plan.candidates[0]?.holdReason, denied ? "stripe_unknown" : "paid");
  });
});

/** A deleted account (Rails 17) whose address is on a newer Rails account (Rails 41) today. */
async function withNewerAccount() {
  const input = await fixture();
  const binding = input.facts.preAxiomBindings?.[0];
  assert.ok(binding);
  binding.otherLiveUsers = 1;
  Object.assign(input.facts, {
    erasureAt: "2026-01-01T00:00:00.000Z",
    firstDeletionStartedAt: "2026-01-01T00:00:00.000Z",
    lastDeletionCompletedAt: "2026-01-01T00:00:01.000Z",
    activityAfterDeletion: 0,
    authoritySource: "axiom-completed-deletion-start",
    resolvedRailsUserId: null,
    railsUserCount: 2,
    ownRailsUserId: "17",
    newerRailsAccounts: [{ railsUserId: "41", createdAt: "2026-02-01T00:00:00.000Z" }],
  });
  return input;
}

void test("a deleted account goes by its own Rails id when a newer account has its address", async () => {
  const input = await withNewerAccount();
  const imported = { userId: "synthetic", createdAt: "2025-12-01T00:00:00Z" };
  input.snapshot["egghead_ResourceProgress"] = [
    { ...imported, resourceId: "r", fields: '{"source":"rails_progress_import"}' },
  ];
  input.snapshot["egghead_Entitlement"] = [
    { ...imported, id: "e", sourceType: "rails_legacy_basic_role" },
  ];
  input.snapshot["egghead_LegacyFeedToken"] = [{ ...imported, id: "t" }];
  const plan = await planFixture(input);
  const [candidate] = plan.candidates;
  assert.equal(candidate?.group, "delete");
  assert.deepEqual(candidate?.newerRailsUserIds, ["41"]);
  const receipt = publicReceipt({ plan, key, source: "fixture", schema: "fixture", asOf: 0 });
  assert.equal(receipt.newerRailsAccounts, 1);
  assert.equal(receipt.targets[0]?.newerRailsAccounts, 1);
  assert.equal(JSON.stringify(receipt).includes('"41"'), false, "counted, never named, in public");
});

void test("the access we wrote ourselves when a course was merged isn't activity, and hides none", async () => {
  const merged = {
    id: "merged",
    userId: "synthetic",
    sourceType: "course_copy_merge",
    metadata: '{"railsUserId":"17","railsSellablePurchaseId":"4242"}',
    createdAt: "2026-12-29T00:00:00Z",
  };
  const bought = { ...merged, id: "bought", sourceType: "rails_sellable_purchase" };
  // With the deletion's own date, and without any.
  await sequence([withNewerAccount, fixture], async (world) => {
    const group = async (rows: Record<string, Record<string, string>[]>) => {
      const input = await world();
      Object.assign(input.snapshot, rows);
      const [candidate] = (await planFixture(input)).candidates;
      return candidate?.holdReason ?? candidate?.group;
    };
    assert.equal(await group({ egghead_Entitlement: [bought, merged] }), "delete");
    const played = { userId: "synthetic", resourceId: "r", fields: '{"source":"native"}' };
    assert.equal(
      await group({ egghead_Entitlement: [bought, merged], egghead_ResourceProgress: [played] }),
      "cb_activity:ResourceProgress",
    );
    const paid = { ...merged, id: "paid", sourceType: "stripe_subscription" };
    assert.equal(await group({ egghead_Entitlement: [merged, paid] }), "cb_activity:Entitlement");
  });
});

void test("an account that only the log binds may go beside a newer one, and not without", async () => {
  const input = await withNewerAccount();
  for (const binding of input.facts.preAxiomBindings ?? []) binding.optOutSource = "log";
  assert.equal((await planFixture(input)).candidates[0]?.group, "delete");
  const undated = await fixture();
  for (const binding of undated.facts.preAxiomBindings ?? []) binding.optOutSource = "log";
  assert.equal((await planFixture(undated)).candidates[0]?.holdReason, "binding_unclear");
});

void test("anything unclear about the newer account, or any use of the old one, holds", async () => {
  type Input = Awaited<ReturnType<typeof fixture>>;
  const newer = (accounts: NonNullable<Input["facts"]["newerRailsAccounts"]>, live = 1) => {
    return (input: Input) => {
      input.facts.newerRailsAccounts = accounts;
      const binding = input.facts.preAxiomBindings?.[0];
      if (binding) binding.otherLiveUsers = live;
    };
  };
  const later = "2026-02-01T00:00:00.000Z";
  const used = (table: string, row: Record<string, string | null> = {}) => {
    return (input: Input) => {
      input.snapshot[`egghead_${table}`] = [
        { id: "row", userId: "synthetic", createdAt: "2025-12-01T00:00:00Z", ...row },
      ];
    };
  };
  const cases: [string, string, (input: Input) => void][] = [
    [
      "created before the deletion",
      "newer_account_unclear",
      newer([{ railsUserId: "41", createdAt: "2025-12-31T23:59:59.999Z" }]),
    ],
    [
      "created at the moment of the deletion",
      "newer_account_unclear",
      newer([{ railsUserId: "41", createdAt: "2026-01-01T00:00:00.000Z" }]),
    ],
    ...["User", "Entitlement", "LegacyFeedToken"].map(
      (table): [string, string, (input: Input) => void] => [
        `somebody else's ${table}`,
        "newer_account_unclear",
        (input) => {
          const other = { id: "other", createdAt: "2025-12-01T00:00:00Z" };
          (input.snapshot[`egghead_${table}`] ??= []).push(
            table === "User"
              ? { ...other, email: null, fields: '{"sourceUserId":"synthetic"}' }
              : {
                  ...other,
                  userId: "someone",
                  sourceUserId: "synthetic",
                  sourceType: "rails_legacy_basic_role",
                },
          );
        },
      ],
    ),
    ["no creation date", "newer_account_unclear", newer([{ railsUserId: "41", createdAt: null }])],
    [
      "a log that doesn't say when the first deletion started",
      "newer_account_unclear",
      (input) => {
        input.facts.firstDeletionStartedAt = null;
      },
    ],
    [
      "one of two is older",
      "newer_account_unclear",
      newer(
        [
          { railsUserId: "41", createdAt: later },
          { railsUserId: "42", createdAt: "2025-01-01T00:00:00.000Z" },
        ],
        2,
      ),
    ],
    [
      "a live account nobody named",
      "newer_account_unclear",
      newer([{ railsUserId: "41", createdAt: later }], 2),
    ],
    [
      "the newer account is this one",
      "newer_account_unclear",
      newer([{ railsUserId: "17", createdAt: later }]),
    ],
    [
      "the facts are another account's",
      "binding_unclear",
      (input) => {
        input.facts.ownRailsUserId = "18";
      },
    ],
    [
      "the new-site account is bound to the newer Rails account",
      "binding_unclear",
      (input) => {
        Object.assign(input.snapshot["egghead_User"]?.[0] ?? {}, {
          legacyRailsUserId: "41",
          fields: '{"legacyRailsUserId":"41"}',
        });
      },
    ],
    [
      "the old account isn't scrambled",
      "binding_unclear",
      (input) => {
        const binding = input.facts.preAxiomBindings?.[0];
        if (binding) binding.scrambled = false;
      },
    ],
    [
      "a verified address",
      "cb_activity:User",
      (input) => {
        Object.assign(input.snapshot["egghead_User"]?.[0] ?? {}, {
          emailVerified: "2025-12-01T00:00:00Z",
        });
      },
    ],
    ...[
      "Session",
      "Account",
      "VerificationToken",
      "LessonProgress",
      "ResourceProgress",
      "Purchase",
      "PersonalAccessToken",
      "DeviceAccessToken",
      "DeviceVerification",
      "UserRole",
      "UserPermission",
      // Not on the undated rule's list: it is the "nothing else" half of this one.
      "Profile",
      "UserPrefs",
      "CommunicationPreference",
      "NativeSignupIntent",
      "MemberEmailChange",
      "MerchantCustomer",
    ].map((table): [string, string, (input: Input) => void] => [
      table,
      `cb_activity:${table}`,
      used(table),
    ]),
    [
      "a grant of our own",
      "cb_activity:Entitlement",
      used("Entitlement", { sourceType: "stripe_subscription" }),
    ],
    [
      "an open dispute",
      "paid",
      (input) => {
        input.stripe.set("synthetic", { live: 0, latest: 0, complete: true, openDisputes: 1 });
      },
    ],
    [
      "disputes not read",
      "stripe_unknown",
      (input) => {
        input.stripe.set("synthetic", { live: 0, latest: 0, complete: true });
      },
    ],
  ];
  await sequence(cases, async ([name, reason, alter]) => {
    const input = await withNewerAccount();
    alter(input);
    const [candidate] = (await planFixture(input)).candidates;
    // Any session at all already counts as a return.
    const group = name === "Session" ? "returned" : "held: unresolved coverage";
    assert.equal(candidate?.group, group, name);
    assert.equal(candidate?.holdReason, reason, name);
  });
});

void test("a newer account made between two deletions is compared with the first one", async () => {
  // Deleted, a new account 25 seconds later, and the deletion run once more after that.
  const input = await withNewerAccount();
  Object.assign(input.facts, {
    erasureAt: "2026-01-01T00:00:00.000Z",
    lastDeletionCompletedAt: "2026-01-01T00:01:14.000Z",
    newerRailsAccounts: [{ railsUserId: "41", createdAt: "2026-01-01T00:00:25.000Z" }],
    onlyOwnScrambledAddress: true,
    lastSignInAt: "2026-01-01T01:50:00.000Z",
    previousSignInAt: null,
    activityAfterDeletion: 0,
  });
  assert.equal((await planFixture(input)).candidates[0]?.group, "delete");
});

type EvidenceFacts = Awaited<ReturnType<typeof fixture>>["facts"];
const personAfterSignIn = async (
  facts: Partial<EvidenceFacts>,
  snapshot: Record<string, Record<string, string>[]> = {},
) => {
  const input = await fixture();
  Object.assign(input.facts, {
    erasureAt: "2026-01-01T00:00:00.000Z",
    firstDeletionStartedAt: "2026-01-01T00:00:00.000Z",
    lastDeletionCompletedAt: "2026-01-01T00:00:01.000Z",
    authoritySource: "axiom-completed-deletion-start",
    onlyOwnScrambledAddress: true,
    lastSignInAt: "2026-01-01T07:55:00.000Z",
    previousSignInAt: "2025-12-31T23:59:59.999Z",
    sameSignInIp: false,
    activityAfterDeletion: 0,
    ...facts,
  });
  Object.assign(input.snapshot, snapshot);
  return (await planFixture(input)).candidates[0];
};
const groupAfterSignIn = async (...input: Parameters<typeof personAfterSignIn>) =>
  (await personAfterSignIn(...input))?.group;
void test("a sign-in within a day of the deletion isn't a return when no address leads to the account", async () => {
  const second = "2026-01-01T07:54:00.000Z";
  const day = "2026-01-02T00:00:00.000Z";
  const stays: [string, Partial<EvidenceFacts>][] = [
    ["one sign-in", {}],
    ["the only one ever", { previousSignInAt: null }],
    ["two from one IP address", { previousSignInAt: second, sameSignInIp: true }],
    ["exactly a day after the first start", { lastSignInAt: day }],
    ["runs that take ten minutes", { lastDeletionCompletedAt: "2026-01-01T00:10:00.000Z" }],
  ];
  await sequence(stays, async ([name, facts]) => {
    assert.equal(await groupAfterSignIn(facts), "delete", name);
  });
  const after = { createdAt: "2026-01-01T07:55:00.000Z" };
  const returned: [string, Partial<EvidenceFacts>, Record<string, Record<string, string>[]>?][] = [
    // The day counts from the first start, not from the last completion.
    ["a millisecond more than a day", { lastSignInAt: "2026-01-02T00:00:00.001Z" }],
    ["two from different IP addresses", { previousSignInAt: second }],
    ["two without an IP address", { previousSignInAt: second, sameSignInIp: undefined }],
    ["two, one at the very start", { previousSignInAt: "2026-01-01T00:00:00.000Z" }],
    ["a second one nobody read", { previousSignInAt: undefined, sameSignInIp: true }],
    ["a second more than ten minutes", { lastDeletionCompletedAt: "2026-01-01T00:10:01.000Z" }],
    ["no start in the log", { firstDeletionStartedAt: null }],
    ["activity in Rails afterwards", { activityAfterDeletion: 1 }],
    ["activity nobody counted", { activityAfterDeletion: undefined }],
    ["another address on the account", { onlyOwnScrambledAddress: false }],
    ["evidence that doesn't say", { onlyOwnScrambledAddress: undefined }],
    ["no completion in the log", { lastDeletionCompletedAt: null }],
    ["a subscription afterwards", { subscriptions: [{ ...after, live: false }] }],
    [
      "a purchase afterwards",
      { purchases: [{ ...after, unrefunded: false, selfInitiated: true }] },
    ],
    [
      "a session on the new site",
      {},
      { egghead_Session: [{ sessionToken: "s", userId: "synthetic", ...after }] },
    ],
    [
      "a lesson on the new site",
      {},
      { egghead_ResourceProgress: [{ userId: "synthetic", resourceId: "r", ...after }] },
    ],
  ];
  await sequence(returned, async ([name, facts, snapshot]) => {
    assert.equal(await groupAfterSignIn(facts, snapshot), "returned", name);
  });
});

const importFields = (
  value: Record<string, unknown>,
  source: unknown = "rails_progress_import",
) => ({
  fields: JSON.stringify({ source, railsImport: value }),
});

// Our import wrote rows after some deletions. The person did nothing.
void test("only an unchanged row of our own progress import isn't a return", async () => {
  const at = "2026-11-21 21:06:53.433";
  const stamp = { runId: "r", at, action: "insert", completedAt: "2021-05-04 10:00:00.000" };
  const untouched = {
    userId: "synthetic",
    resourceId: "r",
    completedAt: "2021-05-04 10:00:00.000",
    createdAt: "2026-11-21 21:06:53.600",
    updatedAt: at,
    fields: JSON.stringify({ source: "rails_progress_import", railsImport: stamp }),
  };
  const facts = { lastSignInAt: null, previousSignInAt: null };
  const group = (row: Record<string, string>, table = "ResourceProgress") =>
    groupAfterSignIn(facts, { [`egghead_${table}`]: [{ ...untouched, ...row }] });
  assert.equal(await group({}), "delete");
  // The receipt says how many rows after the deletion were left out.
  const ignored = async (rows: Record<string, string>[]) =>
    (await personAfterSignIn(facts, { egghead_ResourceProgress: rows }))?.ignoredImportRows;
  const before = "2025-11-21 21:06:53.433";
  const old = {
    ...untouched,
    resourceId: "old",
    createdAt: before,
    updatedAt: before,
    ...importFields({ ...stamp, at: before }),
  };
  assert.equal(await ignored([untouched, { ...untouched, resourceId: "second" }, old]), 2);
  assert.equal(await ignored([old]), undefined, "none after the deletion");
  assert.equal(await group({ createdAt: "2026-11-21 21:07:53.433" }), "delete", "a minute later");
  const later = "2026-11-21 21:06:53.434";
  const held: [string, Record<string, string>][] = [
    ["finished after the deletion", { completedAt: "2026-06-01 00:00:00.000" }],
    ["changed since", { updatedAt: later }],
    ["a time that isn't the row's", importFields({ ...stamp, at: later })],
    [
      "no milliseconds",
      { ...importFields({ ...stamp, at: at.slice(0, 19) }), updatedAt: at.slice(0, 19) },
    ],
    [
      "no such day",
      {
        ...importFields({ ...stamp, at: "2026-99-21 21:06:53.433" }),
        updatedAt: "2026-99-21 21:06:53.433",
      },
    ],
    ["no time", importFields({ ...stamp, at: undefined })],
    ["a time that isn't text", importFields({ ...stamp, at: 1 })],
    ["there before the import", importFields({ ...stamp, prior: { fields: {} } })],
    ["an empty earlier state", importFields({ ...stamp, prior: null })],
    ["an update", importFields({ ...stamp, action: "update" })],
    ["no action", importFields({ ...stamp, action: undefined })],
    ["another source", importFields(stamp, "lesson_page")],
    ["no source", { fields: JSON.stringify({ railsImport: stamp }) }],
    ["only the source", { fields: '{"source":"rails_progress_import"}' }],
    ["a stamp that is a list", { fields: '{"source":"rails_progress_import","railsImport":[]}' }],
    ["a stamp that is null", { fields: '{"source":"rails_progress_import","railsImport":null}' }],
    ["fields that aren't JSON", { fields: "{" }],
    // Not the moment the import wrote the row, so somebody else's.
    ["added more than a minute later", { createdAt: "2026-11-21 21:07:53.434" }],
    ["added more than a minute before", { createdAt: "2026-11-21 21:05:53.432" }],
    ["another date on the row", { lastUsedAt: "2026-06-01 00:00:00.000" }],
  ];
  await sequence(held, async ([name, row]) => {
    assert.equal(await group(row), "returned", name);
  });
  assert.equal(await group({}, "LessonProgress"), "returned", "another table");
});

// Someone still signed in from before needs no new sign-in to go on using Rails.
void test("activity in Rails after the deletion is a return, with or without a new sign-in", async () => {
  const log = {
    firstDeletionStartedAt: "2026-01-01T00:00:00.000Z",
    lastDeletionCompletedAt: "2026-01-01T00:00:01.000Z",
    authoritySource: "axiom-completed-deletion-start" as const,
  };
  const receipt = { authoritySource: "custody-erase-receipt" as const };
  // Evidence from before the export wrote either of the log's two times.
  const older = { authoritySource: "axiom-completed-deletion-start" as const };
  await sequence([log, receipt, older], async (source) => {
    await sequence([null, "2025-12-31T00:00:00.000Z"], async (lastSignInAt) => {
      const candidate = async (activityAfterDeletion: number | undefined) => {
        const input = await fixture();
        const erasureAt = "2026-01-01T00:00:00.000Z";
        Object.assign(input.facts, { erasureAt, lastSignInAt, ...source, activityAfterDeletion });
        return (await planFixture(input)).candidates[0];
      };
      const name = `${source.authoritySource}, last sign-in ${lastSignInAt}`;
      assert.equal((await candidate(0))?.group, "delete", name);
      assert.equal((await candidate(1))?.group, "returned", name);
      const unread = await candidate(undefined);
      assert.equal(unread?.group, "held: unresolved coverage", name);
      assert.ok(unread?.blockers.includes("RAILS_ACTIVITY_NOT_READ"), name);
    });
  });
  const newer = await withNewerAccount();
  newer.facts.activityAfterDeletion = 1;
  assert.equal((await planFixture(newer)).candidates[0]?.group, "returned");
});

void test("without a proven deletion date a newer account still holds, and so does older evidence", async () => {
  const undated = await withNewerAccount();
  undated.facts.erasureAt = null;
  delete undated.facts.authoritySource;
  assert.equal((await planFixture(undated)).candidates[0]?.holdReason, "returned");
  const older = await withNewerAccount();
  delete older.facts.ownRailsUserId;
  delete older.facts.newerRailsAccounts;
  assert.equal((await planFixture(older)).candidates[0]?.holdReason, "binding_unclear");
});

void test("a payment after the deletion still says so", async () => {
  const input = await withNewerAccount();
  input.stripe.set("synthetic", {
    live: 0,
    latest: 0,
    complete: true,
    openDisputes: 0,
    paidChargesAfterErasure: 1,
  });
  assert.equal((await planFixture(input)).candidates[0]?.group, "charged after erasure");
});
