// The over-capacity backstop (team-seats S5 runner, s5-runner-scoping §5).
// `alert=team-over-capacity` fires once, when a write takes a team over its
// paid seats (`announceCapacity`, after commit). A crash between the commit and
// the log line loses it, and a replay sees the team already over. This sweep
// reads every handed-over team and says again, once per run, which are still
// over. It repeats on purpose; the desk's monitor dedupes by subscription id.
//
// Read-only, through the site reader, so it runs with membership writes off.
// Value-free: local subscription ids and counts only.

import { sql } from "drizzle-orm";
import { getEggheadDatabase } from "../db/adapter";
import { subscription } from "../db/schema";
import { reportSubscriptionAlert, reportSubscriptionReceipt } from "./alerts";
import { subscriptionNeedsCapacityReview, subscriptionStateSchema } from "./lifecycle";

/** Far above the handed-over team count; reaching it alerts and stops short. */
export const OVER_CAPACITY_SWEEP_LIMIT = 5000;

type SiteReader = ReturnType<typeof getEggheadDatabase>;

export type OverCapacitySweep = {
  readonly scanned: number;
  readonly overCapacity: readonly string[];
  readonly undecodable: number;
  readonly truncated: boolean;
};

function membershipState(fields: unknown) {
  if (typeof fields !== "object" || fields === null) return undefined;
  return Reflect.get(fields, "membershipState");
}

/** Handed-over teams (adopted, not released) whose roster is larger than their seats. */
export async function sweepOverCapacity(
  db: SiteReader = getEggheadDatabase(),
  limit = OVER_CAPACITY_SWEEP_LIMIT,
): Promise<OverCapacitySweep> {
  const found = await db
    .select({ id: subscription.id, fields: subscription.fields })
    .from(subscription)
    .where(sql`JSON_UNQUOTE(JSON_EXTRACT(${subscription.fields}, '$.handover.state')) = 'adopted'`)
    .orderBy(subscription.id)
    .limit(limit + 1);
  const truncated = found.length > limit;
  const rows = found.slice(0, limit);
  const overCapacity: string[] = [];
  let undecodable = 0;
  for (const row of rows) {
    const state = subscriptionStateSchema.safeParse(membershipState(row.fields));
    if (!state.success) undecodable += 1;
    else if (subscriptionNeedsCapacityReview(state.data)) overCapacity.push(row.id);
  }
  for (const subscriptionId of overCapacity)
    reportSubscriptionAlert("team-over-capacity", { subscriptionId, via: "sweep" });
  if (undecodable > 0)
    reportSubscriptionAlert("team-over-capacity-sweep-undecodable", { rows: undecodable });
  if (truncated) reportSubscriptionAlert("team-over-capacity-sweep-truncated", { limit });
  reportSubscriptionReceipt("team-over-capacity-sweep", {
    scanned: rows.length,
    overCapacity: overCapacity.length,
    undecodable,
  });
  return { scanned: rows.length, overCapacity, undecodable, truncated };
}
