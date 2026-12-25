import { z } from "zod";
import { rediscoveryFindings } from "./erasure-cb-rediscovery";
import { scalar, keyed, type Snapshot, type Match } from "./erasure-cb-model";
import {
  queryRows,
  deadlineTimeout,
  verifyBatch,
  changeBatches,
  isReadBudgetError,
  type Db,
} from "./erasure-cb-store";
import { discover, heldOwnSnapshot, targeted, type Discovery } from "./erasure-cb-reads";
import { inventory } from "./erasure-cb-store";
import { errorCode, refuse } from "./erasure-cb-evidence";
import { heldChanges } from "./erasure-cb-held";
import { sequence } from "./erasure-cb-sequence";
import { legacyIndexMarkers, type LegacyIndexAccess } from "./erasure-cb-legacy-index";
import {
  holdLegacyIndexForReadback,
  legacyIndexMarkersPresent,
  legacyIndexRemaining,
} from "./erasure-cb-legacy-index-db";
import { assertNativeSignupErased } from "./erasure-cb-native-signup";
const row = z.record(z.string(), scalar),
  snapshot = z.record(z.string(), z.array(row)),
  change = z.object({ table: z.string(), key: row, before: row, set: row.nullable() });
/**
 * What the CourseBuilder writers were doing during a run. Always recorded. The
 * subscription writer is never paused; only the grant writer can be.
 */
export const writersSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("running") }),
  z.object({ state: z.literal("grant-writer-paused"), reference: z.string() }),
]);
export type Writers = z.infer<typeof writersSchema>;
export function writersFrom(pauseReference: string | undefined): Writers {
  if (pauseReference === undefined) return { state: "running" };
  if (!/^[A-Za-z0-9][A-Za-z0-9:._/-]{7,199}$/.test(pauseReference))
    refuse("GRANT_WRITER_PAUSE_REFERENCE_INVALID");
  return { state: "grant-writer-paused", reference: pauseReference };
}
/** A writer changed the rows while they were being read. Nothing was written. */
export const isMovingRead = (error: unknown) =>
  ["TARGET_CLOSURE_DRIFT", "TARGET_REFERENCE_DRIFT"].includes(errorCode(error));
export const readbackSchema = z.object({
  kind: z.literal("readback-v3"),
  writers: writersSchema,
  journal: z.array(
    z.object({
      event: z.string(),
      subject: z.string().optional(),
      approvedDeleteSubjects: z.array(z.string()).optional(),
    }),
  ),
  source: z.string(),
  schema: z.string(),
  receiptSha: z.string(),
  /** Index key generation at apply; null with the index absent; missing in pre-index plans. */
  legacyIndexFingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .optional(),
  sentinelGuardLive: z.string(),
  supportFaults: z.array(z.object({ prefix: z.string(), kind: z.string() })),
  deleted: z.array(
    z.object({
      id: z.string(),
      hmac: z.string(),
      changes: z.array(change),
      // The subject's index selectors, sealed with the plan; absent in pre-index plans.
      legacyIndex: z
        .object({
          railsUserIds: z.array(z.string().regex(/^[1-9][0-9]{0,19}$/)),
          emailHmacs: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
        })
        .optional(),
    }),
  ),
  held: z.array(
    z.object({ id: z.string(), hmac: z.string(), anchorOnly: z.boolean(), expected: snapshot }),
  ),
  /** Every change sent in a transaction that was rolled back, or whose end is unknown. */
  undone: z.array(change),
});
export type ReadbackPlan = z.infer<typeof readbackSchema>;
export const anchorsOnly = (data: Snapshot): Snapshot => ({
  egghead_User: data["egghead_User"] ?? [],
  egghead_ErasureSuppression: data["egghead_ErasureSuppression"] ?? [],
});
// readback: checking -> pending (budget, no cleanup) | failed (drift) | clean.
// Resume uses the authenticated plan and fresh read-only source proof. It never writes DB rows.
export async function finishReadback(input: {
  plan: ReadbackPlan;
  key: string;
  source: string;
  schema: string;
  getDb: () => Db;
  reconnect: () => Promise<void>;
  journal: (event: unknown) => Promise<void>;
  readBudget: number;
  beforeRead?: (
    phase: "held-readback" | "deleted-readback" | "index-readback",
    id: string,
    db: Db,
  ) => Promise<void>;
  legacyIndex: LegacyIndexAccess;
}) {
  const { plan, key, journal } = input;
  if (plan.source !== input.source || plan.schema !== input.schema)
    refuse("READBACK_SOURCE_OR_SCHEMA_CHANGED");
  const starts = plan.journal.filter((event) => event.event === "apply_started");
  const approvedSubjects = starts[0]?.approvedDeleteSubjects;
  if (starts.length !== 1 || !approvedSubjects) refuse("READBACK_JOURNAL_INCOMPLETE");
  const approved = new Set(approvedSubjects);
  const committed = new Set(
    plan.journal.filter((event) => event.event === "user_committed").map((event) => event.subject),
  );
  if (
    [...committed].some((subject) => !subject || !approved.has(subject)) ||
    committed.size !== plan.deleted.length ||
    plan.deleted.some((candidate) => !committed.has(keyed(candidate.id, key).slice(0, 16)))
  )
    refuse("READBACK_JOURNAL_INCOMPLETE");
  const remainingDeleteUsers = [...approved].filter((subject) => !committed.has(subject)).length;
  // Key rotation: the sealed HMACs and markers belong to the apply's key
  // generation. Under any other key they would prove nothing, so a continuation
  // refuses rather than reading a vacuous zero. A plan with sealed HMACs but no
  // generation (older format) refuses too.
  const sealedGeneration =
    plan.legacyIndexFingerprint === undefined
      ? plan.deleted.some((candidate) => candidate.legacyIndex?.emailHmacs.length)
        ? refuse("LEGACY_INDEX_CONTINUATION_KEY_UNKNOWN")
        : null
      : plan.legacyIndexFingerprint;
  const currentGeneration =
    input.legacyIndex.kind === "keyed" ? input.legacyIndex.fingerprint : null;
  // Applied with the index absent and continued after the DDL: the schema pin
  // above already refuses. If it lands during this continuation, the index
  // readback below refuses (LEGACY_INDEX_APPEARED_DURING_APPLY).
  const columns = await inventory(input.getDb());
  const pending = new Set<string>();
  await sequence(plan.deleted, async (candidate) => {
    const deadlineAt = performance.now() + input.readBudget;
    try {
      await input.beforeRead?.("deleted-readback", candidate.id, input.getDb());
      if (
        (
          await queryRows(
            input.getDb(),
            "SELECT id FROM egghead_User WHERE id=?",
            [candidate.id],
            deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
          )
        ).length
      )
        refuse("FINAL_USER_READBACK_FAILED");
      await sequence(changeBatches(candidate.changes), (batch) =>
        verifyBatch(input.getDb(), columns, batch, deadlineAt),
      );
      await assertNativeSignupErased(input.getDb(), columns, candidate, deadlineAt);
    } catch (error) {
      if (!isReadBudgetError(error)) throw error;
      pending.add(candidate.id);
      await input.reconnect();
    }
  });
  // Index and marker readback in one read-only transaction holding the loader's
  // lock row: the generation check and every query it vouches for see one state,
  // so a rotation, reload or purge cannot land between them.
  const indexed = plan.deleted.filter((candidate) => !pending.has(candidate.id));
  if (indexed.length) {
    const db = input.getDb();
    const deadlineAt = performance.now() + input.readBudget;
    try {
      await db.beginTransaction();
      try {
        await holdLegacyIndexForReadback(db, input.legacyIndex, deadlineAt);
        if (sealedGeneration !== null && sealedGeneration !== currentGeneration)
          refuse("LEGACY_INDEX_CONTINUATION_KEY_ROTATED");
        await input.beforeRead?.("index-readback", "", db);
        await sequence(indexed, async (candidate) => {
          // A plan sealed with the index present carries the subject's selectors; with
          // rows present and none sealed, zero rows cannot be proved.
          if (input.legacyIndex.kind === "keyed" && !candidate.legacyIndex)
            refuse("LEGACY_INDEX_SUBJECT_MISSING");
          if (!candidate.legacyIndex) return;
          if (
            (await legacyIndexRemaining(
              db,
              input.legacyIndex,
              candidate.legacyIndex,
              deadlineAt,
            )) !== 0
          )
            refuse("LEGACY_INDEX_READBACK_FAILED");
          // Markers exist only if the apply ran keyed (same generation, checked above).
          if (sealedGeneration === null) return;
          const markers = await legacyIndexMarkers(input.legacyIndex, candidate.legacyIndex);
          if (
            (await legacyIndexMarkersPresent(db, input.legacyIndex, markers, deadlineAt)) !==
            markers.length
          )
            refuse("LEGACY_INDEX_MARKER_READBACK_FAILED");
        });
        await db.commit();
      } catch (error) {
        await db.rollback().catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if (!isReadBudgetError(error)) throw error;
      for (const candidate of indexed) pending.add(candidate.id);
      await input.reconnect();
    }
  }
  const remaining = await discover(input.getDb(), columns, key, {
    requiredHashes: plan.deleted.map((candidate) => candidate.hmac),
    requiredSubjects: plan.deleted.map(({ id, hmac }) => ({ id, hmac })),
  });
  const erasedHashes = new Set(plan.deleted.map((candidate) => candidate.hmac));
  const findings = rediscoveryFindings(remaining, erasedHashes);
  await journal({ event: "rediscovery", ...findings });
  const pendingCodes = new Map<string, string>();
  let heldDataChanged = 0;
  await sequence(plan.held, async (held) => {
    const deadlineAt = performance.now() + input.readBudget;
    try {
      await input.beforeRead?.("held-readback", held.id, input.getDb());
      const match: Match = { hmac: held.hmac, rawEmails: [] };
      let after: Snapshot;
      if (held.anchorOnly) {
        after = {
          egghead_User: await queryRows(
            input.getDb(),
            "SELECT * FROM egghead_User WHERE id=?",
            [held.id],
            deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
          ),
          egghead_ErasureSuppression: await queryRows(
            input.getDb(),
            "SELECT * FROM egghead_ErasureSuppression WHERE hmac=?",
            [held.hmac],
            deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
          ),
        };
      } else {
        // A fresh full scan supplies current reference keys, never a stale SQL email predicate.
        const scope: Discovery = remaining;
        after = await targeted({
          db: input.getDb(),
          columns,
          id: held.id,
          match,
          discovery: scope,
          deadlineAt,
        });
      }
      const changed = heldChanges({
        columns,
        expected: held.expected,
        now: heldOwnSnapshot(after, held.id),
        committed: plan.deleted.flatMap((candidate) => candidate.changes),
        undone: plan.undone,
      });
      if (changed.pass.length) refuse("HELD_DATA_READBACK_DRIFT");
      if (changed.others.length) {
        heldDataChanged++;
        await journal({
          event: "held_data_changed",
          subject: keyed(held.id, key).slice(0, 16),
          tables: changed.others,
        });
      }
    } catch (error) {
      if (isMovingRead(error)) {
        pending.add(held.id);
        pendingCodes.set(held.id, errorCode(error));
        return;
      }
      if (!isReadBudgetError(error)) throw error;
      pending.add(held.id);
      await input.reconnect();
    }
  });
  await sequence([...pending], (id) =>
    journal({
      event: "readback_pending",
      subject: keyed(id, key).slice(0, 16),
      code: pendingCodes.get(id) ?? "TRANSACTION_READ_BUDGET_EXCEEDED",
      cleanupAuthorized: false,
    }),
  );

  // Only now: what the scan found is about erased people, and the held ones
  // had to be compared either way.
  if (findings.unresolved) refuse("FINAL_SUPPRESSION_REDISCOVERY_FAILED");
  if (pending.size || remainingDeleteUsers) {
    await journal({
      event: "readback_incomplete",
      writers: plan.writers,
      remainingDeleteUsers,
      pending: pending.size,
      cleanupAuthorized: false,
    });
    return plan.supportFaults.length ? 4 : 2;
  }
  await journal({
    event: "clean_readback",
    resumed: true,
    remainingDeleteUsers,
    sentinelGuardLive: plan.sentinelGuardLive,
    writers: plan.writers,
    heldDataChanged,
    heldBillingChecked: false,
    supportFaults: plan.supportFaults,
    destroyAfter: new Date(Date.now() + 7 * 86400000).toISOString(),
  });
  return plan.supportFaults.length ? 4 : 0;
}
