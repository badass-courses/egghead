export interface SubscriptionMapping {
  sourceId: string;
  stripeSubscriptionId: string | null;
}

/** One-to-one mapping only. Multiple grants per source are normal; multiple
 * Rails sources for one Stripe subscription are not. Never pick a winner.
 */
export function planGrantMapping(
  sourceIds: readonly string[],
  rows: readonly SubscriptionMapping[],
) {
  const sources = new Set(sourceIds);
  const bySource = new Map<string, string[]>();
  const byStripe = new Map<string, string[]>();
  for (const row of rows) {
    if (
      !sources.has(row.sourceId) ||
      !/^[1-9]\d*$/.test(row.sourceId) ||
      !row.stripeSubscriptionId ||
      !/^sub_[A-Za-z0-9_]+$/.test(row.stripeSubscriptionId)
    )
      continue;
    bySource.set(row.sourceId, [...(bySource.get(row.sourceId) ?? []), row.stripeSubscriptionId]);
    byStripe.set(row.stripeSubscriptionId, [
      ...(byStripe.get(row.stripeSubscriptionId) ?? []),
      row.sourceId,
    ]);
  }
  const mapping = new Map<string, readonly string[]>();
  let duplicates = 0;
  let unmapped = 0;
  for (const source of sources) {
    const ids = bySource.get(source) ?? [];
    const id = ids[0];
    if (!id) {
      unmapped++;
      continue;
    }
    if (ids.length !== 1 || byStripe.get(id)?.length !== 1) {
      duplicates++;
      continue;
    }
    mapping.set(id, [source]);
  }
  return {
    mapping,
    counts: {
      rows: sourceIds.length,
      sources: sources.size,
      mapped: mapping.size,
      unmapped,
      duplicates,
    },
  };
}
