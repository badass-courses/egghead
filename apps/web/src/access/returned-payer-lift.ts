import { DO_NOT_CONTACT_SOURCE } from "../db/erasure-suppression";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  assertBridgeFresh,
  bridgeHash,
  canonicalBridge,
  hmacSchema,
  indexBridgeRows,
  openSchema,
  pendingSchema,
  sequenceBridge,
} from "./access-bridge-model";
import {
  classifyReturnedSubject,
  readingReasonSchema,
  proofTime,
  railsProofId,
  returnedProofSchema,
  type ReturnedClassification,
  type ReturnedProof,
  type ReturnedSubject,
} from "./returned-payer-proof";

export const liftRowSchema = z.strictObject({
  hmac: hmacSchema,
  source: z.string(),
  createdAt: proofTime,
  liftedAt: proofTime.nullable(),
  liftedSource: z.string().nullable(),
  /** For a return, when the new Rails account was created. For a kept account,
   * the last write to the deleted one. That is an upper bound on the deletion,
   * not on when the address came back, so it can be later than a re-erasure that
   * followed the move. A kept account that was erased again is therefore never
   * lifted, whatever the times say. Never the account's last activity either: a
   * page view must not be able to undo an erasure. */
  railsReturnedAt: proofTime.nullable(),
  railsReturnedUserId: railsProofId.nullable(),
  reErasedAt: proofTime.nullable(),
});
export type LiftRow = z.infer<typeof liftRowSchema>;
export type LiftIdentity = { id: string; email: string; legacyRailsUserId: string | null };
export type LiftSnapshot = { rows: LiftRow[]; users: LiftIdentity[] };
/** A support or desk case: an opaque reference, never an address or a name. */
const caseRefSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/);
export const approvedSchema = z
  .strictObject({
    format: z.literal("egghead-returned-payer-approved/v1"),
    accounts: z.array(
      z.strictObject({ userId: z.string().min(1), caseRef: caseRefSchema.nullable() }),
    ),
  })
  .refine(
    ({ accounts }) => new Set(accounts.map(({ userId }) => userId)).size === accounts.length,
    "duplicate approved account",
  );
export type LiftApproved = z.infer<typeof approvedSchema>;
/** A mistake in what the operator passed. The message is fixed text with nothing
 * private in it, so the command can print it. */
export class LiftInputError extends Error {
  override readonly name = "LiftInputError";
}
/** Who has asked to be deleted. Rails keeps these in its job queues, not its
 * database, so they come from the same two private files the access bridge reads. */
export const deletionRequestsSchema = z.strictObject({
  pending: pendingSchema,
  open: openSchema,
});
export type DeletionRequests = z.infer<typeof deletionRequestsSchema>;
const DELETION_REQUESTS_MAX_AGE_MS = 300_000;
/** Before this, an account could change address without opening a link sent to
 * the new one. */
const ADDRESS_CONFIRMED_FROM = "2026-12-23T00:00:00.000Z";
const moveProofSchema = z.enum(["deletion_opt_out", "leftover_change_request", "read_by_person"]);
const keptSchema = z.strictObject({
  moveProof: moveProofSchema,
  caseRef: caseRefSchema.nullable(),
  /** What the person had to settle. Apply refuses if it is something else by then. */
  readFor: readingReasonSchema.nullable(),
  /** The address may have been taken without a link sent to it, so whoever reads
   * the plan checks that it does belong to this account's holder now. */
  addressUnconfirmed: z.boolean(),
  lastActiveAt: proofTime,
});
const opSchema = z.strictObject({
  kind: z.enum(["proven_return", "kept_account"]),
  /** Set for a kept account only. */
  kept: keptSchema.nullable(),
  hmac: hmacSchema,
  railsUserId: railsProofId,
  erasedUserId: railsProofId,
  cbUserId: z.string().min(1),
  proofSha256: hmacSchema,
  paid: z.boolean(),
  before: z.strictObject({ hmac: hmacSchema, stateSha256: hmacSchema }),
});
const planSchema = z.strictObject({
  format: z.literal("egghead-returned-payer-lift/v2"),
  target: hmacSchema,
  generatedAt: proofTime,
  payersOnly: z.boolean(),
  approvedSha256: hmacSchema.nullable(),
  /** Set when the plan checked for deletion requests. Apply then needs both
   * files again, with newer pending evidence. */
  deletionRequestsSha256: hmacSchema.nullable(),
  proofCapturedAt: proofTime,
  /** What the person approving the plan saw. Apply refuses if it has grown. */
  optOutsWithoutHash: z.number().int().nonnegative(),
  maxAgeMs: z.number().int().positive().max(7_200_000),
  ops: z.array(opSchema),
});
export type LiftPlan = z.infer<typeof planSchema>;
export type LiftOp = LiftPlan["ops"][number];
export type LiftHeld = {
  hmac: string;
  userId: string | null;
  paid: boolean;
  kind: ReturnedClassification["kind"] | "identity_held";
  reason:
    | ReturnedClassification["reason"]
    | "asked_never_to_be_contacted"
    | "current_cb_source_binding_unproven"
    | "not_a_payer"
    | "deletion_requests_not_read"
    | "open_deletion_request"
    | "not_approved"
    | "approval_needs_case_reference"
    | "re_erasure_newer_than_return"
    | "kept_re_erased"
    | "source_clock_after_capture"
    | "review_batch_limit";
};
/** What became of each approved account. Every id on the list gets one. */
export type LiftApprovalOutcome = {
  userId: string;
  caseRef: string | null;
  outcome: "planned" | "already_lifted" | "unused";
  reason: LiftHeld["reason"] | "account_not_found" | "address_not_suppressed" | null;
};
/** The subject without its last activity, which changes at every request and
 * would make the same proof look new at apply. Activity is checked again there. */
export function liftProofSha256(subject: ReturnedSubject) {
  return bridgeHash(
    canonicalBridge({
      ...subject,
      liveUsers: subject.liveUsers.map(({ lastActiveAt: _moves, ...live }) => live),
    }),
  );
}
function deletionHmacs(requests: DeletionRequests, now: number, maxAgeMs: number) {
  const { pending, open } = deletionRequestsSchema.parse(requests);
  const limit = Math.min(maxAgeMs, DELETION_REQUESTS_MAX_AGE_MS);
  assertBridgeFresh(pending.generatedAt, now, limit);
  assertBridgeFresh(open.generatedAt, now, limit);
  return new Set([...pending.hmacs, ...open.hmacs]);
}
type LiftFacts = {
  kind: LiftOp["kind"];
  erasedUserId: string;
  returnedUserId: string;
  erasureUpperBound: string;
  returnedCreatedAt: string;
  /** Goes to `railsReturnedAt`; see there. */
  returnedAt: string;
};
/** Everything a lift needs except approval, or null when nothing can lift it. */
function liftFacts(result: ReturnedClassification): LiftFacts | null {
  if (
    result.kind !== "proven_return" &&
    result.kind !== "kept_account" &&
    result.kind !== "kept_needs_reading"
  )
    return null;
  const { erasedUserId, returnedUserId, erasureUpperBound, returnedCreatedAt } = result;
  const returned = result.kind === "proven_return";
  return {
    kind: returned ? "proven_return" : "kept_account",
    erasedUserId,
    returnedUserId,
    erasureUpperBound,
    returnedCreatedAt,
    returnedAt: returned ? returnedCreatedAt : erasureUpperBound,
  };
}
const readFor = (result: ReturnedClassification) =>
  result.kind === "kept_needs_reading" ? result.reason : null;
/** Whether anything this lift stands on is dated after the proof was collected. */
function datedAfterCapture(facts: LiftFacts, subject: ReturnedSubject, capturedAt: string) {
  const times = [facts.returnedCreatedAt, facts.erasureUpperBound];
  if (facts.kind === "kept_account")
    for (const live of subject.liveUsers)
      times.push(...(live.lastActiveAt ? [live.lastActiveAt] : []), ...live.addressRequestedAt);
  return times.some((at) => at > capturedAt);
}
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
  if (
    plan.ops.some(
      (op) =>
        (op.kind === "kept_account") !== (op.kept !== null) ||
        (op.kept?.moveProof === "read_by_person") !== Boolean(op.kept?.readFor) ||
        (op.kept?.readFor && op.kept.caseRef === null),
    )
  )
    throw new Error("kept account operation without its move proof");
  if (
    plan.ops.some((op) => op.kept) &&
    (plan.approvedSha256 === null || plan.deletionRequestsSha256 === null)
  )
    throw new Error("kept accounts need approval and deletion requests");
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
  /** Plan only accounts with a running plan. */
  payersOnly?: boolean;
  /** Accounts a person has read. Always needed for a kept account. When given, it is
   * the whole scope: nobody else is planned, whether they pay or not. */
  approved?: LiftApproved;
  deletionRequests?: DeletionRequests;
}) {
  const maxAgeMs = input.maxAgeMs ?? 300_000;
  assertBridgeFresh(input.proof.capturedAt, input.now, maxAgeMs);
  if (!input.key) throw new Error("lift identity key missing");
  const payersOnly = input.payersOnly ?? false;
  const approved = input.approved ? approvedSchema.parse(input.approved) : null;
  const approvals = new Map(approved?.accounts.map((account) => [account.userId, account]));
  const deleting = input.deletionRequests
    ? deletionHmacs(input.deletionRequests, input.now, maxAgeMs)
    : null;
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
  const hmacById = new Map(identities.map((user) => [user.id, user.hmac]));
  if ([...approvals.keys()].some((id) => !hmacById.has(id) && railsProofId.safeParse(id).success))
    throw new LiftInputError(
      "The approved list has a Rails account id. Use the account's id on the new site: its user row holds the Rails id in legacyRailsUserId.",
    );
  const rowsByHmac = new Map(rows.map((row) => [row.hmac, row]));
  const ops: LiftOp[] = [];
  const held: LiftHeld[] = [];
  const settled = new Map<string, Pick<LiftApprovalOutcome, "outcome" | "reason">>();
  const counts = {
    kinds: { proven_return: 0, kept_account: 0 },
    keptMoveProofs: { deletion_opt_out: 0, leftover_change_request: 0, read_by_person: 0 },
    approved: approvals.size,
    approvedUnused: 0,
    optOutsWithoutHash: input.proof.optOutsWithoutHash,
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
        hmac: subject.hmac,
        userId:
          usersByHmac.get(subject.hmac)?.length === 1
            ? (usersByHmac.get(subject.hmac)?.[0]?.id ?? null)
            : null,
        paid: subject.paid,
        kind,
        reason,
      });
      settled.set(subject.hmac, { outcome: "unused", reason });
      counts.held++;
      if (subject.paid) counts.paidHeld++;
    };
    // No proof and no approval overrides this: the person asked for no contact at all.
    if (before.source === DO_NOT_CONTACT_SOURCE) {
      hold("asked_never_to_be_contacted", "identity_held");
      return;
    }
    if (payersOnly && !subject.paid) {
      hold("not_a_payer");
      return;
    }
    const facts = liftFacts(result);
    if (!facts) {
      hold(result.reason);
      return;
    }
    if (datedAfterCapture(facts, subject, input.proof.capturedAt)) {
      hold("source_clock_after_capture", "identity_held");
      return;
    }
    if (before.reErasedAt !== null && facts.kind === "kept_account") {
      hold("kept_re_erased", "identity_held");
      return;
    }
    if (before.reErasedAt !== null && facts.returnedAt <= before.reErasedAt) {
      hold("re_erasure_newer_than_return", "identity_held");
      return;
    }
    const users = usersByHmac.get(subject.hmac) ?? [];
    const user = users[0];
    if (
      users.length !== 1 ||
      !user ||
      user.legacyRailsUserId !== facts.returnedUserId ||
      usersByRailsId.get(facts.returnedUserId)?.length !== 1
    ) {
      hold("current_cb_source_binding_unproven", "identity_held");
      return;
    }
    if (
      before.liftedAt !== null &&
      before.railsReturnedAt === facts.returnedAt &&
      before.railsReturnedUserId === facts.returnedUserId
    ) {
      settled.set(subject.hmac, { outcome: "already_lifted", reason: null });
      counts.alreadyLifted++;
      if (subject.paid) counts.paidAlreadyLifted++;
      return;
    }
    if (facts.kind === "kept_account" && !deleting) {
      hold("deletion_requests_not_read", "identity_held");
      return;
    }
    if (deleting?.has(subject.hmac)) {
      hold("open_deletion_request", "identity_held");
      return;
    }
    const approval = approvals.get(user.id);
    // Say what the reader has to settle, not only that nobody has.
    if (result.kind === "kept_needs_reading" && !approval) {
      hold(result.reason);
      return;
    }
    if (result.kind === "kept_needs_reading" && approval?.caseRef === null) {
      hold("approval_needs_case_reference");
      return;
    }
    if (!approval && (approved || facts.kind === "kept_account")) {
      hold("not_approved");
      return;
    }
    const kept =
      result.kind === "kept_account" || result.kind === "kept_needs_reading"
        ? keptSchema.parse({
            moveProof: result.kind === "kept_account" ? result.moveProof : "read_by_person",
            caseRef: approval?.caseRef ?? null,
            readFor: readFor(result),
            addressUnconfirmed:
              result.kind !== "kept_account" || result.movedAfter < ADDRESS_CONFIRMED_FROM,
            lastActiveAt: result.lastActiveAt,
          })
        : null;
    if (ops.length >= 100) {
      hold("review_batch_limit", "identity_held");
      return;
    }
    ops.push({
      kind: facts.kind,
      kept,
      hmac: subject.hmac,
      railsUserId: facts.returnedUserId,
      erasedUserId: facts.erasedUserId,
      cbUserId: user.id,
      proofSha256: liftProofSha256(subject),
      paid: subject.paid,
      before: { hmac: before.hmac, stateSha256: bridgeHash(canonicalBridge(before)) },
    });
    settled.set(subject.hmac, { outcome: "planned", reason: null });
    counts.kinds[facts.kind]++;
    if (kept) counts.keptMoveProofs[kept.moveProof]++;
    counts.planned++;
    if (subject.paid) counts.paidPlanned++;
  });
  const approvalOutcomes = [...approvals.values()].map(
    ({ userId, caseRef }): LiftApprovalOutcome => {
      const hmac = hmacById.get(userId);
      const outcome = hmac === undefined ? undefined : settled.get(hmac);
      if (outcome) return { userId, caseRef, outcome: outcome.outcome, reason: outcome.reason };
      const reason = hmac === undefined ? "account_not_found" : "address_not_suppressed";
      return { userId, caseRef, outcome: "unused", reason };
    },
  );
  counts.approvedUnused = approvalOutcomes.filter(({ outcome }) => outcome === "unused").length;
  // An incomplete source export may not silently omit listed identities.
  for (const row of rows)
    if (!input.proof.subjects.some((subject) => subject.hmac === row.hmac))
      throw new Error("returned proof omits listed identity");
  const frozen = freezeLiftPlan({
    format: "egghead-returned-payer-lift/v2",
    target: input.target,
    generatedAt: new Date(input.now).toISOString(),
    payersOnly,
    approvedSha256: approved ? bridgeHash(canonicalBridge(approved)) : null,
    deletionRequestsSha256: input.deletionRequests
      ? bridgeHash(canonicalBridge(input.deletionRequests))
      : null,
    proofCapturedAt: input.proof.capturedAt,
    optOutsWithoutHash: counts.optOutsWithoutHash,
    maxAgeMs,
    ops,
  });
  return { ...frozen, held, approvalOutcomes, counts };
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
    /** Named in the audit row: how the address was shown to have come back. */
    moveProof: NonNullable<LiftOp["kept"]>["moveProof"] | null;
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
  /** Needed when the plan checked for deletion requests. */
  loadDeletionRequests?: (() => Promise<DeletionRequests>) | undefined;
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
  // A new one could hide a second deleted account for an address in the plan.
  if (proof.optOutsWithoutHash > input.plan.optOutsWithoutHash)
    throw new LiftInputError(
      "There are more opt-outs with a replaced address and no hash than when the plan was made. Find out why, then make a new plan.",
    );
  if (new Set(proof.subjects.map((s) => s.hmac)).size !== proof.subjects.length)
    throw new Error("duplicate fresh proof identity");
  // Read last, and like the source proof before any lock is taken. A request made
  // after this is caught by the lift check that runs before every erasure.
  const requests =
    input.plan.deletionRequestsSha256 === null ? null : await input.loadDeletionRequests?.();
  if (requests === undefined) throw new Error("apply needs current deletion requests");
  if (
    requests &&
    (requests.pending.generatedAt <= input.plan.generatedAt ||
      requests.open.generatedAt <= input.plan.generatedAt)
  )
    throw new LiftInputError(
      "Apply needs both deletion files captured after the plan. At least one is older.",
    );
  const refuseDeleting = () => {
    if (!requests) return;
    const deleting = deletionHmacs(requests, input.now(), input.plan.maxAgeMs);
    if (input.plan.ops.some((op) => deleting.has(op.hmac)))
      throw new Error("deletion requested since the plan");
  };
  refuseDeleting();
  return input.store.transaction(async (tx) => {
    const snapshot = await tx.snapshot(input.plan.ops.map((op) => op.hmac));
    assertBridgeFresh(proof.capturedAt, input.now(), Math.min(input.plan.maxAgeMs, 60_000));
    refuseDeleting();
    const identities = await sequenceBridge(snapshot.users, async (user) => ({
      id: user.id,
      railsUserId: user.legacyRailsUserId,
      hmac: await suppressionHmac(user.email, input.key),
    }));
    const usersByHmac = indexBridgeRows(identities, (user) => user.hmac);
    const usersByRailsId = indexBridgeRows(identities, (user) => user.railsUserId ?? "");
    const totals = { lifted: 0, liftedKept: 0, alreadyApplied: 0 };
    await sequenceBridge(input.plan.ops, async (op) => {
      const subject = proof.subjects.find((s) => s.hmac === op.hmac);
      if (!subject || liftProofSha256(subject) !== op.proofSha256)
        throw new Error("returned source proof changed");
      const result = classifyReturnedSubject(subject);
      const classified = liftFacts(result);
      const moveProof =
        result.kind === "kept_account"
          ? result.moveProof
          : result.kind === "kept_needs_reading"
            ? "read_by_person"
            : null;
      if (
        !classified ||
        // This settles the kind too: only a kept account has a move proof.
        moveProof !== (op.kept?.moveProof ?? null) ||
        readFor(result) !== (op.kept?.readFor ?? null) ||
        classified.returnedUserId !== op.railsUserId ||
        classified.erasedUserId !== op.erasedUserId ||
        datedAfterCapture(classified, subject, proof.capturedAt) ||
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
        totals.alreadyApplied++;
        return;
      }
      if (bridgeHash(canonicalBridge(row)) !== op.before.stateSha256)
        throw new Error("lift target changed after plan");
      const at = new Date(input.now()).toISOString();
      const after = {
        ...row,
        liftedAt: row.liftedAt ?? at,
        liftedSource:
          row.liftedAt !== null
            ? row.liftedSource
            : op.kind === "kept_account"
              ? "kept on Rails"
              : "returned on Rails",
        railsReturnedAt: classified.returnedAt,
        railsReturnedUserId: op.railsUserId,
      };
      await tx.write({
        before: row,
        after,
        planHash: input.hash,
        proofHash: bridgeHash(canonicalBridge(proof)),
        at,
        moveProof,
      });
      totals.lifted++;
      if (op.kind === "kept_account") totals.liftedKept++;
    });
    assertBridgeFresh(proof.capturedAt, input.now(), Math.min(input.plan.maxAgeMs, 60_000));
    refuseDeleting();
    return totals;
  });
}
