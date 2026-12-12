import { z } from "zod";
import type { planGrantMapping } from "./mapping";
import type { GrantConnection } from "./mysql-store";
import { mapInOrder } from "./in-order";
import { GrantMapTransactionError, type GrantMapFailureStage } from "./fill-map-error";

const INSERT_BATCH_SIZE = 250;

/** The approved fill caller owns the connection. All additions commit together. */
export async function fillGrantMapTransaction(
  db: Pick<GrantConnection, "execute" | "beginTransaction" | "commit" | "rollback">,
  plan: ReturnType<typeof planGrantMapping>,
): Promise<number> {
  if (plan.counts.duplicates) throw new GrantMapTransactionError("plan", null, undefined);
  // plan -> begin -> read -> insert[0..n] -> count -> commit.
  // An active failure rolls back, then exposes only sanitized stage metadata.
  let stage: GrantMapFailureStage = "begin";
  let batchIndex: number | null = null;
  try {
    await db.beginTransaction();
    stage = "read";
    const [raw] = z
      .tuple([z.unknown(), z.unknown()])
      .parse(
        await db.execute("SELECT stripeSubscriptionId, sourceId FROM GrantSubscriptionMap", []),
      );
    const existing = z
      .array(z.object({ stripeSubscriptionId: z.string(), sourceId: z.string() }))
      .parse(raw);
    const prior = new Map(existing.map((row) => [row.stripeSubscriptionId, row.sourceId]));
    // Never rewrite or delete an identity, even when the new snapshot omits it.
    for (const row of existing)
      if (plan.mapping.get(row.stripeSubscriptionId)?.[0] !== row.sourceId)
        throw new Error("Existing map conflicts with snapshot");
    const additions = [...plan.mapping].filter(([id]) => !prior.has(id));
    const batches = Array.from(
      { length: Math.ceil(additions.length / INSERT_BATCH_SIZE) },
      (_, batch) => ({
        index: batch,
        rows: additions.slice(batch * INSERT_BATCH_SIZE, (batch + 1) * INSERT_BATCH_SIZE),
      }),
    );
    await mapInOrder(batches, async (batch) => {
      stage = "insert";
      batchIndex = batch.index;
      const values = batch.rows.flatMap(([id, sources]) => {
        const source = sources[0];
        if (!source) throw new Error("Empty mapping");
        return [id, source];
      });
      await db.execute(
        "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES " +
          batch.rows.map(() => "(?, ?)").join(", "),
        values,
      );
    });
    stage = "count";
    batchIndex = null;
    const [countRows] = z
      .tuple([
        z.array(z.object({ rowCount: z.coerce.number().int().nonnegative() })).length(1),
        z.unknown(),
      ])
      .parse(await db.execute("SELECT COUNT(*) AS rowCount FROM GrantSubscriptionMap", []));
    // Existing rows are retained. The count delta must equal the planned additions.
    if (countRows[0]?.rowCount !== existing.length + additions.length)
      throw new Error("Grant map count mismatch");
    stage = "commit";
    await db.commit();
    return additions.length;
  } catch (error) {
    let rollbackFailure: { error: unknown } | undefined;
    if (stage !== "begin") {
      try {
        await db.rollback();
      } catch (rollbackError) {
        rollbackFailure = { error: rollbackError };
      }
    }
    throw new GrantMapTransactionError(stage, batchIndex, error, rollbackFailure);
  }
}
