import {
  assertBridgeFresh,
  sameGrant,
  canonicalBridge,
  sequenceBridge,
  type BridgeGrant,
  type BridgeInputs,
  type BridgeOp,
  type BridgePlan,
  type BridgeSnapshot,
  type BridgeHeld,
} from "./access-bridge-model";
import {
  bridgeBinding,
  bridgeExclusion,
  bridgeWriterOwned,
  buildBridgePlan,
  validateBridgeInputs,
  validateBridgeCustody,
} from "./access-bridge-plan";
import type { RailsAccessExport } from "./rails-access-delta";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";

export interface BridgeTransaction {
  /** Current locking read of subjects, relevant grants, memberships, suppression and writer map. */
  snapshot(ops: readonly BridgeOp[]): Promise<BridgeSnapshot>;
  write(op: BridgeOp): Promise<"written" | "held">;
  read(id: string): Promise<BridgeGrant | null>;
}
export interface BridgeStore {
  transaction<T>(work: (tx: BridgeTransaction) => Promise<T>): Promise<T>;
}
/**
 * Lifecycle: frozen -> validated -> batch transaction -> recheck custody ->
 * lock/current-read -> compare -> write -> readback -> commit -> next batch.
 * Any fault rolls back that batch; prior commits are retryable by exact readback.
 * No durable cursor and no boolean combinations stand in for row state.
 */
export async function applyBridgePlan(input: {
  plan: BridgePlan;
  rails: RailsAccessExport;
  target: string;
  store: BridgeStore;
  /** Called before each transaction AND immediately before its COMMIT. Never uses plan-time custody sets. */
  loadInputs(): Promise<BridgeInputs>;
  batchSize?: number;
  apply?: boolean;
}) {
  const { plan, rails } = input;
  if (plan.target !== input.target || plan.exportSha256 !== rails.sha256)
    throw new Error("bridge plan target or source mismatch");
  const batchSize = input.batchSize ?? 25;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50)
    throw new Error("bridge batch size must be 1 through 50");
  const held: BridgeHeld[] = [];
  const result = {
    written: 0,
    readback: 0,
    alreadyApplied: 0,
    excluded: 0,
    writerOwned: 0,
    exhausted: 0,
    heldCount: 0,
    held,
    dryRun: !input.apply,
  };
  // Even an empty plan validates fresh custody and the embedded export clock.
  const initial = await input.loadInputs();
  assertBridgeFresh(plan.exportedAt, initial.now, plan.maxAgeMs);
  const batches = Array.from(
    { length: Math.max(1, Math.ceil(plan.ops.length / batchSize)) },
    (_, index) => plan.ops.slice(index * batchSize, (index + 1) * batchSize),
  );
  await sequenceBridge(batches, async (batch) => {
    const inputs = structuredClone(await input.loadInputs());
    inputs.maxAgeMs = plan.maxAgeMs;
    const outcome = await input.store.transaction(async (tx) => {
      assertBridgeFresh(plan.exportedAt, inputs.now, plan.maxAgeMs);
      const snapshot = await tx.snapshot(batch);
      await validateBridgeInputs(snapshot, inputs, rails.manifest.exportedAt);
      const boundRailsIds = new Set(snapshot.users.map((user) => user.legacyRailsUserId));
      const scopedRails = {
        ...rails,
        users: rails.users.filter((user) => boundRailsIds.has(user.railsUserId)),
      };
      const fresh = await buildBridgePlan({
        rails: scopedRails,
        snapshot,
        inputs,
        target: plan.target,
      });
      const counts = {
        written: 0,
        readback: 0,
        alreadyApplied: 0,
        excluded: 0,
        writerOwned: 0,
        exhausted: 0,
        heldCount: 0,
      };
      await sequenceBridge(batch, async (op) => {
        const users = snapshot.users.filter((user) => user.id === op.subject.userId);
        const user = users[0];
        if (
          users.length !== 1 ||
          !user ||
          user.legacyRailsUserId !== op.subject.railsUserId ||
          user.email !== op.subject.email ||
          bridgeBinding(user, scopedRails)
        )
          throw new Error("bridge subject binding drift");
        if (
          await bridgeExclusion(
            user.email,
            snapshot,
            inputs,
            undefined,
            user.legacyRailsUserId ?? undefined,
          )
        ) {
          counts.excluded++;
          return;
        }
        if (bridgeWriterOwned(op.after, snapshot)) {
          counts.writerOwned++;
          return;
        }
        if (
          op.after.sourceType === "rails_account_subscription" &&
          inputs.exhausted.pairs.some(
            (pair) => pair.railsAccountSubscriptionId === op.after.sourceId,
          )
        ) {
          counts.exhausted++;
          return;
        }
        const current = await tx.read(op.after.id);
        if (sameGrant(current, op.after)) {
          counts.alreadyApplied++;
          counts.readback++;
          return;
        }
        if (!sameGrant(current, op.before)) throw new Error("bridge grant drift");
        const allowed = fresh.ops.find(
          (candidate) => candidate.after.id === op.after.id && candidate.kind === op.kind,
        );
        if (!allowed || !sameGrant(op.after, allowed.after)) {
          held.push({ ...op.subject, reason: "ambiguous", detail: "source-no-longer-authorized" });
          counts.heldCount++;
          return;
        }
        if (!input.apply) return;
        if ((await tx.write(op)) === "held") {
          held.push({ ...op.subject, reason: "ambiguous", detail: "sql-boundary-or-scope-guard" });
          counts.heldCount++;
          return;
        }
        const readback = await tx.read(op.after.id);
        if (!sameGrant(readback, op.after)) throw new Error("bridge readback mismatch");
        counts.written++;
        counts.readback++;
      });
      // Hash every reached peer BEFORE the last custody read. After that read
      // only synchronous validation/comparison runs before COMMIT: no crypto
      // or external I/O. Cross-system atomicity is impossible here. A deletion
      // arriving in the few ms from final capture to COMMIT is caught on the
      // next run; erasure handling, not this grant-only tool, removes access.
      const rosterHmacs = await sequenceBridge(
        snapshot.users.filter((user) => normalizeSuppressionEmail(user.email)),
        (user) => suppressionHmac(user.email, inputs.key),
      );
      const verifiedCanaries = canonicalBridge(inputs.canaries);
      const beforeCommit = await input.loadInputs();
      beforeCommit.maxAgeMs = plan.maxAgeMs;
      validateBridgeCustody(beforeCommit, rails.manifest.exportedAt);
      if (
        beforeCommit.key !== inputs.key ||
        canonicalBridge(beforeCommit.canaries) !== verifiedCanaries
      )
        throw new Error("custody identity proof changed before commit");
      if (
        rosterHmacs.some(
          (hmac) =>
            inputs.pending.hmacs.includes(hmac) !== beforeCommit.pending.hmacs.includes(hmac) ||
            inputs.open.hmacs.includes(hmac) !== beforeCommit.open.hmacs.includes(hmac),
        )
      )
        throw new Error("deletion or open-erasure custody changed before commit");
      if (
        batch.some(
          (op) =>
            inputs.exhausted.pairs.some(
              (pair) => pair.railsAccountSubscriptionId === op.after.sourceId,
            ) !==
            beforeCommit.exhausted.pairs.some(
              (pair) => pair.railsAccountSubscriptionId === op.after.sourceId,
            ),
        )
      )
        throw new Error("exhausted custody changed before commit");
      return counts;
    });
    result.written += outcome.written;
    result.readback += outcome.readback;
    result.alreadyApplied += outcome.alreadyApplied;
    result.excluded += outcome.excluded;
    result.writerOwned += outcome.writerOwned;
    result.exhausted += outcome.exhausted;
    result.heldCount += outcome.heldCount;
  });
  return result;
}
