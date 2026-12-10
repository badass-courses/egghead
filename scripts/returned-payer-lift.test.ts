import assert from "node:assert/strict";
import { test } from "node:test";
import { createSuppressionCheck, suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  planReturnedLifts,
  applyReturnedLifts,
  liftRowSchema,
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
      },
    ],
    bindings: [
      {
        optOutId: "100",
        kind: "User",
        ownerUserId: "10",
        owner: { railsUserId: "10", scrubbed: true, updatedAt: "2026-11-01T00:00:00.000Z" },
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
];
for (const scenario of negativeProofCases)
  void test(scenario.name, () => {
    const subject = returnedFixture();
    scenario.change(subject);
    assert.deepEqual(classifyReturnedSubject(subject), scenario.expected);
  });
for (const createdAt of ["2026-10-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z"])
  void test(`return must be strictly after the deletion bound (${createdAt})`, () => {
    const subject = returnedFixture();
    const live = subject.liveUsers[0];
    assert.ok(live);
    live.createdAt = createdAt;
    assert.deepEqual(classifyReturnedSubject(subject), {
      kind: "unproven",
      reason: "not_strictly_after_erasure",
    });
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

export async function liftFixture() {
  const key = "synthetic-returned-key";
  const hash = await suppressionHmac("payer@example.invalid", key);
  const subject = returnedFixture();
  subject.hmac = hash;
  const user = subject.liveUsers[0];
  assert.ok(user);
  user.identityHmac = hash;
  const proof = returnedProofSchema.parse({
    format: "egghead-returned-payer-proof/v1",
    capturedAt: "2026-12-10T00:00:00.000Z",
    challenge: "plan",
    complete: true,
    coverage: ["users", "mailkick_opt_outs", "contacts", "oauth"],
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
