import assert from "node:assert/strict";
import { test } from "node:test";
import { createSuppressionCheck, suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  planReturnedLifts,
  applyReturnedLifts,
  deletionRequestsSchema,
  freezeLiftPlan,
  LiftInputError,
  liftRowSchema,
  type LiftApproved,
  type LiftSnapshot,
  type LiftStore,
} from "../apps/web/src/access/returned-payer-lift";
import { returnedProofSchema } from "../apps/web/src/access/returned-payer-proof";
import {
  classifyReturnedSubject,
  returnedSubjectSchema,
  type ReturnedSubject,
  type ReturnedClassification,
} from "../apps/web/src/access/returned-payer-proof";

const hmac = "a".repeat(64);
function returnedFixture() {
  return returnedSubjectSchema.parse({
    hmac,
    paid: true,
    oauthOnly: false,
    liveUsers: [
      {
        railsUserId: "20",
        identityHmac: hmac,
        createdAt: "2026-12-01T00:00:00.000Z",
        scrubbed: false,
        banned: false,
        plainAddress: true,
        lastActiveAt: "2026-12-05T00:00:00.000Z",
        addressRequestedAt: [],
      },
    ],
    bindings: [
      {
        optOutId: "100",
        kind: "User",
        ownerUserId: "10",
        owner: { railsUserId: "10", scrubbed: true, updatedAt: "2026-11-01T00:00:00.000Z" },
        createdAt: "2026-10-31T23:59:59.000Z",
        replacement: "none",
      },
    ],
  });
}
void test("linked scrubbed owner plus a different strictly later live account proves return", () => {
  assert.deepEqual(classifyReturnedSubject(returnedFixture()), {
    kind: "proven_return",
    reason: "linked_scrubbed_owner_then_new_account",
    erasedUserId: "10",
    returnedUserId: "20",
    erasureUpperBound: "2026-11-01T00:00:00.000Z",
    returnedCreatedAt: "2026-12-01T00:00:00.000Z",
  });
});

const negativeProofCases: {
  name: string;
  change(subject: ReturnedSubject): void;
  expected: ReturnedClassification;
}[] = [
  {
    name: "contact ownership alone is a collision, never a return",
    change: (s) => {
      const b = s.bindings[0];
      assert.ok(b?.owner);
      b.kind = "Contact";
      b.owner.scrubbed = false;
    },
    expected: { kind: "contact_collision", reason: "contact_owner_is_live" },
  },
  {
    name: "OAuth without a linked deleted owner never lifts",
    change: (s) => {
      s.bindings = [];
      s.oauthOnly = true;
    },
    expected: { kind: "oauth_only", reason: "oauth_is_not_return_proof" },
  },
  {
    name: "a current account without an old owner link is unproven",
    change: (s) => {
      s.bindings = [];
    },
    expected: { kind: "unproven", reason: "missing_owner_link" },
  },
  {
    name: "multiple live accounts are ambiguous",
    change: (s) => {
      const live = s.liveUsers[0];
      assert.ok(live);
      s.liveUsers.push({ ...live, railsUserId: "21" });
    },
    expected: { kind: "ambiguous", reason: "multiple_live_accounts" },
  },
  {
    name: "conflicting erased owners remain ambiguous",
    change: (s) => {
      const b = s.bindings[0];
      assert.ok(b?.owner);
      s.bindings.push({
        ...b,
        optOutId: "101",
        ownerUserId: "11",
        owner: { ...b.owner, railsUserId: "11" },
      });
    },
    expected: { kind: "ambiguous", reason: "conflicting_owners" },
  },
  {
    name: "a row cannot borrow a different source owner's proof",
    change: (s) => {
      const b = s.bindings[0];
      assert.ok(b);
      b.ownerUserId = "99";
    },
    expected: { kind: "ambiguous", reason: "owner_binding_mismatch" },
  },
  {
    name: "a live direct erasure owner is unfinished erasure evidence",
    change: (s) => {
      const b = s.bindings[0];
      assert.ok(b?.owner);
      b.owner.scrubbed = false;
    },
    expected: { kind: "unproven", reason: "direct_live_owner" },
  },
  {
    name: "an unresolved old owner stays held",
    change: (s) => {
      const b = s.bindings[0];
      assert.ok(b);
      b.owner = null;
    },
    expected: { kind: "unproven", reason: "unresolved_owner" },
  },
  {
    name: "missing current account never proves return",
    change: (s) => {
      s.liveUsers = [];
    },
    expected: { kind: "unproven", reason: "no_live_account" },
  },
  {
    name: "banned current accounts stay held",
    change: (s) => {
      const live = s.liveUsers[0];
      assert.ok(live);
      live.banned = true;
    },
    expected: { kind: "unproven", reason: "banned_account" },
  },
  {
    name: "current source identity must match the bound subject",
    change: (s) => {
      const live = s.liveUsers[0];
      assert.ok(live);
      live.identityHmac = "b".repeat(64);
    },
    expected: { kind: "unproven", reason: "identity_mismatch" },
  },
  {
    name: "duplicate owner observations remain ambiguous",
    change: (s) => {
      const b = s.bindings[0];
      assert.ok(b);
      s.bindings.push(b);
    },
    expected: { kind: "ambiguous", reason: "duplicate_binding" },
  },
  {
    name: "conflicting deletion upper bounds remain ambiguous",
    change: (s) => {
      const b = s.bindings[0];
      assert.ok(b?.owner);
      s.bindings.push({
        ...b,
        optOutId: "101",
        owner: { ...b.owner, updatedAt: "2026-11-02T00:00:00.000Z" },
      });
    },
    expected: { kind: "ambiguous", reason: "conflicting_owner_clock" },
  },
  {
    name: "an opt-out with another account's replacement address stays held",
    change: (s) => {
      const b = s.bindings[0];
      assert.ok(b);
      s.bindings.push({ ...b, optOutId: "101", replacement: "other" });
    },
    expected: { kind: "ambiguous", reason: "replaced_address_not_owners" },
  },
];
for (const scenario of negativeProofCases)
  void test(scenario.name, () => {
    const subject = returnedFixture();
    scenario.change(subject);
    assert.deepEqual(classifyReturnedSubject(subject), scenario.expected);
  });
void test("an account never returns from its own deletion", () => {
  const subject = returnedFixture();
  const live = subject.liveUsers[0];
  assert.ok(live);
  live.railsUserId = "10";
  assert.deepEqual(classifyReturnedSubject(subject), {
    kind: "unproven",
    reason: "not_strictly_after_erasure",
  });
});

/** The live account is older than the deletion, and took the address after it. */
function keptFixture() {
  const subject = returnedFixture();
  const live = subject.liveUsers[0];
  assert.ok(live);
  live.createdAt = "2024-01-01T00:00:00.000Z";
  return subject;
}
const keptFacts = {
  erasedUserId: "10",
  returnedUserId: "20",
  erasureUpperBound: "2026-11-01T00:00:00.000Z",
  returnedCreatedAt: "2024-01-01T00:00:00.000Z",
  lastActiveAt: "2026-12-05T00:00:00.000Z",
};
const keptByOptOut = {
  kind: "kept_account",
  reason: "address_moved_to_kept_account_after_erasure",
  moveProof: "deletion_opt_out",
  movedAfter: "2026-10-31T23:59:59.000Z",
  ...keptFacts,
} as const satisfies ReturnedClassification;

void test("the deletion's own opt-out shows the address moved to an older account afterwards", () => {
  assert.deepEqual(classifyReturnedSubject(keptFixture()), keptByOptOut);
});
void test("a live account created at the exact deletion bound is a kept account, not a return", () => {
  const subject = keptFixture();
  const live = subject.liveUsers[0];
  assert.ok(live);
  live.createdAt = "2026-11-01T00:00:00.000Z";
  assert.deepEqual(classifyReturnedSubject(subject), {
    ...keptByOptOut,
    returnedCreatedAt: "2026-11-01T00:00:00.000Z",
  });
});

type LiveUser = ReturnedSubject["liveUsers"][number];
type Binding = ReturnedSubject["bindings"][number];
const reading = (
  reason: Extract<ReturnedClassification, { kind: "kept_needs_reading" }>["reason"],
) => ({ kind: "kept_needs_reading", reason, ...keptFacts }) as const;
const inactive = { kind: "unproven", reason: "kept_not_active_since" } as const;
const keptCases: {
  name: string;
  change(live: LiveUser, binding: Binding, subject: ReturnedSubject): void;
  expected: ReturnedClassification;
}[] = [
  {
    name: "an opt-out exactly five minutes before the deletion's last write still counts",
    change: (_live, binding) => {
      binding.createdAt = "2026-10-31T23:55:00.000Z";
    },
    expected: { ...keptByOptOut, movedAfter: "2026-10-31T23:55:00.000Z" },
  },
  {
    name: "an older opt-out dates no move: the deleted account may have let go of the address before",
    change: (_live, binding) => {
      binding.createdAt = "2026-10-31T23:54:59.999Z";
    },
    expected: reading("kept_move_undated"),
  },
  {
    name: "a deleted row that something touched weeks later never clears by rule",
    change: (_live, binding) => {
      binding.createdAt = "2026-10-16T09:00:00.000Z";
    },
    expected: reading("kept_move_undated"),
  },
  {
    name: "an opt-out after the deletion's last write is not the deletion's",
    change: (_live, binding) => {
      binding.createdAt = "2026-11-01T00:00:00.001Z";
    },
    expected: reading("kept_move_undated"),
  },
  {
    name: "a replaced opt-out from a deletion since the change dates the move",
    change: (live, binding) => {
      assert.ok(binding.owner);
      binding.owner.updatedAt = "2026-11-30T00:00:01.000Z";
      binding.createdAt = "2026-11-30T00:00:00.000Z";
      binding.replacement = "own";
      live.lastActiveAt = "2026-12-05T00:00:00.000Z";
    },
    expected: {
      ...keptByOptOut,
      erasureUpperBound: "2026-11-30T00:00:01.000Z",
      movedAfter: "2026-11-30T00:00:00.000Z",
    },
  },
  {
    name: "one that still has its address since then isn't from a finished deletion",
    change: (_live, binding) => {
      assert.ok(binding.owner);
      binding.owner.updatedAt = "2026-11-26T00:00:01.000Z";
      binding.createdAt = "2026-11-26T00:00:00.000Z";
    },
    expected: {
      ...reading("kept_move_undated"),
      erasureUpperBound: "2026-11-26T00:00:01.000Z",
    },
  },
  {
    name: "an opt-out with no time dates nothing",
    change: (_live, binding) => {
      binding.createdAt = null;
    },
    expected: reading("kept_move_undated"),
  },
  {
    name: "an unfinished change request made after the deletion dates the move",
    change: (live, binding) => {
      binding.createdAt = "2025-01-01T00:00:00.000Z";
      live.addressRequestedAt = ["2026-11-02T00:00:00.000Z"];
    },
    expected: {
      ...keptByOptOut,
      moveProof: "leftover_change_request",
      movedAfter: "2026-11-02T00:00:00.000Z",
    },
  },
  {
    name: "a change request from before the deletion shows the address was free already",
    change: (live) => {
      live.addressRequestedAt = ["2026-11-02T00:00:00.000Z", "2026-11-01T00:00:00.000Z"];
    },
    expected: reading("kept_move_not_after_erasure"),
  },
  {
    name: "a deleted account linked only through a contact is never proven by rule",
    change: (live, binding) => {
      binding.kind = "Contact";
      live.addressRequestedAt = ["2026-11-02T00:00:00.000Z"];
    },
    expected: reading("kept_contact_only"),
  },
  {
    name: "a contact's opt-out can't date the move for an older account opt-out",
    change: (_live, binding, subject) => {
      subject.bindings.push({ ...binding, optOutId: "101", kind: "Contact" });
      binding.createdAt = "2025-01-01T00:00:00.000Z";
    },
    expected: reading("kept_move_undated"),
  },
  {
    name: "an address that isn't in its plain form may match by spelling alone",
    change: (live) => {
      live.plainAddress = false;
    },
    expected: reading("kept_address_spelling"),
  },
  {
    name: "no activity since the deletion is never liftable, even by a person",
    change: (live) => {
      live.lastActiveAt = "2026-11-01T00:00:00.000Z";
    },
    expected: inactive,
  },
  {
    name: "an account that never signed in is never liftable",
    change: (live) => {
      live.lastActiveAt = null;
    },
    expected: inactive,
  },
  {
    name: "a second live account at the address stays ambiguous",
    change: (live, _binding, subject) => {
      subject.liveUsers.push({ ...live, railsUserId: "21" });
    },
    expected: { kind: "ambiguous", reason: "multiple_live_accounts" },
  },
  {
    name: "a second deleted owner stays ambiguous",
    change: (_live, binding, subject) => {
      assert.ok(binding.owner);
      subject.bindings.push({
        ...binding,
        optOutId: "101",
        ownerUserId: "11",
        owner: { ...binding.owner, railsUserId: "11" },
      });
    },
    expected: { kind: "ambiguous", reason: "conflicting_owners" },
  },
  {
    name: "a banned kept account stays held",
    change: (live) => {
      live.banned = true;
    },
    expected: { kind: "unproven", reason: "banned_account" },
  },
  {
    name: "a kept account whose hash doesn't match stays held",
    change: (live) => {
      live.identityHmac = "b".repeat(64);
    },
    expected: { kind: "unproven", reason: "identity_mismatch" },
  },
];
for (const scenario of keptCases)
  void test(`kept account: ${scenario.name}`, () => {
    const subject = keptFixture();
    const live = subject.liveUsers[0];
    const binding = subject.bindings[0];
    assert.ok(live && binding);
    scenario.change(live, binding, subject);
    assert.deepEqual(classifyReturnedSubject(subject), scenario.expected);
  });

void test("account access fails closed without the identity key", async () => {
  let queried = false;
  const check = createSuppressionCheck({
    purpose: "access",
    key: () => undefined,
    contains: async () => {
      queried = true;
      return false;
    },
  });
  assert.equal(await check("payer@example.invalid"), true);
  assert.equal(queried, false);
});

void test("a source creation clock after capture is held rather than treated as a return", async () => {
  const f = await liftFixture();
  const live = f.proof.subjects[0]?.liveUsers[0];
  assert.ok(live);
  live.createdAt = "2026-12-11T00:00:00.000Z";
  const result = await planReturnedLifts(f);
  assert.equal(result.counts.planned, 0);
  assert.equal(result.held[0]?.reason, "source_clock_after_capture");
});
void test("a kept account's activity or request dated after capture is held, and refused at apply", async () => {
  const changes = [
    { lastActiveAt: "2026-12-11T00:00:00.000Z" },
    { addressRequestedAt: ["2026-12-11T00:00:00.000Z"] },
  ];
  await Promise.all(
    changes.map(async (change) => {
      const f = await keptLiftFixture();
      const planned = await planReturnedLifts(f);
      Object.assign(f.proof.subjects[0]?.liveUsers[0] ?? {}, change);
      assert.equal(await onlyHold(f), "source_clock_after_capture");
      await assert.rejects(applyKept(f, planned), /proof/);
    }),
  );
});

void test("a duplicate CB source id is held at planning and rechecked at apply", async () => {
  const f = await liftFixture();
  const approved = await planReturnedLifts(f);
  f.snapshot.users.push({
    id: "duplicate-cb",
    email: "other@example.invalid",
    legacyRailsUserId: "20",
  });
  assert.equal((await planReturnedLifts(f)).counts.planned, 0);
  const now = Date.parse("2026-12-10T00:01:00.000Z");
  await assert.rejects(
    applyReturnedLifts({
      ...f,
      plan: approved.plan,
      hash: approved.hash,
      store: memoryLiftStore(f.snapshot),
      now: () => now,
      loadProof: async (challenge) => ({
        ...f.proof,
        challenge,
        capturedAt: new Date(now).toISOString(),
      }),
    }),
  );
});
void test("a bounded review batch takes paying subjects first and holds the remainder explicitly", async () => {
  const f = await liftFixture();
  const template = f.proof.subjects[0];
  const row = f.snapshot.rows[0];
  assert.ok(template);
  assert.ok(row);
  const samples = await Promise.all(
    Array.from({ length: 101 }, async (_, index) => {
      const email = `payer${index}@example.invalid`;
      const digest = await suppressionHmac(email, f.key);
      const subject = structuredClone(template);
      const live = subject.liveUsers[0];
      const binding = subject.bindings[0];
      assert.ok(live);
      assert.ok(binding?.owner);
      const ownerId = String(10 + 2 * index);
      const returnedId = String(11 + 2 * index);
      subject.hmac = digest;
      subject.paid = index === 100;
      live.identityHmac = digest;
      live.railsUserId = returnedId;
      binding.optOutId = String(1000 + index);
      binding.ownerUserId = ownerId;
      binding.owner.railsUserId = ownerId;
      return {
        subject,
        row: { ...row, hmac: digest },
        user: { id: `cb${index}`, email, legacyRailsUserId: returnedId },
      };
    }),
  );
  f.proof.subjects = samples.map((sample) => sample.subject);
  f.snapshot.rows = samples.map((sample) => sample.row);
  f.snapshot.users = samples.map((sample) => sample.user);
  const result = await planReturnedLifts(f);
  assert.equal(result.counts.planned, 100);
  assert.equal(result.counts.paidPlanned, 1);
  assert.equal(result.plan.ops[0]?.paid, true);
  assert.equal(result.counts.held, 1);
  assert.equal(result.held[0]?.reason, "review_batch_limit");
});

void test("private plans contain no free-text provenance, names or addresses but retain drift detection", async () => {
  const f = await liftFixture();
  const row = f.snapshot.rows[0];
  assert.ok(row);
  row.source = "Sensitive Person payer@example.invalid";
  row.liftedSource = "Sensitive Person";
  const planned = await planReturnedLifts(f);
  assert.equal(planned.text.includes("Sensitive Person"), false);
  assert.equal(planned.text.includes("payer@example.invalid"), false);
  row.source = "changed provenance";
  const now = Date.parse("2026-12-10T00:01:00.000Z");
  await assert.rejects(
    applyReturnedLifts({
      ...f,
      plan: planned.plan,
      hash: planned.hash,
      store: memoryLiftStore(f.snapshot),
      now: () => now,
      loadProof: async (challenge) => ({
        ...f.proof,
        challenge,
        capturedAt: new Date(now).toISOString(),
      }),
    }),
    /target changed/,
  );
});
void test("one returned Rails source cannot be asserted for two distinct HMAC subjects", async () => {
  const f = await liftFixture();
  const first = f.proof.subjects[0];
  assert.ok(first);
  const other = structuredClone(first);
  other.hmac = "b".repeat(64);
  const live = other.liveUsers[0];
  assert.ok(live);
  live.identityHmac = other.hmac;
  assert.equal(
    returnedProofSchema.safeParse({ ...f.proof, subjects: [first, other] }).success,
    false,
  );
});

/** A lift fixture whose live account is older than the deletion, with both
 * deletion files empty and the account approved. */
export async function keptLiftFixture() {
  const f = await liftFixture();
  const live = f.proof.subjects[0]?.liveUsers[0];
  assert.ok(live);
  live.createdAt = "2024-01-01T00:00:00.000Z";
  return { ...f, approved: approvedList(null), deletionRequests: deletionFiles(PLAN_TIME) };
}
const PLAN_TIME = "2026-12-10T00:00:00.500Z";
export function approvedList(caseRef: string | null, userId = "cb20"): LiftApproved {
  return { format: "egghead-returned-payer-approved/v1", accounts: [{ userId, caseRef }] };
}
export function deletionFiles(at: string, hmacs: { pending?: string[]; open?: string[] } = {}) {
  return deletionRequestsSchema.parse({
    pending: {
      format: "egghead-bridge-pending/v1",
      generatedAt: at,
      coverage: ["queues", "scheduled", "retry", "dead"],
      hmacs: hmacs.pending ?? [],
    },
    open: { format: "egghead-bridge-open/v1", generatedAt: at, hmacs: hmacs.open ?? [] },
  });
}
type KeptLiftFixture = Awaited<ReturnType<typeof keptLiftFixture>>;
const APPLY_TIME = Date.parse("2026-12-10T00:01:00.000Z");
function applyKept(
  f: KeptLiftFixture,
  planned: Awaited<ReturnType<typeof planReturnedLifts>>,
  change: Partial<Parameters<typeof applyReturnedLifts>[0]> = {},
) {
  const at = new Date(APPLY_TIME).toISOString();
  return applyReturnedLifts({
    target: f.target,
    key: f.key,
    plan: planned.plan,
    hash: planned.hash,
    store: memoryLiftStore(f.snapshot),
    now: () => APPLY_TIME,
    loadProof: async (challenge) => ({ ...f.proof, challenge, capturedAt: at }),
    loadDeletionRequests: async () => deletionFiles(at),
    ...change,
  });
}
void test("an approved kept account lifts, dated by the deletion and never by its last activity", async () => {
  const f = await keptLiftFixture();
  const planned = await planReturnedLifts(f);
  const op = planned.plan.ops[0];
  assert.equal(op?.kind, "kept_account");
  assert.deepEqual(op?.kept, {
    moveProof: "deletion_opt_out",
    caseRef: null,
    readFor: null,
    addressUnconfirmed: true,
    lastActiveAt: "2026-12-05T00:00:00.000Z",
  });
  assert.deepEqual(planned.counts.kinds, { proven_return: 0, kept_account: 1 });
  assert.equal(planned.counts.keptMoveProofs.deletion_opt_out, 1);
  assert.deepEqual(planned.approvalOutcomes, [
    { userId: "cb20", caseRef: null, outcome: "planned", reason: null },
  ]);
  // The member keeps using the site between plan and apply.
  const live = f.proof.subjects[0]?.liveUsers[0];
  assert.ok(live);
  live.lastActiveAt = "2026-12-10T00:00:30.000Z";
  assert.deepEqual(await applyKept(f, planned), { lifted: 1, liftedKept: 1, alreadyApplied: 0 });
  const row = f.snapshot.rows[0];
  assert.equal(row?.railsReturnedAt, "2026-11-01T00:00:00.000Z");
  assert.equal(row?.railsReturnedUserId, "20");
  assert.equal(row?.liftedSource, "kept on Rails");
  f.proof.capturedAt = new Date(APPLY_TIME).toISOString();
  const again = await planReturnedLifts({ ...f, now: APPLY_TIME });
  assert.equal(again.counts.alreadyLifted, 1);
  assert.deepEqual(
    again.approvalOutcomes.map(({ outcome }) => outcome),
    ["already_lifted"],
  );
});
void test("someone who asks for no contact after the plan isn't lifted by it", async () => {
  const f = await keptLiftFixture();
  const planned = await planReturnedLifts(f);
  assert.equal(planned.counts.planned, 1);
  const [row] = f.snapshot.rows;
  assert.ok(row);
  row.source = "support_do_not_contact";
  await assert.rejects(applyKept(f, planned), /lift target changed after plan/);
  assert.equal(row.liftedAt, null);
});
void test("activity since a re-erasure never brings a kept account back", async () => {
  const f = await keptLiftFixture();
  const planned = await planReturnedLifts(f);
  await applyKept(f, planned);
  const row = f.snapshot.rows[0];
  assert.ok(row);
  Object.assign(row, {
    liftedAt: null,
    liftedSource: null,
    railsReturnedAt: null,
    railsReturnedUserId: null,
    reErasedAt: "2026-12-04T00:00:00.000Z",
  });
  await assert.rejects(applyKept(f, planned), /changed after plan/);
  const replanned = await planReturnedLifts({ ...f, approved: approvedList("case-1") });
  assert.equal(replanned.counts.planned, 0);
  assert.equal(replanned.held[0]?.reason, "kept_re_erased");
});
void test("a re-erasure holds a kept account even when a later write moved the deletion's time past it", async () => {
  // Deleted on October 1, moved, erased again on October 10. Then something wrote
  // to the deleted row on November 1, and the kept account was used after that.
  const f = await keptLiftFixture();
  const binding = f.proof.subjects[0]?.bindings[0];
  const [row] = f.snapshot.rows;
  assert.ok(binding && row);
  binding.createdAt = "2026-10-01T00:00:00.000Z";
  const approved = approvedList("case-1");
  assert.equal((await planReturnedLifts({ ...f, approved })).counts.planned, 1);
  row.reErasedAt = "2026-10-10T00:00:00.000Z";
  assert.equal(await onlyHold({ ...f, approved }), "kept_re_erased");
});
void test("a return in the same moment as a re-erasure is held", async () => {
  const f = await liftFixture();
  const [row] = f.snapshot.rows;
  assert.ok(row);
  row.reErasedAt = "2026-12-01T00:00:00.000Z";
  assert.equal(await onlyHold(f), "re_erasure_newer_than_return");
  row.reErasedAt = "2026-11-30T23:59:59.999Z";
  assert.equal((await planReturnedLifts(f)).counts.planned, 1);
});
void test("a list top-up between plan and apply changes nothing, and one between proof and plan refuses", async () => {
  const f = await keptLiftFixture();
  const planned = await planReturnedLifts(f);
  const [listed] = f.snapshot.rows;
  assert.ok(listed);
  f.snapshot.rows.push({ ...listed, hmac: "c".repeat(64) });
  await assert.rejects(planReturnedLifts(f), /omits listed identity/);
  assert.equal((await applyKept(f, planned)).liftedKept, 1);
});
void test("apply refuses a plan whose kind or move proof isn't what the fresh proof shows", async () => {
  const f = await keptLiftFixture();
  const { plan } = await planReturnedLifts(f);
  const op = plan.ops[0];
  assert.ok(op?.kept);
  const claims: (typeof plan.ops)[number][] = [
    { ...op, kept: { ...op.kept, moveProof: "leftover_change_request" as const } },
    { ...op, kind: "proven_return" as const, kept: null },
    {
      ...op,
      kept: {
        ...op.kept,
        moveProof: "read_by_person",
        caseRef: "case-1",
        readFor: "kept_contact_only",
      },
    },
  ];
  await Promise.all(
    claims.map(async (claim) => {
      const forged = freezeLiftPlan({ ...plan, ops: [claim] });
      await assert.rejects(applyKept(f, { ...(await planReturnedLifts(f)), ...forged }), /proof/);
    }),
  );
  assert.equal(f.snapshot.rows[0]?.liftedAt, null);
});
function hmacOf(f: { snapshot: LiftSnapshot }) {
  const [row] = f.snapshot.rows;
  assert.ok(row);
  return row.hmac;
}
async function onlyHold(input: Parameters<typeof planReturnedLifts>[0]) {
  const planned = await planReturnedLifts(input);
  assert.equal(planned.counts.planned, 0);
  assert.equal(planned.held.length, 1);
  return planned.held[0]?.reason;
}
void test("a kept account needs a person's approval and both deletion files", async () => {
  const f = await keptLiftFixture();
  const { approved, deletionRequests, ...bare } = f;
  assert.equal(await onlyHold({ ...bare, deletionRequests }), "not_approved");
  assert.equal(await onlyHold({ ...bare, approved }), "deletion_requests_not_read");
  const hash = f.snapshot.rows[0]?.hmac;
  assert.ok(hash);
  const asked = await Promise.all(
    ["pending", "open"].map((file) =>
      onlyHold({ ...f, deletionRequests: deletionFiles(PLAN_TIME, { [file]: [hash] }) }),
    ),
  );
  assert.deepEqual(asked, ["open_deletion_request", "open_deletion_request"]);
  await Promise.all(
    [
      { ...deletionRequests, pending: deletionFiles("2026-12-09T23:55:00.999Z").pending },
      { ...deletionRequests, open: deletionFiles("2026-12-09T23:55:00.999Z").open },
      deletionFiles("2026-12-10T00:00:02.000Z"),
    ].map((stale) =>
      assert.rejects(planReturnedLifts({ ...f, deletionRequests: stale }), /stale or future/),
    ),
  );
});
void test("only a named case lets a person's reading stand in for a dated move", async () => {
  const cases: [readFor: string, change: (subject: ReturnedSubject) => void][] = [
    [
      "kept_move_undated",
      (s) => Object.assign(s.bindings[0] ?? {}, { createdAt: "2026-10-16T09:00:00.000Z" }),
    ],
    ["kept_contact_only", (s) => Object.assign(s.bindings[0] ?? {}, { kind: "Contact" })],
    ["kept_address_spelling", (s) => Object.assign(s.liveUsers[0] ?? {}, { plainAddress: false })],
    [
      "kept_move_not_after_erasure",
      (s) =>
        Object.assign(s.liveUsers[0] ?? {}, { addressRequestedAt: ["2026-10-01T00:00:00.000Z"] }),
    ],
  ];
  await Promise.all(
    cases.map(async ([readFor, change]) => {
      const f = await keptLiftFixture();
      const subject = f.proof.subjects[0];
      assert.ok(subject);
      change(subject);
      const { approved: _none, ...unread } = f;
      const held = (await planReturnedLifts(unread)).held[0];
      assert.equal(held?.kind, "kept_needs_reading");
      assert.equal(held.reason, readFor);
      const noCase = await planReturnedLifts(f);
      assert.equal(noCase.held[0]?.reason, "approval_needs_case_reference");
      assert.deepEqual(noCase.approvalOutcomes[0], {
        userId: "cb20",
        caseRef: null,
        outcome: "unused",
        reason: "approval_needs_case_reference",
      });
      const planned = await planReturnedLifts({ ...f, approved: approvedList("case-1") });
      assert.deepEqual(planned.plan.ops[0]?.kept, {
        moveProof: "read_by_person",
        caseRef: "case-1",
        readFor,
        addressUnconfirmed: true,
        lastActiveAt: "2026-12-05T00:00:00.000Z",
      });
      assert.equal(planned.counts.keptMoveProofs.read_by_person, 1);
      assert.equal((await applyKept(f, planned)).liftedKept, 1);
    }),
  );
});
void test("a person can't approve past a ban, a second account, no activity or a deletion request", async () => {
  const cases: [string, (subject: ReturnedSubject) => void][] = [
    ["banned_account", (s) => Object.assign(s.liveUsers[0] ?? {}, { banned: true })],
    ["kept_not_active_since", (s) => Object.assign(s.liveUsers[0] ?? {}, { lastActiveAt: null })],
    [
      "multiple_live_accounts",
      (s) => {
        const live = s.liveUsers[0];
        assert.ok(live);
        s.liveUsers.push({ ...live, railsUserId: "21" });
      },
    ],
  ];
  await Promise.all(
    cases.map(async ([reason, change]) => {
      const f = await keptLiftFixture();
      const subject = f.proof.subjects[0];
      assert.ok(subject);
      change(subject);
      const planned = await planReturnedLifts({ ...f, approved: approvedList("case-1") });
      assert.equal(planned.counts.planned, 0);
      assert.equal(planned.approvalOutcomes[0]?.reason, reason);
      assert.equal(planned.counts.approvedUnused, 1);
    }),
  );
  const f = await keptLiftFixture();
  const hash = f.snapshot.rows[0]?.hmac;
  assert.ok(hash);
  const asked = await planReturnedLifts({
    ...f,
    approved: approvedList("case-1"),
    deletionRequests: deletionFiles(PLAN_TIME, { pending: [hash] }),
  });
  assert.equal(asked.approvalOutcomes[0]?.reason, "open_deletion_request");
});
void test("every approved id the plan can't use is reported, and a Rails id is refused", async () => {
  const f = await keptLiftFixture();
  f.snapshot.users.push({ id: "cb30", email: "other@example.invalid", legacyRailsUserId: "30" });
  const approved = {
    ...approvedList(null),
    accounts: ["cb20", "cb30", "cb-gone"].map((userId) => ({ userId, caseRef: null })),
  };
  const planned = await planReturnedLifts({ ...f, approved });
  assert.deepEqual(
    planned.approvalOutcomes.map(({ userId, reason }) => [userId, reason]),
    [
      ["cb20", null],
      ["cb30", "address_not_suppressed"],
      ["cb-gone", "account_not_found"],
    ],
  );
  assert.equal(planned.counts.approvedUnused, 2);
  await assert.rejects(
    planReturnedLifts({ ...f, approved: approvedList(null, "20") }),
    (error: unknown) =>
      error instanceof LiftInputError && /Rails account id.*new site/.test(error.message),
  );
  await assert.rejects(planReturnedLifts({ ...f, approved: approvedList("a@example.invalid") }));
  await assert.rejects(
    planReturnedLifts({
      ...f,
      approved: { ...approved, accounts: [...approved.accounts, ...approved.accounts] },
    }),
  );
});
void test("an approved list is the whole scope, and plans without one keep working", async () => {
  const f = await liftFixture();
  assert.equal((await planReturnedLifts(f)).plan.ops[0]?.kept, null);
  const other = await planReturnedLifts({ ...f, approved: approvedList(null, "cb-gone") });
  assert.equal(other.held[0]?.reason, "not_approved");
  const listed = await planReturnedLifts({ ...f, approved: approvedList(null) });
  assert.deepEqual(listed.counts.kinds, { proven_return: 1, kept_account: 0 });
  const subject = f.proof.subjects[0];
  assert.ok(subject);
  subject.paid = false;
  assert.equal((await planReturnedLifts(f)).counts.planned, 1);
  assert.equal(await onlyHold({ ...f, approved: approvedList(null, "cb-gone") }), "not_approved");
});
void test("a list of two lifts a payer and a lifetime buyer, and holds a returned account nobody read", async () => {
  const f = await liftFixture();
  const [payer] = f.proof.subjects;
  const [row] = f.snapshot.rows;
  assert.ok(payer && row);
  const add = async (email: string, erased: string, returned: string) => {
    const hash = await suppressionHmac(email, f.key);
    const subject = structuredClone(payer);
    // Neither pays for a plan: Rails has no running subscription for a lifetime buyer.
    Object.assign(subject, { hmac: hash, paid: false });
    for (const binding of subject.bindings) {
      binding.optOutId = `1${erased}`;
      binding.ownerUserId = erased;
      if (binding.owner) binding.owner.railsUserId = erased;
    }
    for (const user of subject.liveUsers)
      Object.assign(user, { railsUserId: returned, identityHmac: hash });
    f.proof.subjects.push(subject);
    f.snapshot.rows.push({ ...row, hmac: hash });
    f.snapshot.users.push({ id: `cb${returned}`, email, legacyRailsUserId: returned });
    return hash;
  };
  const lifetime = await add("lifetime@example.invalid", "11", "21");
  const unread = await add("unread@example.invalid", "12", "22");
  // Without a list, a returned account that pays nothing is planned like the rest.
  assert.equal((await planReturnedLifts(f)).counts.planned, 3);
  const approved = {
    ...approvedList(null),
    accounts: ["cb20", "cb21"].map((userId) => ({ userId, caseRef: null })),
  };
  const planned = await planReturnedLifts({ ...f, approved });
  assert.deepEqual(
    planned.plan.ops.map((op) => [op.hmac, op.paid]),
    [
      [payer.hmac, true],
      [lifetime, false],
    ],
  );
  assert.deepEqual(
    planned.held.map((held) => [held.hmac, held.userId, held.reason]),
    [[unread, "cb22", "not_approved"]],
  );
  assert.deepEqual(
    planned.approvalOutcomes.map(({ outcome }) => outcome),
    ["planned", "planned"],
  );
  // --payers-only would leave the lifetime buyer out even though a person read them.
  const payersOnly = await planReturnedLifts({ ...f, approved, payersOnly: true });
  assert.deepEqual(
    payersOnly.approvalOutcomes.map(({ outcome, reason }) => [outcome, reason]),
    [
      ["planned", null],
      ["unused", "not_a_payer"],
    ],
  );
});
void test("someone who asked never to be contacted is held before anything else, approved or not", async () => {
  const [returned, kept] = [await liftFixture(), await keptLiftFixture()];
  const approved = approvedList("case-1");
  // Both are planned until the row says so.
  assert.equal((await planReturnedLifts({ ...returned, approved })).counts.planned, 1);
  assert.equal((await planReturnedLifts({ ...kept, approved })).counts.planned, 1);
  for (const f of [returned, kept]) {
    const [row] = f.snapshot.rows;
    const [subject] = f.proof.subjects;
    assert.ok(row && subject);
    row.source = "support_do_not_contact";
    // It comes before the payers-only hold and before the deletion requests.
    subject.paid = false;
  }
  const deletionRequests = deletionFiles(PLAN_TIME, { open: [hmacOf(kept)] });
  const outcomes = await Promise.all([
    planReturnedLifts({ ...returned, approved, payersOnly: true }),
    planReturnedLifts({ ...kept, approved, deletionRequests }),
  ]);
  for (const planned of outcomes) {
    assert.equal(planned.counts.planned, 0);
    assert.equal(planned.held[0]?.reason, "asked_never_to_be_contacted");
    assert.equal(planned.approvalOutcomes[0]?.reason, "asked_never_to_be_contacted");
  }
});
void test("a payers-only plan holds everyone without a running plan", async () => {
  const f = await liftFixture();
  assert.equal((await planReturnedLifts({ ...f, payersOnly: true })).counts.paidPlanned, 1);
  const subject = f.proof.subjects[0];
  assert.ok(subject);
  subject.paid = false;
  const planned = await planReturnedLifts({ ...f, payersOnly: true });
  assert.equal(planned.plan.payersOnly, true);
  assert.equal(planned.counts.planned, 0);
  assert.equal(planned.held[0]?.reason, "not_a_payer");
});
void test("apply reads the deletion requests again and refuses when they changed or are missing", async () => {
  const f = await keptLiftFixture();
  const planned = await planReturnedLifts(f);
  const hash = f.snapshot.rows[0]?.hmac;
  assert.ok(hash);
  const at = new Date(APPLY_TIME).toISOString();
  const before = structuredClone(f.snapshot.rows);
  const refusals: [Partial<Parameters<typeof applyReturnedLifts>[0]>, RegExp][] = [
    [{ loadDeletionRequests: undefined }, /needs current deletion requests/],
    [{ loadDeletionRequests: async () => deletionFiles(PLAN_TIME) }, /captured after the plan/],
    [
      { loadDeletionRequests: async () => deletionFiles(at, { pending: [hash] }) },
      /requested since the plan/,
    ],
    [
      { loadDeletionRequests: async () => deletionFiles(at, { open: [hash] }) },
      /requested since the plan/,
    ],
    [
      {
        loadDeletionRequests: async () => ({
          ...deletionFiles(at),
          open: deletionFiles(PLAN_TIME).open,
        }),
      },
      /captured after the plan/,
    ],
    [
      {
        loadDeletionRequests: async () => ({
          ...deletionFiles(at),
          pending: deletionFiles(PLAN_TIME).pending,
        }),
      },
      /captured after the plan/,
    ],
  ];
  await Promise.all(
    refusals.map(([change, match]) => assert.rejects(applyKept(f, planned, change), match)),
  );
  assert.deepEqual(f.snapshot.rows, before);
  assert.equal((await applyKept(f, planned)).liftedKept, 1);
});
void test("apply refuses when more opt-outs have lost their address and hash than the plan reported", async () => {
  const f = await keptLiftFixture();
  f.proof.optOutsWithoutHash = 2;
  const planned = await planReturnedLifts(f);
  assert.equal(planned.plan.optOutsWithoutHash, 2);
  assert.equal(planned.counts.optOutsWithoutHash, 2);
  const before = structuredClone(f.snapshot.rows);
  const applyWith = (optOutsWithoutHash: number) =>
    applyKept(f, planned, {
      loadProof: async (challenge) => ({
        ...f.proof,
        optOutsWithoutHash,
        challenge,
        capturedAt: new Date(APPLY_TIME).toISOString(),
      }),
    });
  await assert.rejects(applyWith(3), /more opt-outs with a replaced address and no hash/);
  assert.deepEqual(f.snapshot.rows, before);
  // The number is part of what was approved.
  await assert.rejects(
    applyKept(f, { ...planned, plan: { ...planned.plan, optOutsWithoutHash: 3 } }),
    /approval mismatch/,
  );
  assert.equal((await applyWith(1)).liftedKept, 1);
});
void test("apply refuses a kept account whose proof changed since it was read", async () => {
  const changes: ((live: LiveUser, binding: Binding) => void)[] = [
    (_live, binding) => {
      binding.createdAt = "2025-01-01T00:00:00.000Z";
    },
    (live) => {
      live.lastActiveAt = "2026-10-01T00:00:00.000Z";
    },
    (live) => {
      live.banned = true;
    },
  ];
  await Promise.all(
    changes.map(async (change) => {
      const f = await keptLiftFixture();
      const planned = await planReturnedLifts(f);
      const live = f.proof.subjects[0]?.liveUsers[0];
      const binding = f.proof.subjects[0]?.bindings[0];
      assert.ok(live && binding);
      change(live, binding);
      await assert.rejects(applyKept(f, planned), /proof changed|no longer proves/);
      assert.equal(f.snapshot.rows[0]?.liftedAt, null);
    }),
  );
});
void test("a plan can't carry a kept account without its approval, files or case", async () => {
  const f = await keptLiftFixture();
  const { plan } = await planReturnedLifts(f);
  const op = plan.ops[0];
  assert.ok(op?.kept);
  for (const bad of [
    { ...plan, approvedSha256: null },
    { ...plan, deletionRequestsSha256: null },
    { ...plan, ops: [{ ...op, kept: null }] },
    { ...plan, ops: [{ ...op, kind: "proven_return" as const }] },
    { ...plan, ops: [{ ...op, kept: { ...op.kept, moveProof: "read_by_person" as const } }] },
  ])
    assert.throws(() => freezeLiftPlan(bad));
  freezeLiftPlan(plan);
});

export async function liftFixture() {
  const key = "synthetic-returned-key-0123456789";
  const hash = await suppressionHmac("payer@example.invalid", key);
  const subject = returnedFixture();
  subject.hmac = hash;
  const user = subject.liveUsers[0];
  assert.ok(user);
  user.identityHmac = hash;
  const proof = returnedProofSchema.parse({
    format: "egghead-returned-payer-proof/v2",
    optOutsWithoutHash: 0,
    capturedAt: "2026-12-10T00:00:00.000Z",
    challenge: "plan",
    complete: true,
    coverage: ["users", "mailkick_opt_outs", "contacts", "oauth", "email_change_requests"],
    subjects: [subject],
  });
  const snapshot: LiftSnapshot = {
    rows: [
      liftRowSchema.parse({
        hmac: hash,
        source: "rails_mailkick",
        createdAt: "2026-01-01T00:00:00.000Z",
        liftedAt: null,
        liftedSource: null,
        railsReturnedAt: null,
        railsReturnedUserId: null,
        reErasedAt: null,
      }),
    ],
    users: [{ id: "cb20", email: "payer@example.invalid", legacyRailsUserId: "20" }],
  };
  return {
    key,
    proof,
    snapshot,
    target: "f".repeat(64),
    now: Date.parse("2026-12-10T00:00:01.000Z"),
  };
}
function memoryLiftStore(snapshot: LiftSnapshot) {
  const audits = new Map<string, LiftSnapshot["rows"][number]>();
  const store: LiftStore = {
    async transaction(work) {
      const before = structuredClone(snapshot.rows);
      const previousAudits = new Map(audits);
      try {
        return await work({
          snapshot: async () => structuredClone(snapshot),
          previous: async (plan, hash) => audits.get(`${plan}:${hash}`) ?? null,
          write: async (input) => {
            const at = snapshot.rows.findIndex((row) => row.hmac === input.after.hmac);
            if (at < 0) throw new Error("missing fixture row");
            snapshot.rows[at] = input.after;
            audits.set(`${input.planHash}:${input.after.hmac}`, structuredClone(input.after));
          },
        });
      } catch (error) {
        snapshot.rows = before;
        audits.clear();
        for (const [k, v] of previousAudits) audits.set(k, v);
        throw error;
      }
    },
  };
  return store;
}
void test("reader plan is lift-only and source-bound; fresh challenged apply preserves an earlier self-sign-in lift", async () => {
  const f = await liftFixture();
  const row = f.snapshot.rows[0];
  assert.ok(row);
  row.liftedAt = "2026-12-02T00:00:00.000Z";
  row.liftedSource = "self sign-in";
  const planned = await planReturnedLifts(f);
  assert.equal(planned.counts.paidPlanned, 1);
  assert.equal(planned.plan.ops.length, 1);
  assert.equal(row.railsReturnedAt, null);
  const store = memoryLiftStore(f.snapshot);
  const now = Date.parse("2026-12-10T00:01:00.000Z");
  const loadProof = async (challenge: string) => ({
    ...f.proof,
    challenge,
    capturedAt: new Date(now).toISOString(),
  });
  const applied = await applyReturnedLifts({
    ...f,
    plan: planned.plan,
    hash: planned.hash,
    store,
    now: () => now,
    loadProof,
  });
  assert.equal(applied.lifted, 1);
  assert.equal(f.snapshot.rows[0]?.liftedAt, row.liftedAt);
  assert.equal(f.snapshot.rows[0]?.liftedSource, "self sign-in");
  assert.equal(f.snapshot.rows[0]?.railsReturnedUserId, "20");
  assert.equal(f.snapshot.rows[0]?.railsReturnedAt, "2026-12-01T00:00:00.000Z");
  assert.equal(
    (
      await applyReturnedLifts({
        ...f,
        plan: planned.plan,
        hash: planned.hash,
        store,
        now: () => now,
        loadProof,
      })
    ).alreadyApplied,
    1,
  );
});
void test("erase then lift then re-erase holds both replay and a new plan using the old return", async () => {
  const f = await liftFixture();
  const planned = await planReturnedLifts(f);
  const store = memoryLiftStore(f.snapshot);
  const now = Date.parse("2026-12-10T00:01:00.000Z");
  await applyReturnedLifts({
    ...f,
    plan: planned.plan,
    hash: planned.hash,
    store,
    now: () => now,
    loadProof: async (challenge) => ({
      ...f.proof,
      challenge,
      capturedAt: new Date(now).toISOString(),
    }),
  });
  const row = f.snapshot.rows[0];
  assert.ok(row);
  Object.assign(row, {
    liftedAt: null,
    liftedSource: null,
    railsReturnedAt: null,
    railsReturnedUserId: null,
    reErasedAt: new Date(now + 1).toISOString(),
  });
  await assert.rejects(
    applyReturnedLifts({
      ...f,
      plan: planned.plan,
      hash: planned.hash,
      store,
      now: () => now + 2,
      loadProof: async (challenge) => ({
        ...f.proof,
        challenge,
        capturedAt: new Date(now + 2).toISOString(),
      }),
    }),
  );
  const replanned = await planReturnedLifts({ ...f, now: now + 2 });
  assert.equal(replanned.counts.planned, 0);
  assert.equal(replanned.held[0]?.reason, "re_erasure_newer_than_return");
});

void test("stale source, mismatched challenge and changed source proof refuse before any lift", async () => {
  const scenarios = ["old", "challenge", "owner"];
  await Promise.all(
    scenarios.map(async (kind) => {
      const f = await liftFixture();
      const planned = await planReturnedLifts(f);
      const original = structuredClone(f.snapshot.rows);
      const now = Date.parse("2026-12-10T00:01:00.000Z");
      await assert.rejects(
        applyReturnedLifts({
          ...f,
          plan: planned.plan,
          hash: planned.hash,
          store: memoryLiftStore(f.snapshot),
          now: () => now,
          loadProof: async (challenge) => {
            const proof = structuredClone(f.proof);
            proof.capturedAt = kind === "old" ? proof.capturedAt : new Date(now).toISOString();
            proof.challenge = kind === "challenge" ? "replayed" : challenge;
            if (kind === "owner") {
              const b = proof.subjects[0]?.bindings[0];
              assert.ok(b);
              b.ownerUserId = "99";
            }
            return proof;
          },
        }),
      );
      assert.deepEqual(f.snapshot.rows, original);
    }),
  );
});
void test("source capture precedes target locks and proof that expires while waiting for locks refuses", async () => {
  const f = await liftFixture();
  const planned = await planReturnedLifts(f);
  const base = memoryLiftStore(f.snapshot);
  const order: string[] = [];
  let clock = Date.parse("2026-12-10T00:01:00.000Z");
  const store: LiftStore = {
    transaction: (work) =>
      base.transaction((tx) =>
        work({
          ...tx,
          snapshot: async (hashes) => {
            order.push("locked");
            const result = await tx.snapshot(hashes);
            clock += 61_000;
            return result;
          },
        }),
      ),
  };
  await assert.rejects(
    applyReturnedLifts({
      ...f,
      plan: planned.plan,
      hash: planned.hash,
      store,
      now: () => clock,
      loadProof: async (challenge) => {
        order.push("source");
        return { ...f.proof, challenge, capturedAt: new Date(clock).toISOString() };
      },
    }),
  );
  assert.deepEqual(order, ["source", "locked"]);
  assert.equal(f.snapshot.rows[0]?.liftedAt, null);
});

void test("a plan cannot lift a missing or changed CB source binding", async () => {
  const f = await liftFixture();
  const user = f.snapshot.users[0];
  assert.ok(user);
  user.legacyRailsUserId = "10";
  const result = await planReturnedLifts(f);
  assert.equal(result.plan.ops.length, 0);
  assert.equal(result.counts.paidHeld, 1);
  assert.equal(result.held[0]?.reason, "current_cb_source_binding_unproven");
});
