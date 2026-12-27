import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, stat, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { parseRailsAccessExport } from "../apps/web/src/access/rails-access-delta";
import {
  buildBridgePlan,
  bridgeMismatch,
  bridgeBinding,
  noneCanBeMade,
} from "../apps/web/src/access/access-bridge-plan";
import { liftedForAccount } from "../apps/web/src/access/account-lift";
import { applyBridgePlan, type BridgeStore } from "../apps/web/src/access/access-bridge-apply";
import {
  freezeBridgePlan,
  sameGrant,
  sequenceBridge,
  parseBridgePlan,
  pendingSchema,
  openSchema,
  type BridgeSnapshot,
  type BridgeInputs,
  type BridgePlan,
} from "../apps/web/src/access/access-bridge-model";
import {
  bridgeMysqlStore,
  readBridgeSnapshot,
  bridgeTarget,
  type BridgeDb,
} from "../apps/web/src/access/access-bridge-mysql";
import { backingGrant, ids, railsUser, NOW_ISO } from "./access-delta.fixtures";
import { privateBridgePath, writeBridgePrivate } from "./access-bridge";
import { privateScratchRoot } from "./private-scratch";

export const BRIDGE_NOW = Date.parse(NOW_ISO);
export const BRIDGE_KEY = "synthetic-only-bridge-hmac-key";
export const BRIDGE_TARGET = "a".repeat(64);
export async function bridgeFixture(now = BRIDGE_NOW) {
  const capturedAt = new Date(now).toISOString();
  const people = ["101", "102", "103", "104", "105"];
  const lines = [
    ...people.map((id) => railsUser(id)),
    ...people.slice(0, 4).map((railsUserId) => ({ kind: "basic_grant", railsUserId })),
    {
      kind: "subscription",
      railsAccountSubscriptionId: "9001",
      railsAccountId: "7001",
      accountName: "Synthetic team",
      accountSlug: null,
      accountGuid: null,
      status: "active",
      quantity: 2,
      currentPeriodStart: "2026-11-01T00:00:00Z",
      // Preserve whole-second Rails timestamps in the byte-for-byte packet-1 plan.
      currentPeriodEnd: new Date(now + 30 * 86_400_000).toISOString().replace(".000Z", "Z"),
      cancelAtPeriodEnd: false,
      createdAt: null,
      stripeCustomerIdPresent: true,
      stripeSubscriptionIdPresent: true,
      members: [
        {
          railsAccountUserId: "8005",
          railsUserId: "105",
          hasMemberRole: true,
          hasOwnerRole: false,
          createdAt: null,
        },
      ],
    },
    {
      kind: "manifest",
      format: "egghead-rails-access-export/v4",
      exportedAt: capturedAt,
      counts: {
        user: 5,
        basic_grant: 4,
        subscription: 1,
        role_grant: 0,
        purchase: 0,
        pro_holder: 0,
        backing_grant: 0,
      },
    },
  ];
  const rails = parseRailsAccessExport(lines.map((line) => JSON.stringify(line)).join("\n"));
  const canary = {
    email: "Canary@Example.test",
    hmac: await suppressionHmac("canary@example.test", BRIDGE_KEY),
  };
  const snapshot: BridgeSnapshot = {
    users: people.map((id) => ({
      id: ids.user(id),
      email: `u${id}@example.test`,
      legacyRailsUserId: id,
    })),
    entitlements: [],
    memberships: [
      {
        id: ids.membership("8005"),
        userId: ids.user("105"),
        organizationId: ids.org("7001"),
        role: "member",
        fields: {
          legacyRailsUserId: "105",
          legacyRailsAccountId: "7001",
          hasAccountMemberRole: true,
        },
      },
    ],
    organizationIds: [ids.org("7001")],
    suppressionHmacs: [canary.hmac],
    mappedSourceIds: [],
    handedOver: [],
    writerEnabled: false,
  };
  const inputs: BridgeInputs = {
    key: BRIDGE_KEY,
    now,
    maxAgeMs: 7_200_000,
    pending: {
      format: "egghead-bridge-pending/v1",
      generatedAt: capturedAt,
      coverage: ["queues", "scheduled", "retry", "dead"],
      hmacs: [],
    },
    open: { format: "egghead-bridge-open/v1", generatedAt: capturedAt, hmacs: [] },
    exhausted: { capturedAt, pairs: [] },
    canaries: [canary],
  };
  return { rails, snapshot, inputs, target: BRIDGE_TARGET };
}
export function memoryBridgeStore(snapshot: BridgeSnapshot, corruptReadback = false): BridgeStore {
  return {
    async transaction(work) {
      const before = structuredClone(snapshot.entitlements);
      try {
        return await work({
          snapshot: async () => snapshot,
          read: async (id) => {
            const row = snapshot.entitlements.find((item) => item.id === id) ?? null;
            return corruptReadback && row ? { ...row, sourceId: "corrupt-synthetic" } : row;
          },
          write: async (op) => {
            snapshot.entitlements = [
              ...snapshot.entitlements.filter((row) => row.id !== op.after.id),
              structuredClone(op.after),
            ];
            return "written";
          },
        });
      } catch (error) {
        snapshot.entitlements = before;
        throw error;
      }
    },
  };
}
async function runApply(
  plan: BridgePlan,
  f: Awaited<ReturnType<typeof bridgeFixture>>,
  overrides: Partial<Parameters<typeof applyBridgePlan>[0]> = {},
) {
  return applyBridgePlan({
    plan,
    rails: f.rails,
    target: f.target,
    store: memoryBridgeStore(f.snapshot),
    loadInputs: async () => f.inputs,
    apply: true,
    ...overrides,
  });
}

await test("fresh bridge adds only bound subject grants and existing team seats", async () => {
  const f = await bridgeFixture();
  const p = await buildBridgePlan(f);
  assert.equal(p.counts.add, 5);
  assert.ok(p.ops.some((op) => op.after.id === ids.seatEntitlement("9001", "8005")));
  assert.ok(p.ops.every((op) => op.after.userId));
  assert.equal(
    p.ops.some((op) => op.after.id === ids.subOrgEntitlement("9001", "7001")),
    false,
  );
  const result = await runApply(p, f);
  assert.equal(result.written, 5);
  assert.equal(result.readback, 5);
  const seat = f.snapshot.entitlements.find(
    (row) => row.sourceType === "rails_account_subscription",
  );
  assert.ok(seat);
  assert.equal(seat.organizationId, null);
  assert.equal(seat.metadata["bridgeOrganizationId"], ids.org("7001"));
  assert.equal((await bridgeMismatch(f)).alarm, false);
});

await test("a bare pro grant is never the bridge's to end, whatever became of the plan beside it", async () => {
  const f = await bridgeFixture();
  const railsUserId = "105";
  const row = {
    id: ids.backingEntitlement("rails_bare_pro_active", railsUserId, railsUserId),
    entitlementType: "egghead_all_access_subscription",
    userId: ids.user(railsUserId),
    organizationId: null,
    organizationMembershipId: null,
    sourceType: "rails_bare_pro_active",
    sourceId: railsUserId,
    metadata: { railsUserId },
    expiresAt: null,
    createdAt: null,
    deletedAt: null,
  };
  const over = new Date(BRIDGE_NOW - 400 * 86_400_000).toISOString();
  const daily = async (sourceType: string | null, status: string, mappedSourceIds: string[]) => {
    const input = {
      ...f,
      rails: {
        ...f.rails,
        subscriptions: f.rails.subscriptions.map((sub) =>
          Object.assign({}, sub, { status, currentPeriodEnd: over }),
        ),
      },
      snapshot: {
        ...f.snapshot,
        entitlements: sourceType === null ? [] : [Object.assign({}, row, { sourceType })],
        mappedSourceIds,
      },
    };
    const { ops, counts } = await buildBridgePlan(input);
    return { ops, counts, mismatch: await bridgeMismatch(input) };
  };
  const cases = ["active", "past_due"].flatMap((status) =>
    [[], ["9001"]].map((mapped) => [status, mapped] as const),
  );
  const all = (sourceType: string | null) =>
    Promise.all(cases.map(([status, mapped]) => daily(sourceType, status, mapped)));
  assert.deepEqual(await all("rails_bare_pro_active"), await all(null));
  // Another Rails grant in the same place is listed to end, so this test can fail.
  const other = await daily("rails_legacy_subscription", "active", []);
  assert.equal(other.counts["would-shorten-or-end"], 1);
});

await test("all suppression rows, including lifted, are exclusions; pending and open asks also hold", async () => {
  const f = await bridgeFixture();
  f.snapshot.suppressionHmacs.push(await suppressionHmac("u101@example.test", BRIDGE_KEY));
  f.inputs.pending.hmacs.push(await suppressionHmac("u102@example.test", BRIDGE_KEY));
  f.inputs.open.hmacs.push(await suppressionHmac("u103@example.test", BRIDGE_KEY));
  const p = await buildBridgePlan(f);
  assert.equal(p.counts["excluded-suppressed"], 1);
  assert.equal(p.counts["excluded-pending"], 1);
  assert.equal(p.counts["excluded-open"], 1);
  assert.equal(p.counts.add, 2);
  for (const id of ["101", "102", "103"])
    assert.equal(
      p.ops.some((op) => op.subject.railsUserId === id),
      false,
    );
});

await test("source-bound returned account lifts allow bridge access but retain pending and open exclusions", async () => {
  const f = await bridgeFixture();
  const hash = await suppressionHmac("u101@example.test", BRIDGE_KEY);
  f.snapshot.suppressionHmacs.push(hash);
  Object.assign(f.snapshot, {
    accountLifts: [
      {
        hmac: hash,
        liftedAt: NOW_ISO,
        railsReturnedAt: NOW_ISO,
        railsReturnedUserId: "101",
        reErasedAt: null,
      },
    ],
  });
  const planned = await buildBridgePlan(f);
  assert.equal(
    planned.ops.some((op) => op.subject.railsUserId === "101"),
    true,
  );
  f.inputs.pending.hmacs.push(hash);
  assert.equal(
    (await buildBridgePlan(f)).ops.some((op) => op.subject.railsUserId === "101"),
    false,
  );
  f.inputs.pending.hmacs = [];
  f.inputs.open.hmacs.push(hash);
  assert.equal(
    (await buildBridgePlan(f)).ops.some((op) => op.subject.railsUserId === "101"),
    false,
  );
});
await test("bridge locking apply rechecks a re-armed lift and will not borrow another Rails source lift", async () => {
  const f = await bridgeFixture();
  const hash = await suppressionHmac("u101@example.test", BRIDGE_KEY);
  f.snapshot.suppressionHmacs.push(hash);
  Object.assign(f.snapshot, {
    accountLifts: [
      {
        hmac: hash,
        liftedAt: NOW_ISO,
        railsReturnedAt: NOW_ISO,
        railsReturnedUserId: "101",
        reErasedAt: null,
      },
    ],
  });
  const frozen = freezeBridgePlan(await buildBridgePlan(f));
  assert.equal(
    frozen.plan.ops.some((op) => op.subject.railsUserId === "101"),
    true,
  );
  Object.assign(f.snapshot, { accountLifts: [] });
  await applyBridgePlan({
    plan: frozen.plan,
    rails: f.rails,
    target: f.target,
    store: memoryBridgeStore(f.snapshot),
    loadInputs: async () => f.inputs,
    apply: true,
  });
  assert.equal(
    f.snapshot.entitlements.some((op) => op.userId === ids.user("101")),
    false,
  );
  Object.assign(f.snapshot, {
    accountLifts: [
      {
        hmac: hash,
        liftedAt: NOW_ISO,
        railsReturnedAt: NOW_ISO,
        railsReturnedUserId: "999",
        reErasedAt: null,
      },
    ],
  });
  assert.equal(
    (await buildBridgePlan(f)).ops.some((op) => op.subject.railsUserId === "101"),
    false,
  );
});

await test("a lift opens its own address only, never the account's other blocked one", async () => {
  const f = await bridgeFixture();
  const hash = await suppressionHmac("u101@example.test", BRIDGE_KEY);
  f.snapshot.suppressionHmacs.push(hash);
  const lift = {
    liftedAt: NOW_ISO,
    railsReturnedAt: NOW_ISO,
    railsReturnedUserId: "101",
    reErasedAt: null,
  };
  const opens = async (hmac: string) => {
    Object.assign(f.snapshot, { accountLifts: [{ ...lift, hmac }] });
    const plan = await buildBridgePlan(f);
    return plan.ops.some((op) => op.subject.railsUserId === "101");
  };
  assert.equal(await opens(await suppressionHmac("u101-old@example.test", BRIDGE_KEY)), false);
  assert.equal(await opens(hash), true);
});
const at = (seconds: number) => new Date(seconds * 1000).toISOString();
await test("a lift needs readable past times and no erasure since", () => {
  const lift = {
    liftedAt: at(300),
    railsReturnedAt: at(100),
    railsReturnedUserId: "20",
    reErasedAt: null,
  };
  const open = (change: Partial<Parameters<typeof liftedForAccount>[0]>, now = 500) =>
    liftedForAccount({ ...lift, ...change }, "20", now * 1000);
  assert.equal(open({}), true);
  assert.equal(open({ reErasedAt: at(50) }), true);
  assert.equal(open({}, 300), true);
  assert.equal(open({ railsReturnedAt: at(500) }), true);
  const refused: Parameters<typeof open>[0][] = [
    { railsReturnedUserId: "21" },
    { liftedAt: "unreadable" },
    { liftedAt: at(501) },
    { railsReturnedAt: "unreadable" },
    { railsReturnedAt: at(501) },
    { reErasedAt: "unreadable" },
    // Erased after the return, then after the lift. Equal times refuse too.
    { reErasedAt: at(200) },
    { reErasedAt: at(100) },
    { liftedAt: at(100), railsReturnedAt: at(300), reErasedAt: at(200) },
    { liftedAt: at(100), railsReturnedAt: at(300), reErasedAt: at(100) },
  ];
  for (const change of refused) assert.equal(open(change), false, JSON.stringify(change));
});

await test("scrubbed Rails row cannot regrant the original CB address through the Rails id", async () => {
  const f = await bridgeFixture();
  f.rails = {
    ...f.rails,
    users: f.rails.users.map((u) =>
      u.railsUserId === "101" ? { ...u, email: "scrubbed@example.test" } : u,
    ),
  };
  const p = await buildBridgePlan(f);
  assert.equal(p.counts.unmatched, 1);
  assert.equal(
    p.ops.some((op) => op.subject.railsUserId === "101"),
    false,
  );
  const cb = f.snapshot.users[0];
  assert.ok(cb);
  assert.equal(
    bridgeBinding(cb, { ...f.rails, users: f.rails.users.filter((u) => u.railsUserId !== "101") }),
    "unmatched",
  );
  assert.equal(
    bridgeBinding(cb, {
      ...f.rails,
      users: f.rails.users.map((u) =>
        u.railsUserId === "101" ? Object.assign({}, u, { email: null }) : u,
      ),
    }),
    "unmatched",
  );
});

await test("a copied Rails scrub address is never a real bound identity", async () => {
  const f = await bridgeFixture();
  const scrub = "user_101_abcdef12@example.com";
  f.rails = {
    ...f.rails,
    users: f.rails.users.map((u) =>
      u.railsUserId === "101" ? Object.assign({}, u, { email: scrub }) : u,
    ),
  };
  f.snapshot.users = f.snapshot.users.map((u) =>
    u.legacyRailsUserId === "101" ? Object.assign({}, u, { email: scrub }) : u,
  );
  const p = await buildBridgePlan(f);
  assert.equal(p.counts.unmatched, 1);
  assert.equal(
    p.ops.some((op) => op.subject.railsUserId === "101"),
    false,
  );
});

await test("email-only and duplicate bindings are not identities to create or repair", async () => {
  const f = await bridgeFixture();
  const first = f.snapshot.users[0];
  assert.ok(first);
  f.snapshot.users.push({ ...first, id: "duplicate-synthetic" });
  f.snapshot.users = f.snapshot.users.map((u) =>
    u.legacyRailsUserId === "102" ? { ...u, legacyRailsUserId: null } : u,
  );
  const p = await buildBridgePlan(f);
  assert.equal(p.counts.ambiguous, 2);
  assert.ok(p.counts.unmatched >= 1);
  assert.equal(
    p.ops.some((op) => ["101", "102"].includes(op.subject.railsUserId)),
    false,
  );
});

await test("unmatched paid seats have a distinct count and a private Support priority marker", async () => {
  const f = await bridgeFixture();
  f.snapshot.users = f.snapshot.users.filter((user) => user.legacyRailsUserId !== "105");
  const p = await buildBridgePlan(f);
  assert.equal(p.unmatchedPaid, 1);
  const subject = p.held.find((row) => row.railsUserId === "105");
  assert.equal(subject?.reason, "unmatched");
  assert.equal(subject?.paidSubscription, true);
  assert.equal(
    p.ops.some((op) => op.subject.railsUserId === "105"),
    false,
  );
});

await test("canonical HMAC canary proves key, normalization and table coverage", async () => {
  const f = await bridgeFixture();
  await assert.rejects(
    buildBridgePlan({ ...f, inputs: { ...f.inputs, key: "wrong-key" } }),
    /canary/,
  );
  await assert.rejects(buildBridgePlan({ ...f, inputs: { ...f.inputs, key: "" } }), /key missing/);
  await assert.rejects(
    buildBridgePlan({ ...f, snapshot: { ...f.snapshot, suppressionHmacs: [] } }),
    /canary/,
  );
  await assert.rejects(buildBridgePlan({ ...f, inputs: { ...f.inputs, canaries: [] } }));
  f.inputs.canaries[0] = {
    email: "\0\tCANARY@example.test\r ",
    hmac: await suppressionHmac("canary@example.test", BRIDGE_KEY),
  };
  await buildBridgePlan(f);
});

await test("stale or future export, stale pending evidence, missing dead-set coverage, missing open list refuse", async () => {
  const f = await bridgeFixture();
  await assert.rejects(
    buildBridgePlan({ ...f, inputs: { ...f.inputs, now: BRIDGE_NOW + 7_200_001 } }),
    /stale/,
  );
  await assert.rejects(
    buildBridgePlan({ ...f, inputs: { ...f.inputs, now: BRIDGE_NOW - 1 } }),
    /future/,
  );
  await assert.rejects(
    buildBridgePlan({ ...f, inputs: { ...f.inputs, now: BRIDGE_NOW + 300_001 } }),
    /stale/,
  );
  assert.equal(
    pendingSchema.safeParse({ ...f.inputs.pending, coverage: ["queues", "scheduled", "retry"] })
      .success,
    false,
  );
  assert.equal(openSchema.safeParse(undefined).success, false);
});

await test("mapped grants untouched even with writer off, with the seven-day lapse count", async () => {
  const f = await bridgeFixture();
  const draft = await buildBridgePlan(f);
  const seat = draft.ops.find((op) => op.subject.railsUserId === "105");
  assert.ok(seat);
  f.snapshot.entitlements.push({ ...seat.after, expiresAt: "2026-11-20T12:00:00.000Z" });
  f.snapshot.mappedSourceIds = ["9001"];
  const p = await buildBridgePlan(f);
  assert.equal(p.counts["writer-owned-skipped"], 1);
  assert.equal(p.mappedExpiringWriterOff, 1);
  assert.equal(
    p.ops.some((op) => op.subject.railsUserId === "105"),
    false,
  );
  f.snapshot.writerEnabled = true;
  assert.equal((await buildBridgePlan(f)).mappedExpiringWriterOff, 0);
});

await test("exhausted-retry sources are held, including newly supplied pairs at apply", async () => {
  const f = await bridgeFixture();
  const p = await buildBridgePlan(f);
  f.inputs.exhausted.pairs = [
    { stripeSubscriptionId: "sub_synthetic_exhausted", railsAccountSubscriptionId: "9001" },
  ];
  const result = await runApply(p, f);
  assert.equal(result.exhausted, 1);
  assert.equal(result.written, 4);
  const held = await buildBridgePlan(f);
  assert.equal(held.counts["excluded-exhausted"], 1);
  assert.equal(held.ops.length, 0);
  assert.equal((await bridgeMismatch(f)).paidUnderGrant, 0);
  f.inputs.exhausted.pairs.push({
    stripeSubscriptionId: "sub_synthetic_outside",
    railsAccountSubscriptionId: "9999",
  });
  assert.equal((await buildBridgePlan(f)).exhaustedOutsideScope, 1);
  f.inputs.exhausted.pairs.push({
    stripeSubscriptionId: "sub_synthetic_exhausted",
    railsAccountSubscriptionId: "9998",
  });
  await assert.rejects(buildBridgePlan(f), /ambiguous exhausted/);
});

await test("exhausted-retry capture must precede Rails snapshot and stay fresh", async () => {
  const f = await bridgeFixture();
  f.inputs.exhausted.capturedAt = new Date(BRIDGE_NOW + 1).toISOString();
  f.inputs.now++;
  await assert.rejects(buildBridgePlan(f), /later than Rails/);
  f.inputs.exhausted.capturedAt = new Date(BRIDGE_NOW - 7_200_001).toISOString();
  await assert.rejects(buildBridgePlan(f), /stale/);
});

await test("a source mapped between scheduled runs is skipped by the second run", async () => {
  const f = await bridgeFixture();
  await runApply(await buildBridgePlan(f), f);
  f.snapshot.mappedSourceIds.push("9001");
  f.rails = {
    ...f.rails,
    subscriptions: f.rails.subscriptions.map((sub) =>
      Object.assign({}, sub, { currentPeriodEnd: "2027-01-19T12:00:00Z" }),
    ),
  };
  const next = await buildBridgePlan(f);
  assert.equal(next.counts["writer-owned-skipped"], 1);
  assert.equal(next.ops.length, 0);
});

await test("seat removal only signals and never ends its direct grant; lingering reach alarms", async () => {
  const f = await bridgeFixture();
  const initial = await buildBridgePlan(f);
  await runApply(initial, f);
  f.rails = {
    ...f.rails,
    subscriptions: f.rails.subscriptions.map((s) => ({
      ...s,
      members: s.members.map((m) => ({ ...m, hasMemberRole: false })),
    })),
  };
  const p = await buildBridgePlan(f);
  assert.equal(p.counts["would-shorten-or-end"], 1);
  assert.equal(p.would[0]?.reason, "seat-removal");
  assert.equal(p.ops.length, 0);
  assert.equal(p.counts.unchanged, 4);
  const beforeRemoval = structuredClone(f.snapshot.entitlements);
  await runApply(p, f);
  assert.deepEqual(f.snapshot.entitlements, beforeRemoval);
  assert.equal((await bridgeMismatch(f)).wouldShortenOrEnd, 1);
  const oldSeat = initial.ops.find((op) => op.subject.railsUserId === "105");
  assert.ok(oldSeat);
  f.snapshot.entitlements.push({
    ...oldSeat.after,
    id: ids.subOrgEntitlement("9001", "7001"),
    userId: null,
    organizationId: ids.org("7001"),
    organizationMembershipId: null,
  });
  assert.ok((await bridgeMismatch(f)).sharedReach > 0);
});

await test("missing or drifted existing team membership is ambiguous and never created", async () => {
  const f = await bridgeFixture();
  f.snapshot.memberships = [];
  const p = await buildBridgePlan(f);
  assert.equal(p.counts.ambiguous, 1);
  assert.equal(
    p.ops.some((op) => op.subject.railsUserId === "105"),
    false,
  );
  assert.ok((await bridgeMismatch(f)).paidUnderGrant > 0);
});

await test("existing shared seat scope is preserved; excluded or nonpaying flagged peers hold expiry writes", async () => {
  const f = await bridgeFixture();
  const baseline = await buildBridgePlan(f);
  await runApply(baseline, f);
  f.snapshot.entitlements = f.snapshot.entitlements.map((row) =>
    row.sourceType === "rails_account_subscription"
      ? Object.assign({}, row, {
          organizationId: ids.org("7001"),
          expiresAt: "2026-11-20T12:00:00.000Z",
        })
      : row,
  );
  const safe = await buildBridgePlan(f);
  assert.equal(safe.counts.extend, 1);
  assert.equal(safe.ops[0]?.after.organizationId, ids.org("7001"));
  f.snapshot.memberships.push({
    id: "synthetic-extra-member",
    organizationId: ids.org("7001"),
    userId: ids.user("104"),
    role: "member",
    fields: {
      hasAccountMemberRole: "true",
      legacyRailsUserId: "104",
      legacyRailsAccountId: "7001",
    },
  });
  const held = await buildBridgePlan(f);
  assert.equal(held.counts.ambiguous, 1);
  assert.equal(held.counts.extend, 0);
  assert.ok((await bridgeMismatch(f)).sharedReach > 0);
  const before = structuredClone(f.snapshot.entitlements);
  assert.equal((await runApply(safe, f)).heldCount, 1);
  assert.deepEqual(f.snapshot.entitlements, before);
});

await test("expiry refresh, unchanged and idempotent rerun", async () => {
  const f = await bridgeFixture();
  const p = await buildBridgePlan(f);
  await runApply(p, f);
  assert.equal((await runApply(p, f)).written, 0);
  assert.equal((await runApply(p, f)).alreadyApplied, 5);
  assert.equal((await buildBridgePlan(f)).ops.length, 0);
  f.snapshot.entitlements = f.snapshot.entitlements.map((row) =>
    row.sourceType === "rails_account_subscription"
      ? { ...row, expiresAt: "2026-11-20T12:00:00.000Z" }
      : row,
  );
  const refresh = await buildBridgePlan(f);
  assert.equal(refresh.counts.extend, 1);
  await runApply(refresh, f);
  assert.equal((await buildBridgePlan(f)).ops.length, 0);
});

await test("apply rechecks new pending/open/suppression exclusions and new writer mappings", async () => {
  const f = await bridgeFixture();
  const p = await buildBridgePlan(f);
  f.inputs.pending.hmacs.push(await suppressionHmac("u101@example.test", BRIDGE_KEY));
  f.inputs.open.hmacs.push(await suppressionHmac("u102@example.test", BRIDGE_KEY));
  f.snapshot.suppressionHmacs.push(await suppressionHmac("u103@example.test", BRIDGE_KEY));
  f.snapshot.mappedSourceIds.push("9001");
  const result = await runApply(p, f, { batchSize: 1 });
  assert.equal(result.excluded, 3);
  assert.equal(result.writerOwned, 1);
  assert.equal(result.written, 1);
});

await test("dry run, target binding, drift and readback rollback", async () => {
  const f = await bridgeFixture();
  const p = await buildBridgePlan(f);
  assert.equal((await runApply(p, f, { apply: false })).written, 0);
  assert.equal(f.snapshot.entitlements.length, 0);
  await assert.rejects(runApply(p, f, { target: "wrong-target" }), /target/);
  await assert.rejects(runApply(p, f, { store: memoryBridgeStore(f.snapshot, true) }), /readback/);
  assert.equal(f.snapshot.entitlements.length, 0);
  const first = p.ops[0];
  assert.ok(first);
  f.snapshot.entitlements.push({ ...first.after, sourceId: "drifted-synthetic" });
  await assert.rejects(runApply(p, f), /drift/);
});

await test("frozen plan hash covers source, target, policy and ops", async () => {
  const f = await bridgeFixture();
  const file = freezeBridgePlan(await buildBridgePlan(f));
  assert.deepEqual(parseBridgePlan(file.text, file.hash), file.plan);
  for (const replacement of [
    file.text.replace(BRIDGE_TARGET, "b".repeat(64)),
    file.text.replace('"add"', '"end"'),
  ])
    assert.throws(() => parseBridgePlan(replacement, file.hash));
});

await test("any live grant on a suppressed subject alarms, including native and org reach", async () => {
  const f = await bridgeFixture();
  const p = await buildBridgePlan(f);
  await runApply(p, f);
  f.snapshot.suppressionHmacs.push(await suppressionHmac("u105@example.test", BRIDGE_KEY));
  const seat = f.snapshot.entitlements.find((row) => row.userId === ids.user("105"));
  assert.ok(seat);
  f.snapshot.entitlements.push({
    ...seat,
    id: "synthetic-native",
    sourceType: "stripe_subscription",
  });
  f.snapshot.entitlements.push({
    ...seat,
    id: "synthetic-org",
    userId: null,
    organizationId: ids.org("7001"),
    organizationMembershipId: null,
  });
  const alarm = await bridgeMismatch(f);
  assert.equal(alarm.suppressedGrants, 3);
  assert.ok(alarm.sharedReach > 0);
  assert.equal(/example|eh_user|9001|hmac/.test(JSON.stringify(alarm)), false);
});

await test("private files are exclusive, 0600 and outside repository, including symlink parents", async () => {
  const dir = await mkdtemp(resolve(await privateScratchRoot(), "access-bridge-test-"));
  const root = resolve(dir, "repo");
  await mkdir(root);
  await symlink(root, resolve(dir, "repo-link"));
  await assert.rejects(privateBridgePath(resolve(root, "held.json"), root), /repository/);
  await assert.rejects(privateBridgePath(resolve(dir, "repo-link/held.json"), root), /repository/);
  const file = resolve(dir, "held.json");
  await writeBridgePrivate(file, "[]\n");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(writeBridgePrivate(file, "overwrite"));
  assert.equal(await readFile(file, "utf8"), "[]\n");
});

await test("target pins reader and writer identities; local non-test targets refused", () => {
  const base = "mysql://reader:synthetic@127.0.0.1:3307/bridge_test";
  assert.notEqual(
    bridgeTarget(base, "reader", "writer").hash,
    bridgeTarget(base, "other-reader", "writer").hash,
  );
  assert.throws(() => bridgeTarget("mysql://reader@127.0.0.1/production", "reader", "writer"));
});

await test("missing suppression/map table or any query error refuses snapshot", async () => {
  const db: BridgeDb = {
    execute: async () => {
      throw new Error("synthetic query error");
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
  };
  await assert.rejects(readBridgeSnapshot(db, false), /query error/);
});

await test("SQL adapter rolls back readback failure and never writes an identity table", async () => {
  const sql: string[] = [];
  const db: BridgeDb = {
    execute: async (statement) => {
      sql.push(statement);
      throw new Error("synthetic query error");
    },
    beginTransaction: async () => {
      sql.push("BEGIN");
    },
    commit: async () => {
      sql.push("COMMIT");
    },
    rollback: async () => {
      sql.push("ROLLBACK");
    },
  };
  const f = await bridgeFixture();
  await assert.rejects(
    runApply(await buildBridgePlan(f), f, { store: bridgeMysqlStore(db, false) }),
  );
  assert.equal(sql.at(-1), "ROLLBACK");
  assert.equal(
    sql.some((s) => /INSERT|UPDATE|DELETE/.test(s.replaceAll("FOR UPDATE", ""))),
    false,
  );
});

await test("shortenings and NULL replacement are signals only; dated-to-NULL has its own Support hold", async () => {
  const f = await bridgeFixture();
  await runApply(await buildBridgePlan(f), f);
  const seat = f.snapshot.entitlements.find(
    (row) => row.sourceType === "rails_account_subscription",
  );
  assert.ok(seat);
  await sequenceBridge(["2026-12-30T00:00:00.000Z", null], async (expiry) => {
    seat.expiresAt = expiry;
    const before = structuredClone(f.snapshot.entitlements);
    const plan = await buildBridgePlan(f);
    assert.equal(plan.ops.length, 0);
    assert.equal(plan.counts["would-shorten-or-end"], 1);
    assert.equal(plan.would[0]?.reason, "shortening");
    assert.equal((await runApply(plan, f)).written, 0);
    assert.deepEqual(f.snapshot.entitlements, before);
  });
  seat.expiresAt = "2026-12-19T12:00:00.000Z";
  const basic = f.snapshot.entitlements.find((row) => row.userId === ids.user("104"));
  assert.ok(basic);
  basic.expiresAt = "2026-12-01T00:00:00.000Z";
  const permanent = await buildBridgePlan(f);
  assert.equal(permanent.ops.length, 0);
  assert.equal(permanent.counts.would_become_open_ended, 1);
  assert.equal(
    permanent.held.find((row) => row.userId === basic.userId)?.reason,
    "would_become_open_ended",
  );
  assert.equal((await bridgeMismatch(f)).wouldBecomeOpenEnded, 1);
});

await test("pending and open custody are reread immediately before commit; any new exclusion rolls the batch back", async () => {
  await sequenceBridge(["pending", "open"] as const, async (kind) => {
    const f = await bridgeFixture();
    const plan = await buildBridgePlan(f);
    const subject = plan.ops[0];
    assert.ok(subject);
    const hmac = await suppressionHmac(subject.subject.email, f.inputs.key);
    let captures = 0;
    await assert.rejects(
      runApply(plan, f, {
        loadInputs: async () => {
          captures++;
          const frame = structuredClone(f.inputs);
          if (captures === 3) frame[kind].hmacs.push(hmac);
          return frame;
        },
      }),
      /before commit/,
    );
    assert.equal(captures, 3);
    assert.equal(f.snapshot.entitlements.length, 0);
  });
});

await test("every nonempty batch gets both custody reads; a SQL guard miss is a reasoned hold", async () => {
  const f = await bridgeFixture();
  const plan = await buildBridgePlan(f);
  let captures = 0;
  await runApply(plan, f, {
    batchSize: 2,
    loadInputs: async () => {
      captures++;
      return structuredClone(f.inputs);
    },
  });
  assert.equal(captures, 7);
  const empty = await bridgeFixture();
  const base = memoryBridgeStore(empty.snapshot);
  const guarded: BridgeStore = {
    transaction: (work) => base.transaction((tx) => work({ ...tx, write: async () => "held" })),
  };
  const held = await runApply(await buildBridgePlan(empty), empty, { store: guarded });
  assert.equal(held.written, 0);
  assert.equal(held.heldCount, 5);
  assert.ok(held.held.every((row) => row.detail === "sql-boundary-or-scope-guard"));
});

await test("op schema rejects organization adds and every extension scope change", async () => {
  const f = await bridgeFixture();
  const additions = await buildBridgePlan(f);
  const badAdd = structuredClone(additions);
  const added = badAdd.ops[0];
  assert.ok(added);
  added.after.organizationId = ids.org("7001");
  assert.throws(() => freezeBridgePlan(badAdd), /subject-only/);
  await runApply(additions, f);
  const seat = f.snapshot.entitlements.find(
    (row) => row.sourceType === "rails_account_subscription",
  );
  assert.ok(seat);
  seat.expiresAt = "2026-11-20T12:00:00.000Z";
  const extension = await buildBridgePlan(f);
  assert.equal(extension.ops.length, 1);
  (
    [
      "organizationId",
      "organizationMembershipId",
      "userId",
      "sourceType",
      "sourceId",
      "entitlementType",
    ] as const
  ).forEach((field) => {
    const invalid = structuredClone(extension);
    const op = invalid.ops[0];
    assert.ok(op);
    op.after[field] = "synthetic-scope-drift";
    assert.throws(() => freezeBridgePlan(invalid), /subject-only/);
  });
  const invalidMetadata = structuredClone(extension);
  const modified = invalidMetadata.ops[0];
  assert.ok(modified);
  modified.after.metadata = Object.assign({}, modified.after.metadata, {
    bridgeOrganizationId: ids.org("7999"),
  });
  assert.throws(() => freezeBridgePlan(invalidMetadata), /unchanged scope/);
});

await test("equivalent expiry instants are unchanged regardless of ISO spelling", async () => {
  const f = await bridgeFixture();
  const original = await buildBridgePlan(f);
  await runApply(original, f);
  const seat = f.snapshot.entitlements.find(
    (row) => row.sourceType === "rails_account_subscription",
  );
  assert.ok(seat);
  const expected = original.ops.find((op) => op.after.id === seat.id);
  assert.ok(expected);
  seat.expiresAt = "2026-12-19T04:00:00-08:00";
  assert.equal(sameGrant(seat, expected.after), true);
  const plan = await buildBridgePlan(f);
  assert.equal(plan.counts.unchanged, 5);
  assert.equal(plan.ops.length, 0);
  assert.equal((await runApply(original, f)).alreadyApplied, 5);
});

const readMapped = (sourceId: string) =>
  readBridgeSnapshot(
    {
      execute: async (sql) => [sql.includes("FROM GrantSubscriptionMap") ? [{ sourceId }] : [], []],
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
    },
    false,
  );
await test("writer map identifiers are exact canonical decimal strings, never trimmed or normalized", async () => {
  assert.deepEqual((await readMapped("9001")).mappedSourceIds, ["9001"]);
  assert.deepEqual((await readMapped("9007199254740993")).mappedSourceIds, ["9007199254740993"]);
  await assert.rejects(readMapped("09001"));
  await assert.rejects(readMapped("9001 "));
  await assert.rejects(readMapped("SUB_9001"));
});

/** Person 105's old subscription, on the same Stripe customer as their account's plan. */
function withOldPlan(
  f: Awaited<ReturnType<typeof bridgeFixture>>,
  running = true,
  match: Parameters<typeof backingGrant>[4] = {},
) {
  const old = backingGrant(
    "legacy_subscription",
    "7801",
    "105",
    { currentPeriodEnd: "2026-12-10" },
    { railsAccountIds: ["7001"], accountSubscriptionOnRecord: true, ...match },
  );
  const { kind: _kind, ...manifest } = f.rails.manifest;
  const lines = [
    ...f.rails.users,
    ...f.rails.basicGrants,
    ...(running ? f.rails.subscriptions : []),
    { kind: "pro_holder", railsUserId: "105" },
    old,
    {
      kind: "manifest",
      ...manifest,
      counts: {
        ...manifest.counts,
        subscription: running ? 1 : 0,
        pro_holder: 1,
        backing_grant: 1,
      },
    },
  ];
  return {
    ...f,
    rails: parseRailsAccessExport(lines.map((line) => JSON.stringify(line)).join("\n")),
  };
}
const oldGrant = (
  deletedAt: string | null,
  revokedReason = "covered_by_account_grant",
): BridgeSnapshot["entitlements"][number] => ({
  id: ids.backingEntitlement("rails_legacy_subscription", "7801", "105"),
  entitlementType: "egghead_all_access_subscription",
  userId: ids.user("105"),
  organizationId: null,
  organizationMembershipId: null,
  sourceType: "rails_legacy_subscription",
  sourceId: "7801:105",
  metadata: { railsUserId: "105", ...(deletedAt === null ? {} : { revokedReason }) },
  expiresAt: null,
  deletedAt,
});
const legacyOps = (plan: BridgePlan) =>
  plan.ops.filter((op) => op.after.sourceType === "rails_legacy_subscription");
const legacyList = (draft: Awaited<ReturnType<typeof buildBridgePlan>>) =>
  draft.legacyReview.map((entry) => [entry.railsSourceId, entry.userId, entry.reason, entry.row]);

/** The bridge's plan and alarm writes no old grant and stays quiet. */
async function assertNotWritten(
  running: boolean,
  row: ReturnType<typeof oldGrant> | null,
  listed: string | null = null,
  match: Parameters<typeof backingGrant>[4] = {},
) {
  const f = withOldPlan(await bridgeFixture(), running, match);
  if (row) f.snapshot.entitlements.push(row);
  const plan = await buildBridgePlan(f);
  assert.deepEqual(legacyOps(plan), []);
  assert.deepEqual(
    legacyList(plan),
    listed === null ? [] : [["7801", ids.user("105"), listed, "not_given"]],
  );
  assert.equal(plan.counts.ambiguous, 0);
  await runApply(plan, f);
  assert.equal((await bridgeMismatch(f)).alarm, false);
}

await test("the bridge never writes an old grant the account grant covers, new or closed", async () => {
  const closed = oldGrant("2026-11-01T00:00:00.000Z");
  await assertNotWritten(true, null);
  await assertNotWritten(true, closed);
  // The account plan has ended since: the closed grant still stays closed.
  await assertNotWritten(false, closed, "account_plan_ended");
  // So does one that was closed for another reason, or never made.
  await assertNotWritten(false, oldGrant(closed.deletedAt, "expired"), "account_plan_ended");
  await assertNotWritten(false, null, "account_plan_ended");
});

await test("the bridge never gives back a grant closed as covered, whatever the match says now", async () => {
  const closed = oldGrant("2026-11-01T00:00:00.000Z");
  await assertNotWritten(true, closed, "different_customer", {
    railsAccountIds: [],
    accountSubscriptionOnRecord: false,
  });
  await assertNotWritten(true, closed, "no_stripe_customer", {
    stripeCustomerIdPresent: false,
    railsAccountIds: [],
    accountSubscriptionOnRecord: false,
  });
  await assertNotWritten(true, closed, "shared_customer", { railsAccountIds: ["7001", "7009"] });
});

await test("the bridge writes the old grant when the account grant can't be written, and says so", async () => {
  // Person 105 has no team membership in CourseBuilder, and the bridge never makes one.
  const f = withOldPlan(await bridgeFixture());
  f.snapshot.memberships = [];
  const plan = await buildBridgePlan(f);
  assert.deepEqual(
    legacyOps(plan).map((op) => [op.kind, op.after.userId, op.after.expiresAt]),
    [["add", ids.user("105"), null]],
  );
  assert.equal(
    plan.ops.some((op) => op.after.sourceType === "rails_account_subscription"),
    false,
  );
  assert.deepEqual(legacyList(plan), [
    ["7801", ids.user("105"), "account_grant_missing", "granted"],
  ]);
  const applied = await runApply(plan, f);
  assert.equal(applied.heldCount, 0);
  assert.equal(applied.written, plan.ops.length);
  // The next run leaves it: the import closes it once the account grant is there.
  const next = await buildBridgePlan(f);
  assert.deepEqual(next.ops, []);
  assert.deepEqual(legacyList(next), []);
});

await test("an account grant that turns up before the apply takes the old grant's place", async () => {
  const f = withOldPlan(await bridgeFixture());
  const memberships = f.snapshot.memberships;
  const seat = (await buildBridgePlan(f)).ops.find(
    (op) => op.after.sourceType === "rails_account_subscription",
  )?.after;
  assert.ok(seat);
  f.snapshot.memberships = [];
  const plan = await buildBridgePlan(f);
  assert.equal(legacyOps(plan).length, 1);
  f.snapshot.memberships = memberships;
  f.snapshot.entitlements.push(seat);
  const applied = await runApply(plan, f);
  assert.equal(applied.heldCount, 1);
  assert.deepEqual(applied.held[0]?.detail, "source-no-longer-authorized");
  assert.equal(
    f.snapshot.entitlements.some((row) => row.id === oldGrant(null).id),
    false,
  );
  // Live already, with nothing to write for it: the old grant is still left out.
  const next = await buildBridgePlan(f);
  assert.deepEqual(next.ops, []);
  assert.deepEqual(legacyList(next), []);
  // An expired one doesn't count.
  seat.expiresAt = "2026-11-01T00:00:00.000Z";
  f.snapshot.memberships = [];
  assert.equal(legacyOps(await buildBridgePlan(f)).length, 1);
});

async function assertHeldElsewhere(own: "writer" | "exhausted") {
  const f = withOldPlan(await bridgeFixture());
  f.snapshot.memberships = [];
  const source = f.rails.subscriptions[0]?.railsAccountSubscriptionId;
  assert.ok(source);
  if (own === "writer") f.snapshot.mappedSourceIds = [source];
  else {
    f.inputs.exhausted.pairs = [
      { stripeSubscriptionId: "sub_fixture", railsAccountSubscriptionId: source },
    ];
  }
  const plan = await buildBridgePlan(f);
  assert.deepEqual(legacyOps(plan), [], own);
  assert.deepEqual(legacyList(plan), [
    ["7801", ids.user("105"), "account_grant_held", "not_given"],
  ]);
}

await test("the bridge gives no old grant in place of a plan the writer or the exhausted list decides", async () => {
  await assertHeldElsewhere("writer");
  await assertHeldElsewhere("exhausted");
});

const forPerson = (op: BridgePlan["ops"][number]) => op.after.userId === ids.user("105");

await test("the bridge gives no old grant when the account grant is held for a person to look at", async () => {
  const seat = (await buildBridgePlan(withOldPlan(await bridgeFixture()))).ops.find(
    (op) => op.after.sourceType === "rails_account_subscription",
  )?.after;
  assert.ok(seat);
  type Snapshot = Awaited<ReturnType<typeof bridgeFixture>>["snapshot"];
  const changes: readonly [string, (snapshot: Snapshot) => void][] = [
    [
      "the membership is somebody else's",
      (snapshot) => {
        for (const row of snapshot.memberships) row.userId = "someone-else";
      },
    ],
    [
      "they are in the team, under another membership id",
      (snapshot) => {
        for (const row of snapshot.memberships) row.id = `other-${row.id}`;
      },
    ],
    [
      "CourseBuilder doesn't have the team",
      (snapshot) => {
        snapshot.organizationIds = [];
      },
    ],
    [
      "the account grant was closed",
      (snapshot) => {
        snapshot.entitlements.push({ ...seat, deletedAt: "2026-11-01T00:00:00.000Z" });
      },
    ],
    [
      "it was closed, and the membership is gone",
      (snapshot) => {
        snapshot.memberships = [];
        snapshot.entitlements.push({ ...seat, deletedAt: "2026-11-01T00:00:00.000Z" });
      },
    ],
    [
      "its row belongs to somebody else, and the membership is gone",
      (snapshot) => {
        snapshot.memberships = [];
        snapshot.entitlements.push({ ...seat, userId: "someone-else" });
      },
    ],
  ];
  await Promise.all(
    changes.map(async ([name, change]) => {
      const f = withOldPlan(await bridgeFixture());
      change(f.snapshot);
      const plan = await buildBridgePlan(f);
      assert.deepEqual(plan.ops.filter(forPerson), [], name);
      assert.ok(plan.counts.ambiguous > 0, name);
      assert.deepEqual(
        legacyList(plan),
        [["7801", ids.user("105"), "account_grant_held", "not_given"]],
        name,
      );
    }),
  );
});

await test("a membership of another team, or another person's, doesn't hold the old grant back", async () => {
  const other = (await bridgeFixture()).snapshot.memberships[0];
  assert.ok(other);
  const f = withOldPlan(await bridgeFixture());
  f.snapshot.memberships = [
    { ...other, id: "other-team", organizationId: ids.org("7999") },
    { ...other, id: "other-person", userId: "someone-else" },
  ];
  const plan = await buildBridgePlan(f);
  assert.equal(legacyOps(plan).length, 1);
  assert.deepEqual(legacyList(plan), [
    ["7801", ids.user("105"), "account_grant_missing", "granted"],
  ]);
});

await test("the bridge says an old grant is given only when it is in the plan", async () => {
  const f = withOldPlan(await bridgeFixture());
  f.snapshot.memberships = [];
  // Closed for another reason: the bridge never opens a closed row again.
  f.snapshot.entitlements.push(oldGrant("2026-11-01T00:00:00.000Z", "expired"));
  const plan = await buildBridgePlan(f);
  assert.deepEqual(plan.ops.filter(forPerson), []);
  assert.deepEqual(legacyList(plan), [
    ["7801", ids.user("105"), "account_grant_missing", "not_given"],
  ]);
});

await test("a team CourseBuilder owns: the bridge keeps to the import's answer for the old grant", async () => {
  const f = withOldPlan(await bridgeFixture());
  const source = f.rails.subscriptions[0]?.railsAccountSubscriptionId;
  assert.ok(source);
  f.snapshot.handedOver = [{ sourceId: source, organizationId: ids.org("7001") }];
  f.snapshot.mappedSourceIds = [source];
  const plan = await buildBridgePlan(f);
  assert.equal(legacyOps(plan).length, 1);
  assert.deepEqual(legacyList(plan), [["7801", ids.user("105"), "handed_over", "granted"]]);
  // Closed as covered before the handover: it stays closed.
  f.snapshot.entitlements.push(oldGrant("2026-11-01T00:00:00.000Z"));
  const closed = await buildBridgePlan(f);
  assert.deepEqual(legacyOps(closed), []);
  assert.deepEqual(legacyList(closed), [["7801", ids.user("105"), "handed_over", "not_given"]]);
});

const readMarker = (fields: unknown) =>
  readBridgeSnapshot(
    {
      execute: async (sql) => [
        sql.includes("FROM egghead_Subscription")
          ? [{ id: "eh_sub_1", organizationId: ids.org("7001"), fields }]
          : [],
        [],
      ],
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
    },
    false,
  );

await test("the bridge reads the handover markers, and refuses one it can't read", async () => {
  const marker = {
    state: "adopted",
    sourceId: "9005",
    organizationId: ids.org("7001"),
  };
  const adopted = [{ sourceId: "9005", organizationId: ids.org("7001") }];
  assert.deepEqual((await readMarker({ handover: marker })).handedOver, adopted);
  assert.deepEqual((await readMarker(JSON.stringify({ handover: marker }))).handedOver, adopted);
  assert.deepEqual(
    (await readMarker({ handover: { ...marker, state: "released" } })).handedOver,
    [],
  );
  await assert.rejects(readMarker({ handover: { state: "adopted" } }), /does not parse/);
});

await test("the bridge leaves a covered grant that is still live for the import to close", async () => {
  const f = withOldPlan(await bridgeFixture());
  f.snapshot.entitlements.push(oldGrant(null));
  const plan = await buildBridgePlan(f);
  assert.equal(plan.counts.unchanged, 1);
  assert.equal(plan.counts["would-shorten-or-end"], 0);
  await runApply(plan, f);
  assert.equal((await bridgeMismatch(f)).alarm, false);
});

/** Person 105 in a managed team that Rails shows as paid to this date. */
function withManagedTeam(f: Awaited<ReturnType<typeof bridgeFixture>>, paidTo: string) {
  const { kind: _kind, ...manifest } = f.rails.manifest;
  const lines = [
    ...f.rails.users,
    ...f.rails.basicGrants,
    ...f.rails.subscriptions,
    { kind: "pro_holder", railsUserId: "105" },
    backingGrant("managed_subscription", "7702", "105", { currentPeriodEnd: paidTo }),
    {
      kind: "manifest",
      ...manifest,
      counts: { ...manifest.counts, pro_holder: 1, backing_grant: 1 },
    },
  ];
  return {
    ...f,
    rails: parseRailsAccessExport(lines.map((line) => JSON.stringify(line)).join("\n")),
  };
}
const managedGrant = (expiresAt: string | null): BridgeSnapshot["entitlements"][number] => ({
  ...oldGrant(null),
  id: ids.backingEntitlement("rails_managed_subscription", "7702", "105"),
  sourceType: "rails_managed_subscription",
  sourceId: "7702:105",
  expiresAt,
});
const managedOps = (plan: Awaited<ReturnType<typeof buildBridgePlan>>) =>
  plan.ops
    .filter((op) => op.after.sourceType === "rails_managed_subscription")
    .map((op) => [op.kind, op.after.expiresAt]);

await test("the bridge ends a managed grant 30 days after the team's paid-to day, and never opens one", async () => {
  const added = await buildBridgePlan(withManagedTeam(await bridgeFixture(), "2026-12-10"));
  assert.deepEqual(managedOps(added), [["add", "2027-01-10T00:00:00.000Z"]]);

  // An open row from before this rule is the import's to date. No alarm meanwhile.
  const open = withManagedTeam(await bridgeFixture(), "2026-12-10");
  open.snapshot.entitlements.push(managedGrant(null));
  const waiting = await buildBridgePlan(open);
  assert.deepEqual(managedOps(waiting), []);
  assert.equal(waiting.counts["would-shorten-or-end"], 1);
  await runApply(waiting, open);
  assert.equal((await bridgeMismatch(open)).alarm, false);

  // The team pays: a dated row moves later, even one whose date has passed.
  const extended = async (from: string) => {
    const paid = withManagedTeam(await bridgeFixture(), "2026-12-10");
    paid.snapshot.entitlements.push(managedGrant(from));
    return managedOps(await buildBridgePlan(paid));
  };
  const later = [["extend", "2027-01-10T00:00:00.000Z"]];
  assert.deepEqual(await extended("2026-11-01T00:00:00.000Z"), later);
  assert.deepEqual(await extended("2026-12-01T00:00:00.000Z"), later);
});

await test("the bridge never brings a managed end forward and never reopens a closed grant", async () => {
  const early = withManagedTeam(await bridgeFixture(), "2026-12-10");
  early.snapshot.entitlements.push(managedGrant("2027-02-01T00:00:00.000Z"));
  const kept = await buildBridgePlan(early);
  assert.deepEqual(managedOps(kept), []);
  assert.equal(kept.counts["would-shorten-or-end"], 1);
  assert.deepEqual(
    kept.would.map((entry) => [entry.reason, entry.proposedExpiresAt]),
    [["shortening", "2027-01-10T00:00:00.000Z"]],
  );

  const closed = withManagedTeam(await bridgeFixture(), "2026-12-10");
  closed.snapshot.entitlements.push({
    ...managedGrant("2026-11-01T00:00:00.000Z"),
    deletedAt: "2026-11-02T00:00:00.000Z",
  });
  const left = await buildBridgePlan(closed);
  assert.deepEqual(managedOps(left), []);
  assert.equal(left.counts.ambiguous, 1);
});

await test("an old grant is written only when the plan knows the dated ones and none can be made", () => {
  const row = oldGrant(null);
  assert.equal(
    noneCanBeMade([], () => true),
    false,
    "no dated grant at all: we don't know why",
  );
  assert.equal(
    noneCanBeMade([row, row], () => true),
    true,
  );
  assert.equal(
    noneCanBeMade([row, managedGrant(null)], (entry) => entry === row),
    false,
  );
});

await test("the bridge doesn't add a managed grant whose date is too late to store", async () => {
  const planWith = async (row: BridgeSnapshot["entitlements"][number] | null) => {
    const late = withManagedTeam(await bridgeFixture(), "2037-12-31");
    if (row) late.snapshot.entitlements.push(row);
    return buildBridgePlan(late);
  };
  // New, or with an end: held, because it would never end.
  const held = [null, managedGrant("2027-02-01T00:00:00.000Z")].map(planWith);
  for (const plan of await Promise.all(held)) {
    assert.deepEqual(managedOps(plan), []);
    assert.equal(plan.counts.would_become_open_ended, 1);
  }
  const open = await planWith(managedGrant(null));
  assert.deepEqual(managedOps(open), []);
  assert.equal(open.counts.would_become_open_ended, 0, "it was open already");
});
