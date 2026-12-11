import assert from "node:assert/strict";
import { test } from "node:test";
import { publicReceipt, resolveHolds, mergePlans } from "./erasure-cb-model";
import { temporalEvidence } from "./erasure-cb-evidence";
import { preAxiomHold, preAxiomCoverageBlockers } from "./erasure-cb-preaxiom";
import { fixture, planFixture, subscriptionStatusCases } from "./erasure-cb-preaxiom.fixtures";
import { readStripe } from "./erasure-cb-stripe";
import { sequence } from "./erasure-cb-sequence";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
const key = "synthetic-pre-axiom-key";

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
  await sequence(["stripe-recent-paid", "rails-purchase", "coverage"] as const, async (kind) => {
    const input = await fixture();
    if (kind === "stripe-recent-paid")
      input.stripe.set("synthetic", {
        live: 0,
        latest: 0,
        complete: true,
        openDisputes: 0,
        recentPaid: true,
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
