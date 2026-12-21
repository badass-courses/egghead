import assert from "node:assert/strict";
import { test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { bridgeFixture } from "./access-bridge.test";
import type { BridgeDb } from "../apps/web/src/access/access-bridge-mysql";
import { projectionIds } from "../apps/web/src/access/rails-access-delta";
import {
  parsePaidReceipt,
  readPaidBindings,
  paidJournalEvent,
} from "../apps/web/src/access/access-bridge-new-paid-store";
import {
  sequenceBridge,
  canonicalBridge,
  bridgeHash,
  type BridgeGrant,
} from "../apps/web/src/access/access-bridge-model";
import { buildBridgePlan, bridgeMismatch } from "../apps/web/src/access/access-bridge-plan";
import {
  buildNewPaidPlan,
  freezePaidPlan,
  parsePaidPlan,
  requireNewPaidApproval,
  type PaidEvidence,
  type CardTesting,
  paidEvidenceSchema,
} from "../apps/web/src/access/access-bridge-new-paid";

// After the last synthetic purchase on December 9. MySQL callers supply their live read clock.
const PAID_NOW = Date.parse("2026-12-12T12:00:00Z");

export async function newPaidFixture(now = PAID_NOW) {
  const f = await bridgeFixture(now);
  const capturedAt = new Date(now).toISOString();
  f.snapshot.users = f.snapshot.users.filter((user) => user.legacyRailsUserId !== "105");
  const sub = f.rails.subscriptions[0];
  assert.ok(sub);
  f.rails = Object.assign({}, f.rails, {
    subscriptions: [Object.assign({}, sub, { quantity: 1 })],
  });
  const emailHmac = await suppressionHmac("u105@example.test", f.inputs.key);
  const evidence: PaidEvidence = {
    capturedAt,
    coverage: [
      "stripe-subscription",
      "first-paid-invoice",
      "latest-invoice",
      "latest-charge",
      "disputes",
      "early-fraud-warnings",
      "rails-user",
      "rails-account",
      "rails-membership",
      "rails-email-changes",
    ],
    subjects: [
      {
        railsUserId: "105",
        railsAccountSubscriptionId: "9001",
        emailHmac,
        railsUserExists: true,
        railsUserBanned: false,
        railsEmailScrubbed: false,
        railsConfirmedAt: "2025-01-02T03:04:05.123Z",
        railsAccountId: "7001",
        railsAccountCreatedAt: "2026-11-22T09:00:00Z",
        railsAccountMemberCount: sub.members.length,
        railsAccountUserId:
          sub.members.find((member) => member.railsUserId === "105")?.railsAccountUserId ?? null,
        stripeSubscriptionId: "sub_synthetic_paid",
        stripeCustomerId: "cus_synthetic_paid",
        stripeStatus: "active",
        railsStatus: "active",
        railsHasMemberRole: true,
        railsHasOwnerRole:
          sub.members.find((member) => member.railsUserId === "105")?.hasOwnerRole ?? false,
        railsQuantity: 1,
        railsPeriodEnd: sub.currentPeriodEnd,
        stripeCreatedAt: "2026-11-22T09:00:00Z",
        firstPaidInvoicePaidAt: "2026-11-22T09:00:00Z",
        latestInvoiceStatus: "paid",
        stripePeriodEnd: sub.currentPeriodEnd,
        disputed: false,
        earlyFraudWarning: false,
        riskLevel: "normal",
        amountRefunded: 0,
        refunded: false,
        emailChangedAt: null,
        emailHistoryAvailable: false,
      },
    ],
  };
  const cardTesting: CardTesting = {
    capturedAt: evidence.capturedAt,
    railsAccountIds: [],
    stripeCustomerIds: [],
    emailHmacs: [],
  };
  return Object.assign(f, { evidence, cardTesting, cutoff: "2026-11-21T08:00:00Z" });
}

export async function existingPaidFixture() {
  const f = await newPaidFixture();
  f.snapshot.users.push({
    id: projectionIds.user("105"),
    email: "u105@example.test",
    legacyRailsUserId: "105",
  });
  f.snapshot.organizationIds = [];
  f.snapshot.memberships = [];
  return f;
}
const blockedDriver = (blocked: unknown): BridgeDb => ({
  execute: async () => [
    [
      {
        id: projectionIds.user("105"),
        email: "u105@example.test",
        legacyRailsUserId: "105",
        blocked,
      },
    ],
    [],
  ],
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
});
await test("binary blocked driver values are strictly normalized before the banned-user hold", async () => {
  await sequenceBridge([0, 1, "0", "1"], async (blocked) => {
    const f = await existingPaidFixture();
    const bindings = await readPaidBindings(blockedDriver(blocked), false);
    assert.equal(bindings[0]?.blocked, Number(blocked));
    assert.equal(typeof bindings[0]?.blocked, "number");
    f.snapshot.users = bindings;
    const plan = await buildNewPaidPlan(f);
    if (Number(blocked) === 1) {
      assert.equal(plan.ops.length, 0);
      assert.ok(plan.held.some((row) => row.reason === "source-ineligible"));
    } else assert.equal(plan.ops[0]?.kind, "create_account_for_existing_user");
  });
  await sequenceBridge(
    ["", "01", "true", "false", " 1", 2, -1, true, false, null, undefined, {}],
    async (blocked) => {
      await assert.rejects(readPaidBindings(blockedDriver(blocked), false));
    },
  );
});

export async function threePaidFixture(now = PAID_NOW) {
  const f = await newPaidFixture(now);
  const sourceUser = f.rails.users.find((user) => user.railsUserId === "105");
  const sub = f.rails.subscriptions[0];
  const proof = f.evidence.subjects[0];
  assert.ok(sourceUser && sub && proof);
  const member = sub.members[0];
  assert.ok(member);
  await sequenceBridge(["205", "305"], async (railsUserId) => {
    const index = railsUserId === "205" ? 0 : 1;
    const account = String(7002 + index);
    const subscription = String(9002 + index);
    f.rails = Object.assign({}, f.rails, {
      users: [
        ...f.rails.users,
        Object.assign({}, sourceUser, { railsUserId, email: `u${railsUserId}@example.test` }),
      ],
      subscriptions: [
        ...f.rails.subscriptions,
        Object.assign({}, sub, {
          railsAccountId: account,
          railsAccountSubscriptionId: subscription,
          members: [
            Object.assign({}, member, { railsUserId, railsAccountUserId: String(8006 + index) }),
          ],
        }),
      ],
    });
    const created = index === 0 ? "2026-12-04T12:00:00Z" : "2026-12-09T12:00:00Z";
    f.evidence.subjects.push(
      Object.assign({}, proof, {
        railsUserId,
        railsAccountId: account,
        railsAccountSubscriptionId: subscription,
        railsAccountUserId: String(8006 + index),
        stripeSubscriptionId: `sub_synthetic_${railsUserId}`,
        stripeCustomerId: `cus_synthetic_${railsUserId}`,
        emailHmac: await suppressionHmac(`u${railsUserId}@example.test`, f.inputs.key),
        stripeCreatedAt: created,
        firstPaidInvoicePaidAt: created,
        railsAccountCreatedAt: created,
      }),
    );
  });
  proof.stripeCreatedAt = "2026-11-27T12:00:00Z";
  proof.firstPaidInvoicePaidAt = proof.stripeCreatedAt;
  f.snapshot.users.push({
    id: projectionIds.user("305"),
    email: "u305@example.test",
    legacyRailsUserId: "305",
  });
  f.snapshot.memberships = [];
  f.snapshot.organizationIds = [];
  return f;
}
await test("the synthetic target is counted as two new users and one existing user with a new single-seat account", async () => {
  const plan = await buildNewPaidPlan(await threePaidFixture());
  assert.equal(plan.ops.length, 3);
  assert.equal(plan.held.length, 0);
  assert.equal(plan.ops.filter((op) => op.kind === "create_user").length, 2);
  assert.equal(plan.ops.filter((op) => op.kind === "create_account_for_existing_user").length, 1);
});
await test("bound users need a new single-seat account and never merge or change memberships", async (t) => {
  const f = await existingPaidFixture();
  const plan = await buildNewPaidPlan(f);
  const op = plan.ops[0];
  assert.ok(op && op.kind === "create_account_for_existing_user");
  assert.equal(op.organizationBefore, null);
  assert.equal(op.grant.organizationId, null);
  assert.equal(op.grant.organizationMembershipId, op.membership.id);
  await t.test("old or unknown account clock holds", async () => {
    const proof = f.evidence.subjects[0];
    assert.ok(proof);
    await sequenceBridge([null, f.cutoff], async (clock) => {
      proof.railsAccountCreatedAt = clock;
      assert.equal((await buildNewPaidPlan(f)).held[0]?.reason, "account-ambiguous");
    });
  });
  await t.test("even an exact existing membership holds", async () => {
    const fresh = await existingPaidFixture();
    fresh.snapshot.memberships.push(op.membership);
    assert.equal((await buildNewPaidPlan(fresh)).held[0]?.reason, "account-ambiguous");
  });
  await t.test("an empty exact account organization is preserved, never updated", async () => {
    const fresh = Object.assign(await existingPaidFixture(), {
      organizationRows: [op.organization],
    });
    fresh.snapshot.organizationIds.push(op.organization.id);
    const reuse = (await buildNewPaidPlan(fresh)).ops[0];
    assert.ok(reuse?.kind === "create_account_for_existing_user");
    assert.deepEqual(reuse.organizationBefore, op.organization);
  });
  await t.test("multi-seat accounts hold", async () => {
    const fresh = await existingPaidFixture();
    const source = fresh.rails.subscriptions[0];
    const proof = fresh.evidence.subjects[0];
    assert.ok(source && proof);
    fresh.rails = Object.assign({}, fresh.rails, {
      subscriptions: [Object.assign({}, source, { quantity: 2 })],
    });
    proof.railsQuantity = 2;
    assert.equal((await buildNewPaidPlan(fresh)).held[0]?.reason, "account-ambiguous");
  });
});

await test("new-paid mode requires both explicit flag and exact environment approval", () => {
  assert.throws(() => requireNewPaidApproval(false, undefined));
  assert.throws(() => requireNewPaidApproval(true, undefined));
  assert.throws(() => requireNewPaidApproval(false, "1"));
  assert.throws(() => requireNewPaidApproval(true, "true"));
  requireNewPaidApproval(true, "1");
});

await test("new paid individual uses importer user shape and one direct paid grant, with no invented verification", async () => {
  const f = await newPaidFixture();
  f.rails = Object.assign({}, f.rails, {
    users: f.rails.users.map((user) =>
      user.railsUserId === "105" ? Object.assign({}, user, { confirmedAt: null }) : user,
    ),
  });
  const proof = f.evidence.subjects[0];
  assert.ok(proof);
  proof.railsConfirmedAt = null;
  const p = await buildNewPaidPlan(f);
  assert.equal(p.ops.length, 1);
  const op = p.ops[0];
  assert.ok(op);
  if (op.kind !== "create_user") throw new Error("expected new-user proposal");
  assert.equal(op.user.emailVerified, null);
  assert.equal(op.user.fields["source"], "rails_access_delta");
  assert.equal(op.grant.sourceId, "9001");
  assert.equal(op.grant.entitlementType, "egghead_all_access_subscription");
  assert.equal(op.grant.organizationId, null);
  assert.equal(op.grant.organizationMembershipId, null);
  assert.equal(p.emailHistoryGaps, 1);
});

function paidProof(f: Awaited<ReturnType<typeof newPaidFixture>>) {
  const proof = f.evidence.subjects[0];
  assert.ok(proof);
  return proof;
}

await test("every paid-user condition and exclusion produces a private, reasoned hold", async (t) => {
  const cases: {
    name: string;
    reason: string;
    mutate(f: Awaited<ReturnType<typeof newPaidFixture>>): void | Promise<void>;
  }[] = [
    {
      name: "Stripe inactive",
      reason: "stripe-not-paid",
      mutate(f) {
        paidProof(f).stripeStatus = "past_due";
      },
    },
    {
      name: "Rails inactive",
      reason: "source-ineligible",
      mutate(f) {
        paidProof(f).railsStatus = "past_due";
      },
    },
    {
      name: "latest invoice open",
      reason: "stripe-not-paid",
      mutate(f) {
        paidProof(f).latestInvoiceStatus = "open";
      },
    },
    {
      name: "old Stripe subscription",
      reason: "before-cutoff",
      mutate(f) {
        paidProof(f).stripeCreatedAt = "2026-11-01T00:00:00Z";
      },
    },
    {
      name: "old first paid invoice",
      reason: "source-ambiguous",
      mutate(f) {
        paidProof(f).firstPaidInvoicePaidAt = "2026-11-01T00:00:00Z";
      },
    },
    {
      name: "dispute",
      reason: "fraud-signal",
      mutate(f) {
        paidProof(f).disputed = true;
      },
    },
    {
      name: "early fraud warning",
      reason: "fraud-signal",
      mutate(f) {
        paidProof(f).earlyFraudWarning = true;
      },
    },
    {
      name: "elevated Radar",
      reason: "fraud-signal",
      mutate(f) {
        paidProof(f).riskLevel = "elevated";
      },
    },
    {
      name: "highest Radar",
      reason: "fraud-signal",
      mutate(f) {
        paidProof(f).riskLevel = "highest";
      },
    },
    {
      name: "partial refund",
      reason: "fraud-signal",
      mutate(f) {
        paidProof(f).amountRefunded = 1;
      },
    },
    {
      name: "full refund",
      reason: "fraud-signal",
      mutate(f) {
        paidProof(f).refunded = true;
      },
    },
    {
      name: "October Rails account",
      reason: "card-testing",
      mutate(f) {
        f.cardTesting.railsAccountIds.push("7001");
      },
    },
    {
      name: "October Stripe customer",
      reason: "card-testing",
      mutate(f) {
        f.cardTesting.stripeCustomerIds.push("cus_synthetic_paid");
      },
    },
    {
      name: "email changed since cutoff",
      reason: "email-changed",
      mutate(f) {
        paidProof(f).emailChangedAt = "2026-11-23T00:00:00Z";
      },
    },
    {
      name: "fresh source is gone",
      reason: "source-ineligible",
      mutate(f) {
        paidProof(f).railsUserExists = false;
        paidProof(f).emailHmac = null;
      },
    },
    {
      name: "fresh source is banned",
      reason: "source-ineligible",
      mutate(f) {
        paidProof(f).railsUserBanned = true;
      },
    },
    {
      name: "fresh source is scrubbed",
      reason: "source-ineligible",
      mutate(f) {
        paidProof(f).railsEmailScrubbed = true;
      },
    },
    {
      name: "email changed between export and live read",
      reason: "email-drift",
      mutate(f) {
        paidProof(f).emailHmac = "f".repeat(64);
      },
    },
    {
      name: "ever suppressed, including lifted",
      reason: "excluded-suppressed",
      async mutate(f) {
        f.snapshot.suppressionHmacs.push(await suppressionHmac("u105@example.test", f.inputs.key));
      },
    },
    {
      name: "pending deletion",
      reason: "excluded-pending",
      async mutate(f) {
        f.inputs.pending.hmacs.push(await suppressionHmac("u105@example.test", f.inputs.key));
      },
    },
    {
      name: "open Support erasure",
      reason: "excluded-open",
      async mutate(f) {
        f.inputs.open.hmacs.push(await suppressionHmac("u105@example.test", f.inputs.key));
      },
    },
    {
      name: "exhausted retry",
      reason: "excluded-exhausted",
      mutate(f) {
        f.inputs.exhausted.pairs.push({
          stripeSubscriptionId: "sub_synthetic_paid",
          railsAccountSubscriptionId: "9001",
        });
      },
    },
    {
      name: "writer already owns source",
      reason: "writer-owned-skipped",
      mutate(f) {
        f.snapshot.mappedSourceIds.push("9001");
      },
    },
    {
      name: "canonical email collision",
      reason: "identity-collision",
      mutate(f) {
        f.snapshot.users.push({
          id: "other-user",
          legacyRailsUserId: null,
          email: " U105@EXAMPLE.TEST ",
        });
      },
    },
    {
      name: "Rails id collision",
      reason: "identity-collision",
      mutate(f) {
        f.snapshot.users.push({
          id: "other-user",
          legacyRailsUserId: "105",
          email: "different@example.test",
        });
      },
    },
    {
      name: "team without an existing exact member",
      reason: "team-needs-existing-membership",
      mutate(f) {
        f.rails = Object.assign({}, f.rails, {
          subscriptions: f.rails.subscriptions.map((sub) =>
            Object.assign({}, sub, { quantity: 2 }),
          ),
        });
        paidProof(f).railsQuantity = 2;
        f.snapshot.memberships = [];
      },
    },
  ];
  await sequenceBridge(cases, (entry) =>
    t.test(entry.name, async () => {
      const f = await newPaidFixture();
      await entry.mutate(f);
      const p = await buildNewPaidPlan(f);
      assert.equal(p.ops.length, 0);
      assert.equal(p.held.find((row) => row.railsUserId === "105")?.reason, entry.reason);
    }),
  );
});

await test("old Rails creation time never substitutes for the two Stripe cutoff checks", async () => {
  const f = await newPaidFixture();
  const p = await buildNewPaidPlan(f);
  assert.equal(p.ops.length, 1);
  const op = p.ops[0];
  assert.ok(op && op.kind === "create_user");
  assert.equal(op.user.createdAt, "2025-01-01T00:00:00.000Z");
  assert.equal(op.user.emailVerified, "2025-01-02T03:04:05.123Z");
});

await test("a team seat can use only an existing exact membership and remains subject-only", async () => {
  const f = await newPaidFixture();
  f.rails = Object.assign({}, f.rails, {
    subscriptions: f.rails.subscriptions.map((sub) => Object.assign({}, sub, { quantity: 2 })),
  });
  paidProof(f).railsQuantity = 2;
  const p = await buildNewPaidPlan(f);
  assert.equal(p.ops.length, 1);
  assert.equal(p.ops[0]?.grant.organizationId, null);
  assert.equal(p.ops[0]?.grant.organizationMembershipId, f.snapshot.memberships[0]?.id);
});

await test("stale proof, missing fraud coverage, stale card list and ambiguous bindings refuse", async () => {
  const f = await newPaidFixture();
  f.evidence.capturedAt = new Date(f.inputs.now - 60_001).toISOString();
  await assert.rejects(buildNewPaidPlan(f), /stale/);
  f.evidence.capturedAt = new Date(f.inputs.now).toISOString();
  assert.equal(
    paidEvidenceSchema.safeParse(Object.assign({}, f.evidence, { coverage: [] })).success,
    false,
  );
  f.cardTesting.capturedAt = new Date(f.inputs.now - f.inputs.maxAgeMs - 1).toISOString();
  await assert.rejects(buildNewPaidPlan(f), /stale/);
  f.cardTesting.capturedAt = f.evidence.capturedAt;
  f.evidence.subjects.push(structuredClone(paidProof(f)));
  await assert.rejects(buildNewPaidPlan(f), /duplicate/);
});

await test("PII-free v2 receipt resolves only the hash-pinned frozen plan operation", async () => {
  const f = await newPaidFixture();
  const frozen = freezePaidPlan(await buildNewPaidPlan(f));
  const op = frozen.plan.ops[0];
  assert.ok(op);
  assert.deepEqual(parsePaidPlan(frozen.text, frozen.hash), frozen.plan);
  const changedPlan = structuredClone(frozen.plan);
  const changedOp = changedPlan.ops[0];
  assert.ok(changedOp?.kind === "create_user");
  changedOp.user.name = "Synthetic tampered plan";
  assert.throws(() => parsePaidPlan(canonicalBridge(changedPlan) + "\n", frozen.hash), /hash/);
  const receiptId = "00000000-0000-4000-8000-000000000001";
  const header = {
    type: "header",
    format: "egghead-new-paid-receipt/v2",
    receiptId,
    target: f.target,
    planHash: frozen.hash,
    startedAt: frozen.plan.generatedAt,
  };
  const entry = {
    userId: op.user.id,
    grantId: op.grant.id,
    emailHmac: await suppressionHmac(op.user.email, f.inputs.key),
    opHash: bridgeHash(canonicalBridge(op)),
    insertedAt: frozen.plan.generatedAt,
  };
  const serialize = (selected: typeof entry) =>
    [
      header,
      { type: "prepared", entry: selected },
      { type: "committed", userId: entry.userId, at: entry.insertedAt },
    ]
      .map(canonicalBridge)
      .join("\n") + "\n";
  const text = serialize(entry);
  assert.equal(text.includes(op.user.email), false);
  assert.equal(text.includes('"fields":'), false);
  assert.equal(text.includes('"railsUserId":'), false);
  assert.equal(text.includes('"op":'), false);
  const resolved = parsePaidReceipt(
    text,
    receiptId,
    bridgeHash(text),
    f.target,
    frozen.plan,
    frozen.hash,
  );
  assert.deepEqual(resolved.entries[0]?.op, op);
  assert.equal(resolved.entries[0]?.op.railsUserId, op.railsUserId);
  for (const patch of [
    { opHash: "0".repeat(64) },
    { grantId: "not-the-created-grant" },
    { userId: "not-the-plan-user" },
    { railsUserId: "999999" },
  ]) {
    const changed = serialize(Object.assign({}, entry, patch));
    assert.throws(() =>
      parsePaidReceipt(changed, receiptId, bridgeHash(changed), f.target, frozen.plan, frozen.hash),
    );
  }
  assert.throws(() =>
    parsePaidReceipt(text, receiptId, "0".repeat(64), f.target, frozen.plan, frozen.hash),
  );
  assert.throws(() =>
    parsePaidReceipt(text, receiptId, bridgeHash(text), f.target, frozen.plan, "0".repeat(64)),
  );
  assert.throws(() =>
    paidJournalEvent.parse({
      type: "prepared",
      entry: Object.assign({}, entry, { email: op.user.email }),
    }),
  );
  assert.throws(() =>
    paidJournalEvent.parse(Object.assign({}, header, { format: "egghead-new-paid-receipt/v1" })),
  );
});

/** The world after packet 2 applied its own plan: the new person and the exact
 * grant it wrote (no membership; the membership named in metadata). */
async function afterPacketTwo(
  edit: (grant: BridgeGrant) => BridgeGrant = (grant) => grant,
  fixture: () => ReturnType<typeof newPaidFixture> = newPaidFixture,
) {
  const f = await fixture();
  const op = (await buildNewPaidPlan(f)).ops[0];
  if (op?.kind !== "create_user") throw new Error("expected new-user proposal");
  // The subject every packet-1 check below looks for.
  assert.equal(op.railsUserId, "105");
  f.snapshot.users.push({
    id: op.user.id,
    email: op.user.email,
    legacyRailsUserId: op.railsUserId,
  });
  // The same world with no grant for the new person: their seat is a gap.
  const gap = (await bridgeMismatch(f)).paidUnderGrant;
  f.snapshot.entitlements.push(edit(op.grant));
  return { f, grant: op.grant, gap };
}
const withMetadata = (grant: BridgeGrant, metadata: Record<string, unknown>) =>
  Object.assign({}, grant, { metadata: Object.assign({}, grant.metadata, metadata) });

await test("a packet-2 individual's grant is not under-granted, and packet 1 never touches it", async () => {
  const { f, grant, gap } = await afterPacketTwo();
  assert.ok(gap > 0);
  assert.equal(grant.organizationMembershipId, null);
  assert.equal(grant.metadata["bridgeNewPaidIndividual"], true);
  assert.equal(typeof grant.metadata["bridgeMembershipId"], "string");
  assert.equal((await bridgeMismatch(f)).paidUnderGrant, gap - 1);
  // Packet 1 neither repairs it nor counts it as an add, extension or
  // shortening: it holds 105 as ambiguous, and only 101 to 104's basic
  // grants are adds.
  const plan = await buildBridgePlan(f);
  assert.deepEqual(
    plan.held.map((row) => [row.railsUserId, row.reason]),
    [["105", "ambiguous"]],
  );
  assert.equal(
    plan.ops.some((op) => op.subject.railsUserId === "105"),
    false,
  );
  assert.equal(
    plan.would.some((entry) => entry.subject.railsUserId === "105"),
    false,
  );
  assert.deepEqual(
    {
      add: plan.counts.add,
      extend: plan.counts.extend,
      shorten: plan.counts["would-shorten-or-end"],
      ambiguous: plan.counts.ambiguous,
    },
    { add: 4, extend: 0, shorten: 0, ambiguous: 1 },
  );
});

await test("a null membership stands in only for packet 2's exact individual shape", async (t) => {
  const cases: [string, (grant: BridgeGrant) => BridgeGrant][] = [
    [
      "the individual flag missing",
      (grant) => {
        const metadata = Object.assign({}, grant.metadata);
        delete metadata["bridgeNewPaidIndividual"];
        return Object.assign({}, grant, { metadata });
      },
    ],
    [
      // Packet 2's team shape, with the membership dropped.
      "the individual flag false",
      (grant) => withMetadata(grant, { bridgeNewPaidIndividual: false }),
    ],
    [
      "the individual flag a string",
      (grant) => withMetadata(grant, { bridgeNewPaidIndividual: "true" }),
    ],
    [
      "a row carrying another membership",
      (grant) => Object.assign({}, grant, { organizationMembershipId: "membership-other" }),
    ],
    [
      "another bridge membership",
      (grant) => withMetadata(grant, { bridgeMembershipId: "membership-other" }),
    ],
    [
      "no bridge membership",
      (grant) => {
        const metadata = Object.assign({}, grant.metadata);
        delete metadata["bridgeMembershipId"];
        return Object.assign({}, grant, { metadata });
      },
    ],
    [
      "a short expiry",
      (grant) =>
        Object.assign({}, grant, {
          expiresAt: new Date(Date.parse(grant.expiresAt ?? "") - 86_400_000).toISOString(),
        }),
    ],
    ["a wrong scope", (grant) => withMetadata(grant, { sellableId: "sellable-other" })],
    ["another user", (grant) => Object.assign({}, grant, { userId: "user-other" })],
    ["another source", (grant) => Object.assign({}, grant, { sourceId: "9002" })],
    [
      "a deleted grant",
      (grant) => Object.assign({}, grant, { deletedAt: new Date(PAID_NOW - 1000).toISOString() }),
    ],
  ];
  await sequenceBridge(cases, ([name, edit]) =>
    t.test(name, async () => {
      const { f, gap } = await afterPacketTwo(edit);
      assert.equal((await bridgeMismatch(f)).paidUnderGrant, gap);
    }),
  );
});

// Coverage counting accepts the packet-2 shape; packet 1 still does not. A row
// it would otherwise extend is held as ambiguous, never repaired.
await test("packet 1 holds a packet-2 individual that needs a change instead of repairing it", async () => {
  const { f } = await afterPacketTwo((grant) =>
    Object.assign({}, grant, {
      expiresAt: new Date(Date.parse(grant.expiresAt ?? "") - 86_400_000).toISOString(),
    }),
  );
  const plan = await buildBridgePlan(f);
  assert.equal(
    plan.ops.some((op) => op.subject.railsUserId === "105"),
    false,
  );
  assert.deepEqual(
    plan.held.filter((row) => row.railsUserId === "105").map((row) => row.reason),
    ["ambiguous"],
  );
});

// Astra (PR 227 r1): only packet 2's individual branch writes the flag true;
// its team branch keeps the membership. A real team grant with the membership
// stripped and the flag and membership id forged to match is still a gap.
// Both of packet 2's team shapes: more than one seat, or one seat shared by
// two members.
const teamShapes: [string, (f: Awaited<ReturnType<typeof newPaidFixture>>) => void][] = [
  [
    "two seats",
    (f) => {
      f.rails = Object.assign({}, f.rails, {
        subscriptions: f.rails.subscriptions.map((sub) => Object.assign({}, sub, { quantity: 2 })),
      });
      paidProof(f).railsQuantity = 2;
    },
  ],
  [
    "one seat, two members",
    (f) => {
      f.rails = Object.assign({}, f.rails, {
        subscriptions: f.rails.subscriptions.map((sub) =>
          Object.assign({}, sub, {
            members: [
              ...sub.members,
              {
                railsAccountUserId: "8004",
                railsUserId: "104",
                hasMemberRole: true,
                hasOwnerRole: false,
                createdAt: null,
              },
            ],
          }),
        ),
      });
      paidProof(f).railsAccountMemberCount = 2;
    },
  ],
];
await test("a team-shaped packet-2 grant with a forged individual flag stays under-granted", async (t) => {
  await sequenceBridge(teamShapes, ([name, shape]) =>
    t.test(name, async () => {
      const teamFixture = async () => {
        const f = await newPaidFixture();
        shape(f);
        return f;
      };
      const { f, grant, gap } = await afterPacketTwo((team) => {
        assert.notEqual(team.organizationMembershipId, null);
        assert.equal(team.metadata["bridgeNewPaidIndividual"], false);
        return Object.assign({}, team, {
          organizationMembershipId: null,
          metadata: Object.assign({}, team.metadata, {
            bridgeNewPaidIndividual: true,
            bridgeMembershipId: team.organizationMembershipId,
          }),
        });
      }, teamFixture);
      assert.ok(gap > 0);
      assert.equal(grant.metadata["bridgeNewPaidIndividual"], false);
      assert.equal((await bridgeMismatch(f)).paidUnderGrant, gap);
    }),
  );
});
