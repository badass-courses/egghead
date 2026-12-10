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
} from "./access-bridge-model";
import {
  bridgeBinding,
  bridgeExclusion,
  bridgeWriterOwned,
  buildBridgePlan,
  validateBridgeInputs,
} from "./access-bridge-plan";
import type { RailsAccessExport } from "./rails-access-delta";

export interface BridgeTransaction {
  /** Current locking read of subjects, relevant grants, memberships, suppression and writer map. */
  snapshot(ops: readonly BridgeOp[]): Promise<BridgeSnapshot>;
  write(op: BridgeOp): Promise<void>;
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
  /** Called for EACH batch before opening its DB transaction. Never uses plan-time custody sets. */
  loadInputs(): Promise<BridgeInputs>;
  batchSize?: number;
  apply?: boolean;
}) {
  const { plan, rails } = input;
  if (plan.target !== input.target || plan.exportSha256 !== rails.sha256)
    throw new Error("bridge plan target or source mismatch");
  const batchSize = input.batchSize ?? 50;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100)
    throw new Error("bridge batch size must be 1 through 100");
  const result = {
    written: 0,
    readback: 0,
    alreadyApplied: 0,
    excluded: 0,
    writerOwned: 0,
    exhausted: 0,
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
    const inputs = await input.loadInputs();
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
        if (await bridgeExclusion(user.email, snapshot, inputs)) {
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
        // Fresh ends use today's clock; the reviewed end must equal the frozen plan clock.
        const reviewedAfter =
          op.kind === "end" ? { ...op.after, expiresAt: allowed?.after.expiresAt } : op.after;
        if (
          !allowed ||
          canonicalBridge(reviewedAfter) !== canonicalBridge(allowed.after) ||
          (op.kind === "end" && op.after.expiresAt !== plan.generatedAt)
        )
          throw new Error("bridge operation no longer authorized by source");
        if (!input.apply) return;
        await tx.write(op);
        const readback = await tx.read(op.after.id);
        if (!sameGrant(readback, op.after)) throw new Error("bridge readback mismatch");
        counts.written++;
        counts.readback++;
      });
      return counts;
    });
    result.written += outcome.written;
    result.readback += outcome.readback;
    result.alreadyApplied += outcome.alreadyApplied;
    result.excluded += outcome.excluded;
    result.writerOwned += outcome.writerOwned;
    result.exhausted += outcome.exhausted;
  });
  return result;
}
