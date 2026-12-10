import { randomUUID } from "node:crypto";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  assertBridgeFresh,
  bridgeHash,
  canonicalBridge,
  hmacSchema,
  indexBridgeRows,
  sequenceBridge,
} from "./access-bridge-model";
import {
  classifyReturnedSubject,
  proofTime,
  railsProofId,
  returnedProofSchema,
  type ReturnedClassification,
  type ReturnedProof,
} from "./returned-payer-proof";

export const liftRowSchema = z.strictObject({
  hmac: hmacSchema,
  source: z.string(),
  createdAt: proofTime,
  liftedAt: proofTime.nullable(),
  liftedSource: z.string().nullable(),
  railsReturnedAt: proofTime.nullable(),
  railsReturnedUserId: railsProofId.nullable(),
  reErasedAt: proofTime.nullable(),
});
export type LiftRow = z.infer<typeof liftRowSchema>;
export type LiftIdentity = { id: string; email: string; legacyRailsUserId: string | null };
export type LiftSnapshot = { rows: LiftRow[]; users: LiftIdentity[] };
const opSchema = z.strictObject({
  hmac: hmacSchema,
  railsUserId: railsProofId,
  erasedUserId: railsProofId,
  cbUserId: z.string().min(1),
  proofSha256: hmacSchema,
  paid: z.boolean(),
  before: z.strictObject({ hmac: hmacSchema, stateSha256: hmacSchema }),
});
const planSchema = z.strictObject({
  format: z.literal("egghead-returned-payer-lift/v1"),
  target: hmacSchema,
  generatedAt: proofTime,
  proofCapturedAt: proofTime,
  maxAgeMs: z.number().int().positive().max(7_200_000),
  ops: z.array(opSchema),
});
export type LiftPlan = z.infer<typeof planSchema>;
export type LiftOp = LiftPlan["ops"][number];
export type LiftHeld = {
  railsUserId: string | null;
  paid: boolean;
  kind: ReturnedClassification["kind"] | "identity_held";
  reason:
    | ReturnedClassification["reason"]
    | "current_cb_source_binding_unproven"
    | "re_erasure_newer_than_return"
    | "source_clock_after_capture"
    | "review_batch_limit";
};
export function parseReturnedProof(bytes: string): ReturnedProof {
  const proof = returnedProofSchema.parse(JSON.parse(bytes));
  if (bytes !== `${canonicalBridge(proof)}\n`) throw new Error("returned proof must be canonical");
  if (new Set(proof.subjects.map((s) => s.hmac)).size !== proof.subjects.length)
    throw new Error("duplicate returned proof subject");
  return proof;
}
export function freezeLiftPlan(value: LiftPlan) {
  const plan = planSchema.parse(value);
  if (
    new Set(plan.ops.map((op) => op.hmac)).size !== plan.ops.length ||
    plan.ops.some((op) => op.hmac !== op.before.hmac)
  )
    throw new Error("duplicate or unbound lift operation");
  const text = `${canonicalBridge(plan)}\n`;
  return { plan, text, hash: bridgeHash(text) };
}
export function parseLiftPlan(text: string, hash: string) {
  if (bridgeHash(text) !== hmacSchema.parse(hash)) throw new Error("lift plan hash mismatch");
  const frozen = freezeLiftPlan(planSchema.parse(JSON.parse(text)));
  if (frozen.text !== text) throw new Error("lift plan must be canonical");
  return frozen.plan;
}
export async function planReturnedLifts(input: {
  proof: ReturnedProof;
  snapshot: LiftSnapshot;
  target: string;
  key: string;
  now: number;
  maxAgeMs?: number;
}) {
  const maxAgeMs = input.maxAgeMs ?? 300_000;
  assertBridgeFresh(input.proof.capturedAt, input.now, maxAgeMs);
  if (!input.key) throw new Error("lift identity key missing");
  const rows = input.snapshot.rows.map((row) => liftRowSchema.parse(row));
  if (
    new Set(rows.map((row) => row.hmac)).size !== rows.length ||
    new Set(input.proof.subjects.map((s) => s.hmac)).size !== input.proof.subjects.length
  )
    throw new Error("ambiguous lift snapshot");
  const identities = await sequenceBridge(input.snapshot.users, async (user) => ({
    ...user,
    hmac: await suppressionHmac(user.email, input.key),
  }));
  const usersByHmac = indexBridgeRows(identities, (user) => user.hmac);
  const usersByRailsId = indexBridgeRows(identities, (user) => user.legacyRailsUserId ?? "");
  const rowsByHmac = new Map(rows.map((row) => [row.hmac, row]));
  const ops: LiftOp[] = [];
  const held: LiftHeld[] = [];
  const counts = {
    listed: 0,
    paidListed: 0,
    planned: 0,
    paidPlanned: 0,
    held: 0,
    paidHeld: 0,
    alreadyLifted: 0,
    paidAlreadyLifted: 0,
  };
  // Paying subjects first; stable tie-break is private custody identity only.
  const subjects = input.proof.subjects.toSorted(
    (a, b) => Number(b.paid) - Number(a.paid) || a.hmac.localeCompare(b.hmac),
  );
  await sequenceBridge(subjects, async (subject) => {
    const before = rowsByHmac.get(subject.hmac);
    if (!before) return; // Unlisted people are outside the operation's write scope.
    counts.listed++;
    if (subject.paid) counts.paidListed++;
    const result = classifyReturnedSubject(subject);
    const hold = (reason: LiftHeld["reason"], kind: LiftHeld["kind"] = result.kind) => {
      held.push({
        railsUserId:
          result.kind === "proven_return"
            ? result.returnedUserId
            : subject.liveUsers.length === 1
              ? (subject.liveUsers[0]?.railsUserId ?? null)
              : null,
        paid: subject.paid,
        kind,
        reason,
      });
      counts.held++;
      if (subject.paid) counts.paidHeld++;
    };
    if (result.kind !== "proven_return") {
      hold(result.reason);
      return;
    }
    if (
      result.returnedCreatedAt > input.proof.capturedAt ||
      result.erasureUpperBound > input.proof.capturedAt
    ) {
      hold("source_clock_after_capture", "identity_held");
      return;
    }
    if (before.reErasedAt !== null && result.returnedCreatedAt <= before.reErasedAt) {
      hold("re_erasure_newer_than_return", "identity_held");
      return;
    }
    const users = usersByHmac.get(subject.hmac) ?? [];
    const user = users[0];
    if (
      users.length !== 1 ||
      !user ||
      user.legacyRailsUserId !== result.returnedUserId ||
      usersByRailsId.get(result.returnedUserId)?.length !== 1
    ) {
      hold("current_cb_source_binding_unproven", "identity_held");
      return;
    }
    if (
      before.liftedAt !== null &&
      before.railsReturnedAt === result.returnedCreatedAt &&
      before.railsReturnedUserId === result.returnedUserId
    ) {
      counts.alreadyLifted++;
      if (subject.paid) counts.paidAlreadyLifted++;
      return;
    }
    if (ops.length >= 100) {
      hold("review_batch_limit", "identity_held");
      return;
    }
    ops.push({
      hmac: subject.hmac,
      railsUserId: result.returnedUserId,
      erasedUserId: result.erasedUserId,
      cbUserId: user.id,
      proofSha256: bridgeHash(canonicalBridge(subject)),
      paid: subject.paid,
      before: { hmac: before.hmac, stateSha256: bridgeHash(canonicalBridge(before)) },
    });
    counts.planned++;
    if (subject.paid) counts.paidPlanned++;
  });
  // An incomplete source export may not silently omit listed identities.
  for (const row of rows)
    if (!input.proof.subjects.some((subject) => subject.hmac === row.hmac))
      throw new Error("returned proof omits listed identity");
  const frozen = freezeLiftPlan({
    format: "egghead-returned-payer-lift/v1",
    target: input.target,
    generatedAt: new Date(input.now).toISOString(),
    proofCapturedAt: input.proof.capturedAt,
    maxAgeMs,
    ops,
  });
  return { ...frozen, held, counts };
}
export interface LiftTransaction {
  snapshot(hmacs: string[]): Promise<LiftSnapshot>;
  previous(planHash: string, hmac: string): Promise<LiftRow | null>;
  write(input: {
    before: LiftRow;
    after: LiftRow;
    planHash: string;
    proofHash: string;
    at: string;
  }): Promise<void>;
}
export interface LiftStore {
  transaction<T>(work: (tx: LiftTransaction) => Promise<T>): Promise<T>;
}
/** Fresh source capture precedes the target locking transaction. Locks are never
 * held across a Rails export. Recheck proof freshness after acquiring target locks.
 * No identity, grant or consent writes.
 */
export async function applyReturnedLifts(input: {
  plan: LiftPlan;
  hash: string;
  target: string;
  key: string;
  store: LiftStore;
  loadProof(challenge: string): Promise<ReturnedProof>;
  now(): number;
}) {
  if (
    freezeLiftPlan(input.plan).hash !== input.hash ||
    input.plan.target !== input.target ||
    !input.key
  )
    throw new Error("lift plan target or approval mismatch");
  if (input.plan.ops.length > 100) throw new Error("review at most 100 lifts per atomic plan");
  assertBridgeFresh(input.plan.generatedAt, input.now(), input.plan.maxAgeMs);
  const challenge = randomUUID();
  const proof = returnedProofSchema.parse(await input.loadProof(challenge));
  assertBridgeFresh(proof.capturedAt, input.now(), Math.min(input.plan.maxAgeMs, 60_000));
  if (
    proof.challenge !== challenge ||
    proof.capturedAt <= input.plan.generatedAt ||
    proof.capturedAt <= input.plan.proofCapturedAt
  )
    throw new Error("apply needs freshly challenged source proof");
  if (new Set(proof.subjects.map((s) => s.hmac)).size !== proof.subjects.length)
    throw new Error("duplicate fresh proof identity");
  return input.store.transaction(async (tx) => {
    const snapshot = await tx.snapshot(input.plan.ops.map((op) => op.hmac));
    assertBridgeFresh(proof.capturedAt, input.now(), Math.min(input.plan.maxAgeMs, 60_000));
    const identities = await sequenceBridge(snapshot.users, async (user) => ({
      id: user.id,
      railsUserId: user.legacyRailsUserId,
      hmac: await suppressionHmac(user.email, input.key),
    }));
    const usersByHmac = indexBridgeRows(identities, (user) => user.hmac);
    const usersByRailsId = indexBridgeRows(identities, (user) => user.railsUserId ?? "");
    const result = { lifted: 0, alreadyApplied: 0 };
    await sequenceBridge(input.plan.ops, async (op) => {
      const subject = proof.subjects.find((s) => s.hmac === op.hmac);
      if (!subject || bridgeHash(canonicalBridge(subject)) !== op.proofSha256)
        throw new Error("returned source proof changed");
      const classified = classifyReturnedSubject(subject);
      if (
        classified.kind !== "proven_return" ||
        classified.returnedUserId !== op.railsUserId ||
        classified.erasedUserId !== op.erasedUserId ||
        classified.returnedCreatedAt > proof.capturedAt ||
        classified.erasureUpperBound > proof.capturedAt
      )
        throw new Error("fresh source proof no longer proves return");
      const row = snapshot.rows.find((r) => r.hmac === op.hmac);
      if (!row) throw new Error("listed lift row disappeared");
      const users = usersByHmac.get(op.hmac) ?? [];
      if (
        users.length !== 1 ||
        users[0]?.id !== op.cbUserId ||
        users[0]?.railsUserId !== op.railsUserId ||
        usersByRailsId.get(op.railsUserId)?.length !== 1
      )
        throw new Error("current CB identity changed");
      const previous = await tx.previous(input.hash, op.hmac);
      if (previous) {
        if (canonicalBridge(previous) !== canonicalBridge(row))
          throw new Error("lift was re-armed or changed after apply");
        result.alreadyApplied++;
        return;
      }
      if (bridgeHash(canonicalBridge(row)) !== op.before.stateSha256)
        throw new Error("lift target changed after plan");
      const at = new Date(input.now()).toISOString();
      const after = {
        ...row,
        liftedAt: row.liftedAt ?? at,
        liftedSource: row.liftedAt !== null ? row.liftedSource : "returned on Rails",
        railsReturnedAt: classified.returnedCreatedAt,
        railsReturnedUserId: op.railsUserId,
      };
      await tx.write({
        before: row,
        after,
        planHash: input.hash,
        proofHash: bridgeHash(canonicalBridge(proof)),
        at,
      });
      result.lifted++;
    });
    assertBridgeFresh(proof.capturedAt, input.now(), Math.min(input.plan.maxAgeMs, 60_000));
    return result;
  });
}
