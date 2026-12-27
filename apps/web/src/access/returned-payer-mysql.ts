import { randomUUID } from "node:crypto";
import { z } from "zod";
import { bridgeRows, type BridgeDb } from "./access-bridge-mysql";
import { bridgeHash, canonicalBridge, hmacSchema, sequenceBridge } from "./access-bridge-model";
import {
  liftRowSchema,
  type LiftRow,
  type LiftStore,
  type LiftTransaction,
} from "./returned-payer-lift";

const sqlTime = (at: string) => new Date(at).toISOString().slice(0, 23).replace("T", " ");
const time = z.preprocess(
  (value) =>
    value instanceof Date
      ? value.toISOString()
      : typeof value === "string"
        ? new Date(`${value.replace(" ", "T")}Z`.replace(/ZZ$/, "Z")).toISOString()
        : value,
  z.iso.datetime().nullable(),
);
const dbRow = liftRowSchema.extend({
  createdAt: time.pipe(z.string()),
  liftedAt: time,
  railsReturnedAt: time,
  reErasedAt: time,
});
const columns =
  "hmac, source, createdAt, liftedAt, liftedSource, railsReturnedAt, railsReturnedUserId, reErasedAt";
const jsonRow = z.preprocess(
  (value) => (typeof value === "string" ? JSON.parse(value) : value),
  liftRowSchema,
);
const placeholders = (values: readonly string[]) => values.map(() => "?").join(",");
export async function readLiftRows(db: BridgeDb, hmacs?: string[], lock = false) {
  const rows = z
    .array(dbRow)
    .parse(
      await bridgeRows(
        db,
        `SELECT ${columns} FROM egghead_ErasureSuppression${hmacs ? ` WHERE hmac IN (${hmacs.length ? placeholders(hmacs) : "NULL"})` : ""} ORDER BY hmac${lock ? " FOR UPDATE" : ""}`,
        hmacs ?? [],
      ),
    );
  return rows;
}
export async function readLiftSnapshot(db: BridgeDb, hmacs?: string[], lock = false) {
  const rows = await readLiftRows(db, hmacs, lock);
  const users = z
    .array(
      z.object({ id: z.string(), email: z.string(), legacyRailsUserId: z.string().nullable() }),
    )
    .parse(
      await bridgeRows(
        db,
        `SELECT id, email, legacyRailsUserId FROM egghead_User ORDER BY id${lock ? " FOR UPDATE" : ""}`,
      ),
    );
  return { rows, users };
}
/** A kept account's audit row says which proof its lift stands on. Both columns
 * hold 32 characters. */
const keptAuthority = {
  deletion_opt_out: "rails_kept_deletion_opt_out",
  leftover_change_request: "rails_kept_change_request",
  read_by_person: "rails_kept_read_by_person",
} as const;
async function audit(
  db: BridgeDb,
  input: {
    id: string;
    hmac: string;
    action: "returned_on_rails" | "kept_on_rails" | "re_erasure";
    authority:
      | "rails_return_proof"
      | (typeof keptAuthority)[keyof typeof keptAuthority]
      | "axiom_completed_episode"
      | "custody_erase_receipt";
    at: string;
    planHash: string;
    proofHash: string;
    before: LiftRow | null;
    after: LiftRow;
  },
) {
  await db.execute(
    "INSERT INTO egghead_ErasureSuppressionAudit (id,hmac,action,authorityKind,at,planSha256,proofSha256,beforeState,afterState) VALUES (?,?,?,?,?,?,?,?,?)",
    [
      input.id,
      input.hmac,
      input.action,
      input.authority,
      sqlTime(input.at),
      input.planHash,
      input.proofHash,
      canonicalBridge(input.before),
      canonicalBridge(input.after),
    ],
  );
}
export function returnedLiftMysqlStore(db: BridgeDb): LiftStore {
  return {
    async transaction(work) {
      await db.beginTransaction();
      try {
        const tx: LiftTransaction = {
          snapshot: (hmacs) => readLiftSnapshot(db, hmacs, true),
          async previous(planHash, hmac) {
            const rows = await bridgeRows(
              db,
              "SELECT afterState FROM egghead_ErasureSuppressionAudit WHERE id=? FOR UPDATE",
              [bridgeHash(`returned-lift:${planHash}:${hmac}`)],
            );
            return rows[0] ? jsonRow.parse(rows[0]["afterState"]) : null;
          },
          async write(input) {
            const { after } = input;
            const result = await db.execute(
              "UPDATE egghead_ErasureSuppression SET liftedAt=?,liftedSource=?,railsReturnedAt=?,railsReturnedUserId=? WHERE hmac=?",
              [
                after.liftedAt ? sqlTime(after.liftedAt) : null,
                after.liftedSource,
                after.railsReturnedAt ? sqlTime(after.railsReturnedAt) : null,
                after.railsReturnedUserId,
                after.hmac,
              ],
            );
            z.tuple([z.object({ affectedRows: z.literal(1) }), z.unknown()]).parse(result);
            const readback = await readLiftSnapshot(db, [after.hmac], true);
            if (canonicalBridge(readback.rows[0]) !== canonicalBridge(after))
              throw new Error("lift row readback mismatch");
            await audit(db, {
              id: bridgeHash(`returned-lift:${input.planHash}:${after.hmac}`),
              hmac: after.hmac,
              action: input.moveProof ? "kept_on_rails" : "returned_on_rails",
              authority: input.moveProof ? keptAuthority[input.moveProof] : "rails_return_proof",
              at: input.at,
              planHash: input.planHash,
              proofHash: input.proofHash,
              before: input.before,
              after,
            });
          },
        };
        const result = await work(tx);
        await db.commit();
        return result;
      } catch (error) {
        await db.rollback();
        throw error;
      }
    },
  };
}
/** Confirmed erasure only. Caller owns the write transaction and reviewed scope.
 * Historical bootstrap/top-up never calls this operation. A capture time is not
 * an authority event. The explicit approved scope supplies a completed-episode
 * or custody-receipt event strictly after any active lift.
 * Original source/load fields survive; ended lift state is retained in audit.
 * Future CB-native erasure must call this same operation, never a no-op upsert.
 */
export async function rearmErasureRows(
  db: BridgeDb,
  input: {
    hmacs: string[];
    evidenceSha256: string;
    approvalSha256: string;
    at: string;
    source: string;
    authority: "axiom_completed_episode" | "custody_erase_receipt";
  },
) {
  hmacSchema.parse(input.evidenceSha256);
  hmacSchema.parse(input.approvalSha256);
  z.enum(["axiom_completed_episode", "custody_erase_receipt"]).parse(input.authority);
  const at = liftRowSchema.shape.createdAt.parse(input.at);
  if (Date.parse(at) > Date.now()) throw new Error("erasure authority event is in the future");
  const hmacs = z.array(hmacSchema).parse(input.hmacs);
  if (new Set(hmacs).size !== hmacs.length) throw new Error("duplicate erasure scope");
  const before = z
    .array(dbRow)
    .parse(
      hmacs.length
        ? await bridgeRows(
            db,
            `SELECT ${columns} FROM egghead_ErasureSuppression WHERE hmac IN (${placeholders(hmacs)}) ORDER BY hmac FOR UPDATE`,
            hmacs,
          )
        : [],
    );
  // Validate the whole locked scope before its first update.
  if (before.some((row) => row.liftedAt !== null && at <= row.liftedAt))
    throw new Error("erasure authority event must be strictly after the active lift");
  const counts = { rearmed: 0, alreadyArmed: 0 };
  await sequenceBridge(hmacs, async (hmac) => {
    const previous = before.find((row) => row.hmac === hmac);
    if (previous?.reErasedAt && at <= previous.reErasedAt) {
      counts.alreadyArmed++;
      return;
    }
    await db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,reErasedAt) VALUES (?,?,?) ON DUPLICATE KEY UPDATE reErasedAt=GREATEST(COALESCE(reErasedAt,VALUES(reErasedAt)),VALUES(reErasedAt)),liftedAt=NULL,liftedSource=NULL,railsReturnedAt=NULL,railsReturnedUserId=NULL,selfSignInRequestedAt=NULL,selfSignInExpiresAt=NULL,selfSignInNonce=NULL,selfSignInTokenHash=NULL",
      [hmac, input.source, sqlTime(input.at)],
    );
    const rows = z
      .array(dbRow)
      .parse(
        await bridgeRows(
          db,
          `SELECT ${columns} FROM egghead_ErasureSuppression WHERE hmac=? FOR UPDATE`,
          [hmac],
        ),
      );
    const after = rows[0];
    if (
      !after ||
      rows.length !== 1 ||
      after.liftedAt !== null ||
      after.liftedSource !== null ||
      after.railsReturnedAt !== null ||
      after.railsReturnedUserId !== null
    )
      throw new Error("erasure re-arm readback mismatch");
    z.array(
      z.object({ selfSignInCleared: z.union([z.literal(1), z.literal("1"), z.literal(true)]) }),
    )
      .length(1)
      .parse(
        await bridgeRows(
          db,
          "SELECT (selfSignInRequestedAt IS NULL AND selfSignInExpiresAt IS NULL AND selfSignInNonce IS NULL AND selfSignInTokenHash IS NULL) AS selfSignInCleared FROM egghead_ErasureSuppression WHERE hmac=?",
          [hmac],
        ),
      );
    await audit(db, {
      id: randomUUID(),
      hmac,
      action: "re_erasure",
      authority: input.authority,
      at: input.at,
      planHash: input.approvalSha256,
      proofHash: input.evidenceSha256,
      before: previous ?? null,
      after,
    });
    counts.rearmed++;
  });
  return counts;
}
