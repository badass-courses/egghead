import { z } from "zod";
import type { planGrantMapping } from "./mapping";
import type { GrantConnection } from "./mysql-store";
import { mapInOrder } from "./in-order";

const INSERT_BATCH_SIZE = 250;

/** The approved fill caller owns the connection. All additions commit together. */
export async function fillGrantMapTransaction(
  db: Pick<GrantConnection, "execute" | "beginTransaction" | "commit" | "rollback">,
  plan: ReturnType<typeof planGrantMapping>,
): Promise<number> {
  if (plan.counts.duplicates) throw new Error("Duplicate mapping identities exist");
  await db.beginTransaction();
  try {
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
      (_, batch) => additions.slice(batch * INSERT_BATCH_SIZE, (batch + 1) * INSERT_BATCH_SIZE),
    );
    await mapInOrder(batches, async (batch) => {
      const values = batch.flatMap(([id, sources]) => {
        const source = sources[0];
        if (!source) throw new Error("Empty mapping");
        return [id, source];
      });
      await db.execute(
        "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES " +
          batch.map(() => "(?, ?)").join(", "),
        values,
      );
    });
    const [countRows] = z
      .tuple([
        z.array(z.object({ rowCount: z.coerce.number().int().nonnegative() })).length(1),
        z.unknown(),
      ])
      .parse(await db.execute("SELECT COUNT(*) AS rowCount FROM GrantSubscriptionMap", []));
    // Existing rows are retained. The count delta must equal the planned additions.
    if (countRows[0]?.rowCount !== existing.length + additions.length)
      throw new Error("Grant map count mismatch");
    await db.commit();
    return additions.length;
  } catch (error) {
    await db.rollback();
    throw error;
  }
}
